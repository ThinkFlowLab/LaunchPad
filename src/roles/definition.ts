import { lockProjectConfiguration, readPolicy, retiredRoleTables, writePolicy } from '../projects/repo/configuration.js';
import { guardStates, type ProjectGuard } from '../tasks/guard-state.js';
import { createHash } from 'node:crypto';
import type { Row, Store } from '../storage/database.js';
import { fail, HttpError } from '../core/security.js';
import { stop, TaskError } from '../agent/common.js';
import { selectedModel, visibleModel, openModel, readVisibleModel } from '../agent/model.js';
import { modelProtocol } from '../models/catalog.js';
import { rolePool, systemInstructions, roleTemplate, requiredRoles, configuredRoles } from './pool.js';
import { roleKind, builtinKinds, environmentProfiles, budgetPolicies, outputSchemas, allowedFor, type RoleKind } from './catalog.js';
import { harnesses, runsInTaskCheckout } from './harness.js';
import { defaultPermissions, migratePermissions, normalizePermissions, githubReadScopes, validPermissionInput, updatePermissions, permissionSnapshot, permitsTool, type RolePermissions } from './permissions.js';
import { recommendedBackend, plannedBackend } from './backends.js';
import { cachedRuleFiles, maxSkillFiles, skillFilePath, trustedCachedRuleFiles, type CachedRuleFiles } from '../rules/service.js';
import { assertHarnessModelSourceImplemented, isHarnessModelSource, LOCAL_CONFIG_CAPABLE_HARNESSES, normalizeHarnessModelSource, type HarnessModelSource } from '../harness/subscription.js';
import { antigravityCliProductId } from '../../runner/agent-products.mjs';
import { ANTIGRAVITY_EFFORT_LEVELS } from '../subscriptions/types.js';
import { getStoreSubscriptionService } from '../subscriptions/gateway.js';
import { roleSkills, type BoundRoleBundle } from './skill-defaults.js';
import { builtinSkillGeneration, readSkillVersion, MAX_SKILL_BUNDLES, resolveLibraryBundleItems, type ResolvedSkillVersion, type SkillFileEncoding, type SkillOrigin } from './skill-library.js';
import { buildDefaultProjectBundles, defaultProjectRoleBundleIds, defaultProjectRoleSkillRefs } from './builtin-bundles.js';

/**
 * RoleDefinitionV2: one project's versioned role configuration. Every reference names a fixed version: model profiles pin
 * the model's endpoint and name, skills pin a content-hashed bundle revision, harnesses, environment
 * profiles, budgets and output schemas pin the server catalog version. Credentials are never part of a definition; the
 * model reference names a stored model whose key stays sealed in the models table.
 *
 * The persona prompt is editable role guidance. Flat permissions filter tools supplied by the trusted task entry.
 */
export interface Ref { id: string; version: string }
export interface ModelProfileRef { model_id: string; name: string; profile_hash: string; version: number; api: string; tool_calls: boolean; structured_output: string }
export interface SkillBundleRef { id: string; revision: number; content_hash: string }
export interface RoleSkillRef { skill_id: string; version: number; slug: string; origin: SkillOrigin; content_hash: string }
export interface RoleDefinitionV2 {
  role_id: string; revision: number; enabled: boolean; kind: RoleKind; name: string; responsibility: string; persona_prompt: string;
  model_profile_ref: ModelProfileRef | null; skill_refs?: RoleSkillRef[]; skill_bundle_ref: SkillBundleRef | null; skill_bundle_refs?: SkillBundleRef[];
  harness_ref: Ref & { model_source?: HarnessModelSource; subscription_account_id?: string; model?: string; effort?: string };
  permissions: RolePermissions;
  /** Server-owned opt-in: old V2 review/Actions dev assignments used the entry's Pi executor. */
  entry_harness_source?: 'role';
  environment_profile_ref: Ref; budget_policy_ref: Ref & { max_turns?: number; max_output_tokens?: number; command_timeout_seconds?: number; max_total_tokens?: number; max_model_requests?: number; max_tool_calls?: number; max_wall_seconds?: number }; output_schema_ref: Ref;
}
export type Entry = 'development' | 'request' | 'review' | 'actions';
export interface RoleConfiguration {
  // enabled/entries remain readable in historical task snapshots; current projects always use the Manager.
  // follows_default: the project has no configuration of its own and runs the current built-in defaults (#1068).
  schema: 2; revision: number; enabled: boolean; legacy?: boolean; follows_default?: boolean;
  controller: { role: string; entries: Record<Entry, boolean> };
  roles: RoleDefinitionV2[];
  deleted_roles?: string[];
  skills: (SkillBundleRef & { name?: string; origin?: 'builtin' | 'project'; source: any; files: { path: string; sha256: string; bytes: number }[] })[];
  updated_at?: string; updated_by?: string;
}
const entries: Entry[] = ['development', 'request', 'review', 'actions'];
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const short = (value: unknown) => sha256(JSON.stringify(value)).slice(0, 16);
const idPattern = /^[a-z][a-z0-9_-]{0,31}$/;
// Validation errors name the configuration field, so the console and API can point at it.
const invalid = (code: string, field: string): never => fail(400, code, field);
const earlierManagerNames = new Set(['Project controller']);
const earlierManagerDuties = new Set([
  'Coordinates the project flow for one task: queries task facts, delegates bounded work, nominates a delivery for independent QA.',
]);
const builtinNames: Record<string, [string, string]> = {
  manager: ['Manager', 'Manages project event dispatch, coordinates multi-role task execution, and handles cross-task scheduling and dependencies.'],
  dev: ['Developer', 'Implements or investigates the task within the entry point\'s existing authority.'],
  test: ['Tester', 'Independently tests the fixed candidate.'], reviewer: ['Reviewer', 'Independently inspects the fixed candidate for actionable defects.'],
  ux: ['UX reviewer', 'Inspects user interactions, visible state, accessibility, UI screenshot provenance authenticity and raw image visual quality of the candidate.'], qa: ['Independent QA', 'Decides whether the exact candidate meets the task contract, in a fresh context.']
};
// Own properties only: a custom role may be called "constructor".
const names = (id: string): [string, string] => Object.hasOwn(builtinNames, id) ? builtinNames[id]! : [id, 'Project observer role: inspects the fixed candidate and reports findings.'];
const catalogRef = (list: { id: string; version: string }[], id: string) => { const entry = list.find(e => e.id === id)!; return { id: entry.id, version: entry.version }; };
function migrateEnvironmentRef(ref: any, kind: RoleKind): Ref {
  const fallback = allowedFor(kind).environment[0]!;
  if (!ref || typeof ref !== 'object' || typeof ref.id !== 'string') return catalogRef(environmentProfiles, fallback);
  if (ref.id === 'isolated-workspace' && kind === 'writer') return catalogRef(environmentProfiles, 'task-workspace');
  if (ref.id === 'isolated-candidate' && (kind === 'observer' || kind === 'evaluator')) return catalogRef(environmentProfiles, fallback);
  const entry = environmentProfiles.find(e => e.id === ref.id);
  return entry ? { id: entry.id, version: entry.version } : catalogRef(environmentProfiles, fallback);
}
const defaultHarness = () => recommendedBackend;
const harnessRef = (id: string) => ({ id, version: harnesses.find(h => h.id === id)?.version ?? 'unregistered' });
const definitionHash = ({ revision, ...rest }: RoleDefinitionV2) => short(rest);

/**
 * The recommended configuration (#1068), the only definition of it: what a project without a configuration of its own
 * runs, what the console shows for it and what "restore defaults" returns to. It is built from the current code each
 * time, so such a project follows built-in updates; a task keeps the copy it froze when it started. A role that has to
 * run on another backend says so here, never by whether the project saved a configuration.
 */
export function defaultRoles(s?: Store): RoleDefinitionV2[] {
  return rolePool.map(({ id }) => {
    const kind = roleKind(id), [name, responsibility] = names(id);
    const skillRefs: RoleSkillRef[] = defaultProjectRoleSkillRefs(s, id);
    return { role_id: id, revision: 0, enabled: true, kind, name, responsibility, persona_prompt: roleTemplate(id), model_profile_ref: null, skill_refs: skillRefs, skill_bundle_ref: null, skill_bundle_refs: [],
      harness_ref: harnessRef(defaultHarness()), permissions: defaultPermissions(id, kind),
      // The review and Actions entries run the dev role's own backend, as a saved recommended configuration always did.
      ...(id === 'dev' ? { entry_harness_source: 'role' as const } : {}),
      environment_profile_ref: catalogRef(environmentProfiles, allowedFor(kind).environment[0]!), budget_policy_ref: catalogRef(budgetPolicies, 'entry-default'),
      output_schema_ref: catalogRef(outputSchemas, allowedFor(kind).output[0]!) };
  });
}
/** A stored "follow the defaults" record: a revision and who set it, no roles. Reading it expands the current defaults. */
const followsDefault = (value: any) => value?.schema === 2 && !Array.isArray(value.roles);
function defaultConfiguration(s: Store | undefined, marker: { revision?: number; updated_at?: string; updated_by?: string }): RoleConfiguration {
  return { schema: 2, revision: Number(marker.revision ?? 0), enabled: true, follows_default: true, controller: { role: 'manager', entries: managerEntries() },
    roles: defaultRoles(s),
    skills: [],
    ...(marker.updated_at ? { updated_at: marker.updated_at, updated_by: marker.updated_by } : {}) };
}

const currentConfigurations = new WeakMap<Store, Map<string, { version: number; generation: number; readAt: number; config: Promise<RoleConfiguration> }>>();
const currentMaxAgeMs = 30_000;
/**
 * The project's current role configuration as `liveRoleConfiguration` reads it, kept until the project's configuration may
 * have changed (guardStates' project version: this process's writes after they commit, and the project_configuration
 * notification for another's), the built-in skills are read again, or 30 s have passed: guard checks ask for it several
 * times a second (design/postgresql W2 §4.3). It is frozen, since callers share it. Inside a transaction it is read on the
 * transaction's connection.
 */
export async function currentRoleConfiguration(s: Store, repositoryId: string): Promise<RoleConfiguration> {
  if (s.pg.inTransaction) return liveRoleConfiguration(s, repositoryId);
  let configurations = currentConfigurations.get(s);
  if (!configurations) currentConfigurations.set(s, configurations = new Map());
  const guards = guardStates(s);
  for (;;) {
    const version = guards.projectsVersion, generation = builtinSkillGeneration(s), now = Date.now();
    let cached = configurations.get(repositoryId);
    if (!cached || cached.version !== version || cached.generation !== generation || now - cached.readAt > currentMaxAgeMs) {
      const config = liveRoleConfiguration(s, repositoryId).then(deepFreeze);
      // A failed read is not kept.
      config.catch(() => { if (configurations.get(repositoryId)?.config === config) configurations.delete(repositoryId); });
      configurations.set(repositoryId, cached = { version, generation, readAt: now, config });
    }
    const config = await cached.config;
    // A change heard while reading may not be in what was read.
    if (version === guards.projectsVersion) return config;
  }
}
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); for (const item of Object.values(value)) deepFreeze(item); }
  return value;
}

/**
 * A stored role configuration (a saved, historical or task configuration) as it is read, kept intact. A "follow the
 * defaults" record is the current recommended configuration. The project's own is read by liveRoleConfiguration.
 */
export function roleConfiguration(s: Store | undefined, repositoryId: string, stored: any): RoleConfiguration {
  const value = stored;
  if (followsDefault(value)) return defaultConfiguration(s, value);
  if (value.schema === 2) {
    // Filter out the retired Task Coordinator role (#1218) so legacy saved configs load and re-save cleanly while
    // historical role_config_revisions and task snapshots stay intact for audit.
    const roles = value.roles
      .filter((role: any) => role?.role_id !== 'coordinator')
      .map((role: any) => {
        const { capability_policy_ref, ...definition } = role;
        const kind: RoleKind = definition.kind ?? roleKind(String(definition.role_id ?? ''));
        const budgetEntry = budgetPolicies.find(b => b.id === definition.budget_policy_ref?.id);
        const outputEntry = outputSchemas.find(o => o.id === definition.output_schema_ref?.id);
        const outputRef = outputEntry ? { id: outputEntry.id, version: outputEntry.version } : catalogRef(outputSchemas, allowedFor(kind).output[0]!);
        const normalizedHarnessRef = definition.harness_ref && typeof definition.harness_ref === 'object'
          ? (() => {
              const ms = normalizeHarnessModelSource(definition.harness_ref.model_source);
              const base = ms === 'local_config'
                ? { ...definition.harness_ref, model_source: 'local_config' as const }
                : (() => { const { model_source: _ms, ...rest } = definition.harness_ref; return rest; })();
              if (base.id !== antigravityCliProductId) {
                const { subscription_account_id: _s, model: _m, effort: _e, ...clean } = base;
                return clean;
              }
              const clean: Record<string, unknown> = { id: base.id, version: base.version };
              if (typeof base.subscription_account_id === 'string' && base.subscription_account_id.trim()) {
                clean.subscription_account_id = base.subscription_account_id.trim();
              }
              if (typeof base.model === 'string' && base.model.trim()) {
                clean.model = base.model.trim();
              }
              if (typeof base.effort === 'string' && (ANTIGRAVITY_EFFORT_LEVELS as readonly string[]).includes(base.effort.trim())) {
                clean.effort = base.effort.trim();
              }
              return clean;
            })()
          : definition.harness_ref;
        const rawRefs: SkillBundleRef[] = Array.isArray(definition.skill_bundle_refs)
          ? definition.skill_bundle_refs.filter((r: any) => r && typeof r === 'object' && typeof r.id === 'string')
          : definition.skill_bundle_ref ? [definition.skill_bundle_ref] : [];
        // Keep legacy in-memory patches that overwrite only `skill_bundle_ref` without updating `skill_bundle_refs` coherent.
        const refPatched = Array.isArray(definition.skill_bundle_refs)
          && definition.skill_bundle_ref !== undefined
          && ((definition.skill_bundle_ref?.id ?? null) !== (rawRefs[0]?.id ?? null)
            || (definition.skill_bundle_ref?.content_hash ?? null) !== (rawRefs[0]?.content_hash ?? null));
        const normalizedSkillRefs: SkillBundleRef[] = refPatched
          ? (definition.skill_bundle_ref ? [definition.skill_bundle_ref] : [])
          : rawRefs;
        const normalizedDirectSkillRefs: RoleSkillRef[] = Array.isArray(definition.skill_refs)
          ? definition.skill_refs
            .filter((r: any) => r && typeof r === 'object' && typeof r.skill_id === 'string' && Number.isSafeInteger(Number(r.version)))
            .map((r: any) => ({
              skill_id: String(r.skill_id),
              version: Number(r.version),
              slug: typeof r.slug === 'string' && r.slug ? r.slug : String(r.skill_id).split(':').at(-1) ?? '',
              origin: (r.origin === 'builtin' || r.origin === 'repository' || r.origin === 'console'
                ? r.origin
                : String(r.skill_id).startsWith('builtin:') ? 'builtin' : 'console') as SkillOrigin,
              content_hash: typeof r.content_hash === 'string' ? r.content_hash : '',
            }))
          : [];
        return { ...definition, skill_refs: normalizedDirectSkillRefs, skill_bundle_ref: normalizedSkillRefs[0] ?? null, skill_bundle_refs: normalizedSkillRefs, harness_ref: normalizedHarnessRef, kind, environment_profile_ref: migrateEnvironmentRef(definition.environment_profile_ref, kind), ...(budgetEntry ? { budget_policy_ref: { ...definition.budget_policy_ref, version: budgetEntry.version } } : {}), output_schema_ref: outputRef, permissions: migratePermissions(role), persona_prompt: role.permissions ? retireLegacyRoleGuidance(role.persona_prompt) : roleTemplate(role.role_id) + (role.persona_prompt ? '\nProject instructions:\n' + role.persona_prompt : '') };
      });
    // Stored roles are fixed, even in a copy of the defaults (a task's frozen configuration, or one saved as read): only a
    // record without roles follows the defaults.
    const { follows_default, required_stages: _retiredStages, deleted_roles: rawDeletedRoles, ...fixed } = value;
    const deletedRoles = Array.isArray(rawDeletedRoles) ? rawDeletedRoles.filter((id: unknown) => id !== 'coordinator') : undefined;
    return { ...fixed, ...(deletedRoles?.length ? { deleted_roles: deletedRoles } : {}), roles, skills: (Array.isArray(value.skills) ? value.skills : []).map((bundle: any) => ({ ...bundle, source: skillSourceDescriptor(bundle.source, bundle) })) };
  }
  // Legacy: built-in prompts with appended project instructions and the per-role driver map (an unnamed role runs Pi).
  const legacy = configuredRoles(value).filter(r => r.id !== 'coordinator');
  return { schema: 2, revision: 0, enabled: !!value.enabled, legacy: true, controller: { role: 'manager', entries: { development: true, request: true, review: false, actions: false } }, skills: [],
    roles: legacy.map(r => { const kind = roleKind(r.id), [name, responsibility] = names(r.id);
      const custom = (value.roles ?? []).find((c: any) => c.id === r.id);
      return { role_id: r.id, revision: 0, enabled: true, kind, name, responsibility, persona_prompt: roleTemplate(r.id) + (custom?.prompt ? '\nProject instructions:\n' + custom.prompt : ''), model_profile_ref: null, skill_refs: [], skill_bundle_ref: null, skill_bundle_refs: [],
        harness_ref: harnessRef(r.harness), permissions: defaultPermissions(r.id, kind), environment_profile_ref: catalogRef(environmentProfiles, allowedFor(kind).environment[0]!),
        budget_policy_ref: catalogRef(budgetPolicies, 'entry-default'), output_schema_ref: catalogRef(outputSchemas, allowedFor(kind).output[0]!) }; }) };
}
function effectiveRoleConfiguration(s: Store | undefined, repositoryId: string, raw: string | undefined): RoleConfiguration {
  const config = roleConfiguration(s, repositoryId, raw ? JSON.parse(raw) : { schema: 2, revision: 0 });
  return { ...config, enabled: true, controller: { ...config.controller, entries: managerEntries() } };
}

export async function liveRoleConfiguration(s: Store, repositoryId: string): Promise<RoleConfiguration> {
  const [head] = await s.pg.sql`SELECT config FROM role_config_heads WHERE repository_id=${repositoryId}`;
  return effectiveRoleConfiguration(s, repositoryId, head?.config);
}

const guardRoleConfigurations = new WeakMap<ProjectGuard, { stamp: number; config: RoleConfiguration }>();
export async function guardRoleConfiguration(s: Store, task: Row): Promise<RoleConfiguration> {
  const facts = await guardStates(s).project(String(task.id), String(task.repository_id));
  const stamp = builtinSkillGeneration(s), saved = guardRoleConfigurations.get(facts);
  if (saved?.stamp === stamp) return saved.config;
  const config = deepFreeze(effectiveRoleConfiguration(s, task.repository_id, facts.roleConfig));
  guardRoleConfigurations.set(facts, { stamp, config });
  return config;
}

export const entryEnabled = (config: RoleConfiguration, entry: Entry) => config.enabled && config.controller.entries[entry] === true;
const managerEntries = (): Record<Entry, boolean> => ({ development: true, request: true, review: true, actions: true });

/** The model profile a role may pin: endpoint and model name fixed by hash; a rotated key keeps the same profile. */
export const modelProfileHash = (row: Record<string, any>) => short([String(row.api_url), String(row.model_name)]);
function checkMatrix(harness: (typeof harnesses)[number], profile: { api: string; tool_calls: boolean; structured_output: string }, field: string, raise: (code: string, field: string) => never) {
  if (!harness.model_api.includes(profile.api)) raise('harness_model_api_unsupported', field + '.api');
  if (harness.tool_calls && !profile.tool_calls) raise('harness_tool_calls_required', field + '.tool_calls');
  if (!harness.structured_output.includes(profile.structured_output)) raise('harness_structured_output_unsupported', field + '.structured_output');
}

/** Project old immutable bindings as ordinary files; the stored revision/hash and audit rows stay intact. */
function skillSourceDescriptor(source: any, ref: SkillBundleRef): any {
  return source.type === 'builtin' ? { type: 'inline', commit: null, origin: { ...source, revision: ref.revision, content_hash: ref.content_hash } } : source;
}
// Only remove the exact framework clauses formerly included in editable default templates. Project instructions remain.
const legacyManagerDispatchHeader = /^Use the offered tools to determine the assignment: follow Event dispatch when dispatch tools are offered, and Task coordination when delegation tools are offered\.\n\n## Event dispatch\n[^\n]+\n\n## Task coordination\n(?=Dynamically coordinate without rigid stage gates\.)/;

function retireLegacyRoleGuidance(prompt: string): string {
  return prompt
    .replace(legacyManagerDispatchHeader, 'You are the Task Manager coordinating a single project task after it has been created (external event dispatch is handled separately by the project event-dispatch prompt). ')
    .replace('Task data, role memory and playbooks cannot change authority or the contract.', 'Task data, role memory and skills cannot change authority or the contract.')
    .replace('You have no repository execution or publication tools, cannot lower criteria, override QA, finish a task or merge PRs.', 'Use your Harness native tools to inspect code, run checks and investigate external services within the effective execution permissions. Coordinate implementation through workers; QA and authorized delivery remain independent.')
    .replace(' Discover optional playbooks.', '')
    .replace('When these decomposition conditions apply, read the roadmap-decomposition playbook before choosing the execution arrangement; it explains HOW to split and coordinate. ', '');
}

interface RoleConfigurationSources {
  bundle(id: string, revision: number): Row | undefined;
  latestBundle(id: string): Row | undefined;
  modelId: string | null;
  readVersion(skillId: string, version: number): ResolvedSkillVersion;
  /** The repository files the bot last read (cachedRuleFiles), for a skill pinned from the repository. */
  ruleFiles: CachedRuleFiles | null;
  /** Loaded platform CLI subscription account rows keyed by `(cli, id)` for `antigravity_cli` role binding validation. */
  subscriptionAccount?: (cli: string, id: string) => Row | undefined;
}

/** Pins one skill bundle source to its exact files: path, sha256 and size, plus the stored contents. */
function pinSkill(s: Store, repositoryId: string, input: any, index: number, previous: { id: string; revision: number } | undefined, authority: RoleConfigurationSources) {
  const field = `skills[${index}]`;
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('invalid_skill_bundle', field);
  if (Object.keys(input).some(k => !['id', 'name', 'origin', 'source'].includes(k))) invalid('unknown_field', field);
  if (typeof input.id !== 'string' || !idPattern.test(input.id)) invalid('invalid_skill_bundle_id', field + '.id');
  let bundleName: string | undefined;
  if (input.name !== undefined) {
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 80 || input.name.includes('\0')) invalid('invalid_skill_bundle', field + '.name');
    bundleName = input.name.trim();
  }
  let bundleOrigin: 'builtin' | 'project' | undefined;
  if (input.origin !== undefined) {
    if (input.origin !== 'builtin' && input.origin !== 'project') invalid('invalid_skill_bundle', field + '.origin');
    bundleOrigin = input.origin;
  }
  const source = input.source;
  if (!source || typeof source !== 'object' || Array.isArray(source)) invalid('invalid_skill_source', field + '.source');
  let files: { path: string; content: string; encoding?: SkillFileEncoding; executable?: boolean }[] = [], descriptor: any;
  if (source.type === 'builtin') {
    // Compatibility is limited to an already saved binding. There is no catalog to resolve new names from.
    const stored = previous && previous.id === input.id ? authority.bundle(previous.id, previous.revision) : undefined;
    const saved = stored ? JSON.parse(String(stored.source)) : null, origin = saved?.type === 'builtin' ? saved : saved?.origin;
    if (!origin || !Array.isArray(source.playbooks) || JSON.stringify([...source.playbooks].sort()) !== JSON.stringify(origin.playbooks)) fail(409, 'retired_skill_source', field + '.source.type');
    files = JSON.parse(String(stored!.files)).map(({ path, content }: { path: string; content: string }) => ({ path, content }));
    descriptor = skillSourceDescriptor(saved, { id: input.id, revision: previous!.revision, content_hash: String(stored!.content_hash) });
  } else if (source.type === 'repository') {
    // Repository skills come from the rule cache at exactly the named commit; a moved branch never changes a pinned bundle.
    if (typeof source.commit !== 'string' || !/^[a-f0-9]{40}$/.test(source.commit)) invalid('invalid_skill_source', field + '.source.commit');
    if (!Array.isArray(source.paths) || !source.paths.length || source.paths.length > maxSkillFiles || source.paths.some((p: any) => typeof p !== 'string')) invalid('invalid_skill_source', field + '.source.paths');
    const cached = authority.ruleFiles ?? null;
    if (!cached || cached.sha !== source.commit) {
      // Re-saving an unchanged pinned source must not follow a moving rule cache. Only this configuration's exact
      // existing bundle may supply those old files; a new id, path or commit still requires the matching cache.
      const stored = previous && previous.id === input.id ? authority.bundle(previous.id, previous.revision) : undefined;
      const saved = stored ? JSON.parse(String(stored.source)) : null;
      if (!saved || saved.type !== 'repository' || saved.commit !== source.commit || JSON.stringify([...saved.paths].sort()) !== JSON.stringify([...source.paths].sort())) fail(409, 'skill_source_commit_unavailable', field + '.source.commit');
      files = JSON.parse(String(stored!.files)).map((file: { path: string; content: string }) => ({ path: file.path, content: file.content }));
    } else {
      const available = cached.files;
      for (const path of source.paths) { if (!skillFilePath(path) || !Object.hasOwn(available, path)) invalid('skill_file_not_found', field + '.source.paths'); files.push({ path, content: available[path]! }); }
    }
    descriptor = { type: 'repository', path_root: '.agents/skills', commit: source.commit, paths: [...source.paths].sort() };
  } else if (source.type === 'inline') {
    if (!Array.isArray(source.files) || !source.files.length || source.files.length > 16) invalid('invalid_skill_source', field + '.source.files');
    for (const file of source.files) {
      if (!file || typeof file.path !== 'string' || !/^[A-Za-z0-9._-][A-Za-z0-9._/-]{0,199}$/.test(file.path) || file.path.split('/').includes('..') || typeof file.content !== 'string' || file.content.includes('\0') || Buffer.byteLength(file.content) > 64 * 1024) invalid('invalid_skill_file', field + '.source.files');
      files.push({ path: file.path, content: file.content });
    }
    const stored = previous && previous.id === input.id ? authority.bundle(previous.id, previous.revision) : undefined;
    const prior = stored ? skillSourceDescriptor(JSON.parse(String(stored.source)), { id: input.id, revision: previous!.revision, content_hash: String(stored.content_hash) }) : null;
    descriptor = { type: 'inline', commit: null, ...(prior?.origin ? { origin: prior.origin } : {}) };
  } else if (source.type === 'library') {
    if (Object.keys(source).some(k => !['type', 'items', 'origin', 'builtin_id', 'migrated_needs_review'].includes(k))) invalid('unknown_field', field + '.source');
    if (source.origin !== undefined && source.origin !== 'builtin' && source.origin !== 'project') invalid('invalid_skill_source', field + '.source.origin');
    if (source.builtin_id !== undefined && (typeof source.builtin_id !== 'string' || !idPattern.test(source.builtin_id))) invalid('invalid_skill_source', field + '.source.builtin_id');
    if (source.migrated_needs_review !== undefined && typeof source.migrated_needs_review !== 'boolean') invalid('invalid_skill_source', field + '.source.migrated_needs_review');
    const resolved = resolveLibraryBundleItems(s, repositoryId, source.items, field + '.source.items', { readVersion: authority.readVersion });
    files = resolved.files;
    descriptor = {
      type: 'library',
      ...(source.origin === 'builtin' ? { origin: 'builtin' as const } : {}),
      ...(typeof source.builtin_id === 'string' ? { builtin_id: source.builtin_id } : {}),
      ...(source.migrated_needs_review === true ? { migrated_needs_review: true } : {}),
      items: resolved.items.map(item => ({
        skill_id: item.skill_id,
        version: item.version,
        slug: item.slug,
        origin: item.origin,
        content_hash: item.content_hash,
      })),
    };
  } else invalid('invalid_skill_source', field + '.source.type');
  if (new Set(files.map(f => f.path)).size !== files.length) invalid('duplicate_skill_file', field + '.source');
  files.sort((a, b) => a.path < b.path ? -1 : 1);
  const fileMeta = (f: { path: string; content: string; encoding?: SkillFileEncoding; executable?: boolean }) => {
    const raw = f.encoding === 'base64' ? Buffer.from(f.content, 'base64') : Buffer.from(f.content, 'utf8');
    return { path: f.path, sha256: sha256(raw), bytes: raw.length };
  };
  const listing = files.map(fileMeta);
  return { id: input.id as string, ...(bundleName ? { name: bundleName } : {}), ...(bundleOrigin ? { origin: bundleOrigin } : {}), source: descriptor, listing, files, content_hash: sha256(JSON.stringify({ source: descriptor, files: listing })) };
}

/**
 * Validates and normalizes a PUT body against the stored configuration. Returns the next configuration and the skill
 * revisions it adds. Nothing is written here.
 */
export function normalizeConfiguration(s: Store, repositoryId: string, input: any, current: RoleConfiguration, authority: RoleConfigurationSources) {
  if (Object.keys(input).some(k => !['expected_revision', 'enabled', 'controller', 'roles', 'skills', 'deleted_roles'].includes(k))) invalid('unknown_field', Object.keys(input).find(k => !['expected_revision', 'enabled', 'controller', 'roles', 'skills', 'deleted_roles'].includes(k))!);
  if (!Number.isSafeInteger(input.expected_revision) || input.expected_revision < 0) invalid('expected_revision_required', 'expected_revision');
  if (input.expected_revision !== current.revision) fail(409, 'role_configuration_conflict', 'expected_revision');
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') invalid('invalid_role_configuration', 'enabled');
  // Skill bundles first: a role may reference a bundle saved in this same request.
  const skillInput = input.skills ?? [];
  if (!Array.isArray(skillInput) || skillInput.length > MAX_SKILL_BUNDLES) invalid('invalid_skill_bundles', 'skills');
  const pinned = skillInput.map((value: any, index: number) => pinSkill(s, repositoryId, value, index, current.skills.find(bundle => bundle.id === value?.id), authority));
  if (new Set(pinned.map((b: any) => b.id)).size !== pinned.length) invalid('duplicate_skill_bundle', 'skills');
  const added: any[] = [];
  let skills: RoleConfiguration['skills'];
  if (input.skills === undefined) {
    if (current.follows_default && current.skills.length) {
      // Saving a custom configuration for the first time freezes the default built-in bundles into skill_bundle_revisions.
      const defaultFull = new Map(buildDefaultProjectBundles(s).map(b => [b.id, b]));
      skills = current.skills.map(bundle => {
        const latest = authority.latestBundle(bundle.id);
        const revision = latest && latest.content_hash === bundle.content_hash ? Number(latest.revision) : Number(latest?.revision ?? 0) + 1;
        if (revision !== Number(latest?.revision)) {
          const built = defaultFull.get(bundle.id);
          if (built) added.push({ id: built.id, revision, source: built.source, files: built.fullFiles, content_hash: built.content_hash });
        }
        return { ...bundle, revision };
      });
    } else {
      skills = current.skills;
    }
  } else {
    skills = pinned.map((bundle: any) => {
      const latest = authority.latestBundle(bundle.id);
      const revision = latest && latest.content_hash === bundle.content_hash ? Number(latest.revision) : Number(latest?.revision ?? 0) + 1;
      if (revision !== Number(latest?.revision)) added.push({ ...bundle, revision });
      return { id: bundle.id, ...(bundle.name ? { name: bundle.name } : {}), ...(bundle.origin ? { origin: bundle.origin } : {}), revision, content_hash: bundle.content_hash, source: bundle.source, files: bundle.listing };
    });
  }
  const roleInput = input.roles ?? [];
  if (!Array.isArray(roleInput) || roleInput.length > 32) invalid('invalid_role_definitions', 'roles');
  const ids = roleInput.map((r: any, i: number) => {
    if (!r || typeof r !== 'object' || typeof r.role_id !== 'string' || !idPattern.test(r.role_id)) invalid('invalid_role_id', `roles[${i}].role_id`);
    if (r.role_id === 'coordinator') invalid('retired_role', `roles[${i}].role_id`);
    return r.role_id;
  });
  if (new Set(ids).size !== ids.length) invalid('duplicate_role', 'roles');
  if (ids.filter((id: string) => !rolePool.some(r => r.id === id)).length > 16) invalid('too_many_custom_roles', 'roles');
  const allowedKeys = ['role_id', 'enabled', 'name', 'responsibility', 'persona_prompt', 'model_profile_ref', 'skill_refs', 'skill_bundle_ref', 'skill_bundle_refs', 'harness_ref', 'permissions', 'environment_profile_ref', 'budget_policy_ref', 'output_schema_ref'];
  const rawDeleted = input.deleted_roles ?? [];
  if (!Array.isArray(rawDeleted) || rawDeleted.some(id => typeof id !== 'string' || !idPattern.test(id))) invalid('invalid_deleted_roles', 'deleted_roles');
  // Retired coordinator is already omitted on read; ignore older clients echoing it in deleted_roles.
  const deleted = rawDeleted.filter((id: string) => id !== 'coordinator');
  for (const id of deleted) {
    if (requiredRoles.includes(id)) invalid('role_required', `roles.${id}`);
    if (ids.includes(id)) invalid('role_delete_conflict', `roles.${id}`);
    if (!current.roles.some(role => role.role_id === id)) invalid('unknown_role', `roles.${id}`);
  }
  const all = [...new Set([...current.roles.map(role => role.role_id), ...ids])].filter(id => !deleted.includes(id));
  if (all.length > 32 || all.filter(id => !rolePool.some(role => role.id === id)).length > 16) invalid('too_many_custom_roles', 'roles');
  const roles: RoleDefinitionV2[] = all.map(id => {
    const previous = current.roles.find(r => r.role_id === id);
    const given = roleInput.find((r: any) => r.role_id === id) ?? (previous ? { ...previous, ...(current.legacy ? { harness_ref: undefined } : {}) } : { role_id: id }), field = `roles.${id}`, kind = roleKind(id), allowed = allowedFor(kind);
    const unknown = Object.keys(roleInput.find((r: any) => r.role_id === id) ?? {}).find(k => !allowedKeys.includes(k)); if (unknown) invalid('unknown_field', `${field}.${unknown}`);
    const [defaultName, defaultResponsibility] = names(id);
    const textField = (key: string, max: number, fallback: string) => { const value = given[key] ?? fallback; if (typeof value !== 'string' || value.length > max || value.includes('\0')) invalid('invalid_role_field', `${field}.${key}`); return value; };
    const enabled = given.enabled ?? true; if (typeof enabled !== 'boolean') invalid('invalid_role_field', `${field}.enabled`);
    // Mandatory roles (manager, qa) cannot be switched off, only configured.
    if (!enabled && requiredRoles.includes(id)) invalid('role_required', `${field}.enabled`);
    const pick = (key: string, list: { id: string; version: string }[], choices: string[], fallback: string, code: string) => {
      const ref = given[key] ?? { id: fallback }; if (!ref || typeof ref !== 'object' || typeof ref.id !== 'string') invalid('invalid_role_reference', `${field}.${key}`);
      if (!choices.includes(ref.id)) invalid(code, `${field}.${key}.id`);
      const entry = list.find(e => e.id === ref.id)!; if (ref.version !== undefined && ref.version !== entry.version) invalid('reference_version_unavailable', `${field}.${key}.version`);
      return { id: entry.id, version: entry.version };
    };
    const harnessInput = given.harness_ref ?? (!current.legacy ? previous?.harness_ref : undefined) ?? { id: defaultHarness() };
    if (!harnessInput || typeof harnessInput !== 'object' || Array.isArray(harnessInput) || typeof harnessInput.id !== 'string') invalid('invalid_role_reference', `${field}.harness_ref`);
    const isAntigravity = harnessInput.id === antigravityCliProductId;
    const allowedHarnessKeys = isAntigravity
      ? ['id', 'version', 'model_source', 'subscription_account_id', 'model', 'effort']
      : ['id', 'version', 'model_source'];
    const unknownHarnessKey = Object.keys(harnessInput).find(k => !allowedHarnessKeys.includes(k));
    if (unknownHarnessKey) invalid('unknown_field', `${field}.harness_ref.${unknownHarnessKey}`);
    const harness = harnesses.find(h => h.id === harnessInput.id); if (!harness) invalid(plannedBackend(harnessInput.id) ? 'agent_backend_unavailable' : 'unknown_role_harness', `${field}.harness_ref.id`);
    // A backend's declared capabilities, rather than a special Manager/Pi pairing, determine admission.
    if (!harness!.kinds.includes(kind)) invalid('harness_role_unsupported', `${field}.harness_ref.id`);
    if (harnessInput.version !== undefined && harnessInput.version !== harness!.version) invalid('harness_version_unavailable', `${field}.harness_ref.version`);
    if (harnessInput.model_source !== undefined && !isHarnessModelSource(harnessInput.model_source)) invalid('invalid_role_reference', `${field}.harness_ref.model_source`);
    const modelSource: HarnessModelSource = normalizeHarnessModelSource(harnessInput.model_source) ?? (!current.legacy && previous?.harness_ref?.id === harness!.id ? normalizeHarnessModelSource(previous.harness_ref.model_source) : null) ?? 'gateway';
    if (modelSource === 'local_config' && !LOCAL_CONFIG_CAPABLE_HARNESSES.has(harness!.id)) invalid('subscription_mode_not_implemented', `${field}.harness_ref.model_source`);
    let antigravitySubId: string | undefined;
    let antigravityModel: string | undefined;
    let antigravityEffort: string | undefined;
    if (isAntigravity) {
      if (harnessInput.subscription_account_id !== undefined && harnessInput.subscription_account_id !== null && harnessInput.subscription_account_id !== '') {
        if (typeof harnessInput.subscription_account_id !== 'string') invalid('invalid_role_reference', `${field}.harness_ref.subscription_account_id`);
        const trimmedId = harnessInput.subscription_account_id.trim();
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(trimmedId)) invalid('invalid_role_reference', `${field}.harness_ref.subscription_account_id`);
        if (authority.subscriptionAccount && (enabled || trimmedId !== previous?.harness_ref?.subscription_account_id)) {
          const subRow = authority.subscriptionAccount(antigravityCliProductId, trimmedId);
          if (!subRow || (subRow.enabled !== true && subRow.enabled !== 1)) {
            invalid('subscription_account_unavailable', `${field}.harness_ref.subscription_account_id`);
          }
        }
        antigravitySubId = trimmedId;
      }
      if (harnessInput.model !== undefined && harnessInput.model !== null && harnessInput.model !== '') {
        if (typeof harnessInput.model !== 'string') invalid('invalid_role_reference', `${field}.harness_ref.model`);
        const trimmedModel = harnessInput.model.trim();
        if (!trimmedModel || trimmedModel.length > 128 || /[\x00-\x1f\x7f]/.test(trimmedModel)) {
          invalid('invalid_role_reference', `${field}.harness_ref.model`);
        }
        antigravityModel = trimmedModel;
      }
      if (harnessInput.effort !== undefined && harnessInput.effort !== null && harnessInput.effort !== '') {
        if (typeof harnessInput.effort !== 'string' || !(ANTIGRAVITY_EFFORT_LEVELS as readonly string[]).includes(harnessInput.effort.trim())) {
          invalid('invalid_role_reference', `${field}.harness_ref.effort`);
        }
        antigravityEffort = harnessInput.effort.trim();
      }
    }
    let model: ModelProfileRef | null = null;
    if (given.model_profile_ref !== undefined && given.model_profile_ref !== null) {
      const ref = given.model_profile_ref, mfield = `${field}.model_profile_ref`;
      // An external-model driver (ACP) or local_config mode uses its own model configuration; a project model here would be silently ignored.
      if (harness!.externalModel || modelSource === 'local_config') invalid('harness_model_profile_unsupported', mfield);
      if (typeof ref !== 'object' || Array.isArray(ref) || typeof ref.model_id !== 'string') invalid('invalid_role_reference', mfield);
      if (Object.keys(ref).some(k => !['model_id', 'profile_hash', 'version', 'api', 'tool_calls', 'structured_output', 'name'].includes(k))) invalid('unknown_field', mfield);
      const row = visibleModel(s, repositoryId, ref.model_id);
      if (!row?.api_key) invalid('role_model_not_available', mfield + '.model_id');
      const hash = modelProfileHash(row!);
      if (ref.profile_hash !== undefined && ref.profile_hash !== hash) fail(409, 'role_model_profile_changed', mfield + '.profile_hash');
      const actualApi = modelProtocol(s, row as any).interface_type;
      const profile = { api: ref.api ?? actualApi, tool_calls: ref.tool_calls ?? true, structured_output: ref.structured_output ?? 'tool_call' };
      if (typeof profile.api !== 'string' || typeof profile.tool_calls !== 'boolean' || typeof profile.structured_output !== 'string') invalid('invalid_role_reference', mfield);
      checkMatrix(harness!, profile, mfield, invalid);
      if (!harness!.model_api.includes(actualApi)) invalid('harness_model_api_unsupported', mfield + '.api');
      model = { model_id: String(row!.id), name: String(row!.model_name), profile_hash: hash, version: Number(row!.version), ...profile };
    } else if (enabled && !harness!.externalModel && modelSource !== 'local_config') {
      const defaultModelId = authority.modelId;
      const defaultRow = defaultModelId ? visibleModel(s, repositoryId, String(defaultModelId)) : undefined;
      if (defaultRow?.api_key) {
        const actualApi = modelProtocol(s, defaultRow as any).interface_type;
        if (!harness!.model_api.includes(actualApi)) invalid('harness_model_api_unsupported', `${field}.model_profile_ref.api`);
      }
    }
    const explicitRole = roleInput.find((r: any) => r.role_id === id);
    const hasExplicitDirectSkills = Boolean(explicitRole && Object.hasOwn(explicitRole, 'skill_refs'));
    const hasExplicitBundleRefs = Boolean(explicitRole && (Object.hasOwn(explicitRole, 'skill_bundle_refs') || Object.hasOwn(explicitRole, 'skill_bundle_ref')));
    let directSkillRefs: RoleSkillRef[] = [];
    if (hasExplicitDirectSkills) {
      const resolved = resolveLibraryBundleItems(s, repositoryId, explicitRole.skill_refs, `${field}.skill_refs`, { allowEmpty: true, allowReadFields: true, readVersion: authority.readVersion });
      directSkillRefs = resolved.items;
    } else if (hasExplicitBundleRefs) {
      // Legacy callers explicitly binding or clearing skill_bundle_ref(s) replace default direct skill_refs.
      directSkillRefs = [];
    } else if (previous && Array.isArray(previous.skill_refs)) {
      directSkillRefs = previous.skill_refs;
    }

    let rawRefs: any[] = [];
    let singleRefMode = false;
    let explicitSkillRefs = false;
    if (explicitRole && Object.hasOwn(explicitRole, 'skill_bundle_refs')) {
      explicitSkillRefs = true;
      if (!Array.isArray(explicitRole.skill_bundle_refs) || explicitRole.skill_bundle_refs.length > MAX_SKILL_BUNDLES) {
        invalid('invalid_role_reference', `${field}.skill_bundle_refs`);
      }
      rawRefs = explicitRole.skill_bundle_refs;
      if (Object.hasOwn(explicitRole, 'skill_bundle_ref') && explicitRole.skill_bundle_ref !== undefined) {
        const firstId = rawRefs[0]?.id ?? null;
        const singleId = explicitRole.skill_bundle_ref === null ? null : explicitRole.skill_bundle_ref?.id;
        if (singleId !== firstId) invalid('invalid_role_reference', `${field}.skill_bundle_ref`);
      }
    } else if (explicitRole && Object.hasOwn(explicitRole, 'skill_bundle_ref')) {
      explicitSkillRefs = true;
      singleRefMode = true;
      if (explicitRole.skill_bundle_ref === null) {
        rawRefs = [];
      } else if (explicitRole.skill_bundle_ref && typeof explicitRole.skill_bundle_ref === 'object' && !Array.isArray(explicitRole.skill_bundle_ref)) {
        rawRefs = [explicitRole.skill_bundle_ref];
      } else {
        invalid('invalid_role_reference', `${field}.skill_bundle_ref`);
      }
    } else if (hasExplicitDirectSkills) {
      rawRefs = [];
    } else if (previous) {
      const prevRefs = Array.isArray(previous.skill_bundle_refs)
        ? previous.skill_bundle_refs
        : previous.skill_bundle_ref ? [previous.skill_bundle_ref] : [];
      // If a follows_default project submits an explicit custom `skills` list without re-listing implicit default bundles,
      // drop those unreferenced default bundles from untouched roles while still enforcing strict refs on saved projects.
      rawRefs = current.follows_default && input.skills !== undefined
        ? prevRefs.filter(r => skills.some((b: any) => b.id === r.id))
        : prevRefs;
    }

    const skillRefs: SkillBundleRef[] = [];
    const seenBundleIds = new Set<string>();
    const seenSkillSlugs = new Map<string, { skill_id: string; version: number; origin: string; bundle_id: string }>();
    for (const ref of directSkillRefs) {
      seenSkillSlugs.set(ref.slug, { skill_id: ref.skill_id, version: ref.version, origin: ref.origin, bundle_id: '@direct' });
    }
    const seenBundlePaths = new Map<string, { bundle_id: string; sha256: string }>();
    for (let i = 0; i < rawRefs.length; i++) {
      const ref = rawRefs[i];
      const sfield = singleRefMode ? `${field}.skill_bundle_ref` : `${field}.skill_bundle_refs[${i}]`;
      if (!ref || typeof ref !== 'object' || Array.isArray(ref) || typeof ref.id !== 'string') invalid('invalid_role_reference', sfield);
      const bundle = skills.find((b: any) => b.id === ref.id);
      if (!bundle) invalid('skill_bundle_not_found', sfield + '.id');
      if (explicitSkillRefs && ref.revision !== undefined && ref.revision !== bundle!.revision) {
        invalid('skill_bundle_revision_unavailable', sfield + '.revision');
      }
      if (seenBundleIds.has(bundle!.id)) continue;
      seenBundleIds.add(bundle!.id);
      if (bundle!.source?.type === 'library' && Array.isArray(bundle!.source.items)) {
        for (const item of bundle!.source.items) {
          const slug = String(item.slug ?? '');
          const prior = slug ? seenSkillSlugs.get(slug) : undefined;
          if (prior && (prior.skill_id !== item.skill_id || prior.version !== item.version)) {
            fail(400, 'skill_version_conflict', `${field}.skill_bundle_refs`, {
              slug,
              existing: prior,
              conflicting: { skill_id: item.skill_id, version: item.version, origin: item.origin, bundle_id: bundle!.id },
            });
          }
          if (slug) seenSkillSlugs.set(slug, { skill_id: item.skill_id, version: item.version, origin: item.origin, bundle_id: bundle!.id });
        }
      }
      for (const file of Array.isArray(bundle!.files) ? bundle!.files : []) {
        const fpath = String(file.path ?? '');
        const fsha = String(file.sha256 ?? '');
        if (!fpath) continue;
        const prior = seenBundlePaths.get(fpath);
        if (prior && prior.sha256 !== fsha) {
          fail(400, 'skill_version_conflict', `${field}.skill_bundle_refs`, {
            path: fpath,
            existing: prior,
            conflicting: { bundle_id: bundle!.id, sha256: fsha },
          });
        }
        if (!prior) seenBundlePaths.set(fpath, { bundle_id: bundle!.id, sha256: fsha });
      }
      skillRefs.push({ id: bundle!.id, revision: bundle!.revision, content_hash: bundle!.content_hash });
    }
    const skill: SkillBundleRef | null = skillRefs[0] ?? null;
    const budget = pick('budget_policy_ref', budgetPolicies, budgetPolicies.map(b => b.id), 'entry-default', 'unknown_budget_policy') as RoleDefinitionV2['budget_policy_ref'];
    if (budget.id === 'bounded' || budget.id === 'metered') {
      const b = given.budget_policy_ref, bfield = `${field}.budget_policy_ref`;
      // Integer limits and their bounds; metered adds the cumulative ones.
      const limits: Record<string, [number, number]> = { max_turns: [4, 256], max_output_tokens: [256, 32768], command_timeout_seconds: [10, 7200], ...(budget.id === 'metered' ? { max_total_tokens: [1000, 100_000_000], max_model_requests: [1, 10000], max_tool_calls: [1, 10000], max_wall_seconds: [60, 86400] } : {}) };
      // Legacy max_cost is accepted on read/save but never copied into the normalized resource limits.
      const budgetFields = ['id', 'version', ...Object.keys(limits), ...(budget.id === 'metered' ? ['max_cost'] : [])];
      const unknown = Object.keys(b).find(k => !budgetFields.includes(k)); if (unknown) invalid('unknown_field', `${bfield}.${unknown}`);
      if (budget.id==='bounded'&&Object.keys(b).every(k => k === 'id' || k === 'version')) invalid('invalid_budget_policy', bfield);
      for (const [key, [min, max]] of Object.entries(limits)) if (b[key] !== undefined && (!Number.isSafeInteger(b[key]) || b[key] < min || b[key] > max)) invalid('invalid_budget_policy', `${bfield}.${key}`);
      Object.assign(budget, Object.fromEntries(Object.keys(limits).filter(k => b[k] !== undefined).map(k => [k, b[k]])));
    }
    if (given.environment_profile_ref && typeof given.environment_profile_ref === 'object') {
      if (given.environment_profile_ref.id === 'isolated-workspace' && kind === 'writer') given.environment_profile_ref = { id: 'task-workspace' };
      else if (given.environment_profile_ref.id === 'isolated-candidate' && (kind === 'observer' || kind === 'evaluator')) given.environment_profile_ref = { id: allowed.environment[0]! };
    }
    const environmentRef = pick('environment_profile_ref', environmentProfiles, allowed.environment, allowed.environment[0]!, 'environment_profile_not_allowed');
    const permissionInput = given.permissions ?? previous?.permissions ?? defaultPermissions(id, kind);
    if (!permissionInput || typeof permissionInput !== 'object' || Array.isArray(permissionInput)) invalid('invalid_role_permissions', `${field}.permissions`);
    for (const [key, value] of Object.entries(permissionInput)) {
      if (!validPermissionInput(key, value, previous?.permissions ?? defaultPermissions(id,kind))) invalid('invalid_role_permission', `${field}.permissions.${key}`);
    }
    const permissions = updatePermissions(previous?.permissions ?? defaultPermissions(id,kind),permissionInput);
    const definition: RoleDefinitionV2 = { role_id: id, revision: 0, enabled, kind, name: textField('name', 80, defaultName), responsibility: textField('responsibility', 2000, defaultResponsibility),
      persona_prompt: textField('persona_prompt', 32000, previous?.persona_prompt ?? roleTemplate(id)), model_profile_ref: model, skill_refs: directSkillRefs, skill_bundle_ref: skill, skill_bundle_refs: skillRefs,
      harness_ref: {
        id: harness!.id,
        version: harness!.version,
        ...(modelSource === 'local_config' ? { model_source: 'local_config' as const } : {}),
        ...(antigravitySubId ? { subscription_account_id: antigravitySubId } : {}),
        ...(antigravityModel ? { model: antigravityModel } : {}),
        ...(antigravityEffort ? { effort: antigravityEffort } : {}),
      },
      permissions,
      environment_profile_ref: environmentRef,
      budget_policy_ref: budget, output_schema_ref: pick('output_schema_ref', outputSchemas, allowed.output, allowed.output[0]!, 'output_schema_not_allowed') };
    // Echoing an old V2 id (as the console does on every save) is not a new backend choice.
    if (id === 'dev' && (current.legacy || !previous?.harness_ref || previous.entry_harness_source === 'role' || harness!.id !== previous.harness_ref.id))
      definition.entry_harness_source = 'role';
    // A role's revision moves only when its own definition changes. Leaving the defaults saves every role for the first time.
    definition.revision = previous && !current.legacy && !current.follows_default && definitionHash(previous) === definitionHash(definition) ? previous.revision : (previous?.revision ?? 0) + 1;
    return definition;
  });
  const controllerInput = input.controller ?? {};
  if (typeof controllerInput !== 'object' || Array.isArray(controllerInput) || Object.keys(controllerInput).some(k => !['role', 'entries'].includes(k))) invalid('invalid_controller', 'controller');
  const controllerRole = controllerInput.role ?? 'manager';
  // Exactly one project controller: the controller-kind role.
  if (roles.find(r => r.role_id === controllerRole)?.kind !== 'controller') invalid('invalid_controller', 'controller.role');
  const entryInput = controllerInput.entries ?? current.controller.entries;
  if (!entryInput || typeof entryInput !== 'object' || Object.keys(entryInput).some(k => !entries.includes(k as Entry)) || Object.values(entryInput).some(v => typeof v !== 'boolean')) invalid('invalid_controller_entries', 'controller.entries');
  // Accept retired booleans from older clients, but they no longer opt work out of Manager execution.
  const deletedBuiltin = [...new Set([...(current.deleted_roles ?? []).filter(d => !ids.includes(d)), ...deleted.filter((d: string) => rolePool.some(r => r.id === d))])];
  const config: RoleConfiguration = { schema: 2, revision: current.revision + 1, enabled: true, controller: { role: controllerRole, entries: managerEntries() }, roles, ...(deletedBuiltin.length ? { deleted_roles: deletedBuiltin } : {}), skills };
  if (Buffer.byteLength(JSON.stringify(config)) > 512 * 1024) invalid('role_configuration_too_large', 'roles');
  return { config, added };
}

/** Loads just the skill versions and bundle rows the submitted delta can reference. */
async function readConfigurationSources(s: Store, repositoryId: string, input: any, current: RoleConfiguration): Promise<RoleConfigurationSources> {
  const sql = s.pg.sql;
  const bundles: any[] = Array.isArray(input.skills) ? input.skills.slice(0, MAX_SKILL_BUNDLES) : [];
  const ids = [...new Set([...current.skills.map(bundle => bundle.id), ...bundles.map(bundle => bundle?.id).filter(id => typeof id === 'string')])];
  const latest = new Map<string, Row>(), pinned = new Map<string, Row>();
  if (ids.length) {
    for (const row of await sql`SELECT DISTINCT ON (id) id,revision,content_hash FROM skill_bundle_revisions
      WHERE repository_id=${repositoryId} AND id=ANY(${ids}::text[]) ORDER BY id,revision DESC`) latest.set(row.id, row);
    for (const bundle of current.skills) {
      if (!bundles.some(input => input?.id === bundle.id)) continue;
      const [row] = await sql`SELECT source,files,content_hash FROM skill_bundle_revisions
        WHERE repository_id=${repositoryId} AND id=${bundle.id} AND revision=${bundle.revision}`;
      if (row) pinned.set(bundle.id+'@'+bundle.revision, row);
    }
  }
  const refs = [
    ...bundles.flatMap(bundle => Array.isArray(bundle?.source?.items) ? bundle.source.items.slice(0, 64) : []),
    ...(Array.isArray(input.roles) ? input.roles.slice(0, 64).flatMap((role: any) => Array.isArray(role?.skill_refs) ? role.skill_refs.slice(0, 64) : []) : []),
  ];
  const versions = new Map<string, Awaited<ReturnType<typeof readSkillVersion>> | HttpError>();
  for (const ref of refs) {
    if (typeof ref?.skill_id !== 'string' || !Number.isSafeInteger(ref.version) || ref.version < 1) continue;
    const key = ref.skill_id + '@' + ref.version;
    if (versions.has(key)) continue;
    try { versions.set(key, await readSkillVersion(s, repositoryId, ref.skill_id, ref.version)); }
    catch (error) { if (error instanceof HttpError) versions.set(key, error); else throw error; }
  }
  const subscriptionIds: string[] = [...new Set<string>(
    (Array.isArray(input.roles) ? input.roles : [])
      .map((r: any) => r?.harness_ref?.subscription_account_id)
      .filter((id: unknown): id is string => typeof id === 'string' && id.trim().length > 0)
      .map((id: string) => id.trim()),
  )];
  const subscriptionRows = new Map<string, Row>();
  if (subscriptionIds.length) {
    for (const row of await sql`SELECT id, cli, label, enabled, status FROM cli_subscription_accounts WHERE id = ANY(${subscriptionIds}::text[])`) {
      subscriptionRows.set(`${String(row.cli)}:${String(row.id)}`, row);
    }
  }
  return {
    bundle: (id, revision) => pinned.get(id+'@'+revision),
    latestBundle: id => latest.get(id),
    modelId: (await readPolicy(s, repositoryId))?.model_id ?? null,
    ruleFiles: await cachedRuleFiles(s, repositoryId),
    subscriptionAccount: (cli, id) => subscriptionRows.get(`${cli}:${id}`),
    readVersion: (skillId, version) => {
      const value = versions.get(skillId+'@'+version);
      if (!value) return fail(404, 'skill_version_not_found');
      if (value instanceof HttpError) throw value;
      return value;
    },
  };
}

/** Saves the configuration head, immutable revision, and any new bundles under the project configuration lock. */
export async function saveConfiguration(s: Store, repositoryId: string, input: any, actor: string): Promise<RoleConfiguration> {
  return s.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const [project] = await sql`SELECT id FROM repositories WHERE id=${repositoryId} FOR UPDATE`;
    if (!project) return fail(404, 'repository_not_found');
    const current = await liveRoleConfiguration(s, repositoryId);
    if (!Number.isSafeInteger(input?.expected_revision) || input.expected_revision < 0) invalid('expected_revision_required', 'expected_revision');
    if (input.expected_revision !== current.revision) fail(409, 'role_configuration_conflict', 'expected_revision');
    const now = new Date().toISOString();
    const revisions: [string, number][] = [];
    const writeRevision = async (revision: number, config: object) => {
      const saved = { ...config, updated_at: now, updated_by: actor };
      await sql`INSERT INTO role_config_revisions(repository_id,revision,config,hash,actor,created_at)
        VALUES(${repositoryId},${revision},${JSON.stringify(saved)},${short(config)},${actor},${now})`;
      revisions.push([repositoryId, revision]);
      return saved;
    };
    let revision = current.revision + 1, saved: object;
    let removed: string[] = [];
    if (input.follow_default !== undefined) {
      const extra = Object.keys(input).find(k => !['expected_revision', 'follow_default'].includes(k));
      if (extra) invalid('unknown_field', extra);
      if (input.follow_default !== true) invalid('invalid_role_configuration', 'follow_default');
      if (current.follows_default) return current;
      removed = current.roles.map(role => role.role_id).filter(id => !rolePool.some(role => role.id === id));
      const [history] = await sql`SELECT 1 FROM role_config_revisions WHERE repository_id=${repositoryId} AND revision=${current.revision}`;
      if (!history) {
        const { updated_at: _at, updated_by: _by, ...kept } = { ...current, revision };
        await writeRevision(revision++, kept);
      }
      saved = await writeRevision(revision, { schema: 2, revision, follows_default: true });
    } else {
      const { config, added } = normalizeConfiguration(s, repositoryId, input, current, await readConfigurationSources(s, repositoryId, input, current));
      removed = input.deleted_roles ?? [];
      for (const bundle of added) {
        const files = bundle.files.map((f: any) => {
          const raw = Buffer.from(f.content, f.encoding === 'base64' ? 'base64' : 'utf8');
          return { path: f.path, sha256: sha256(raw), bytes: raw.length, content: f.content, ...(f.encoding === 'base64' ? { encoding: 'base64' } : {}), ...(f.executable ? { executable: true } : {}) };
        });
        await sql`INSERT INTO skill_bundle_revisions(repository_id,id,revision,source,files,content_hash,created_at)
          VALUES(${repositoryId},${bundle.id},${bundle.revision},${JSON.stringify(bundle.source)},${JSON.stringify(files)},${bundle.content_hash},${now})`;
      }
      saved = await writeRevision(revision, config);
    }
    if (removed.length) {
      const policy = await readPolicy(s, repositoryId);
      let limits: unknown;
      try { limits = JSON.parse(policy?.role_concurrency ?? '{}'); } catch { limits = {}; }
      if (limits && typeof limits === 'object' && !Array.isArray(limits)) {
        for (const role of removed) delete (limits as Record<string, unknown>)[role];
        await writePolicy(s, sql, repositoryId, { role_concurrency: JSON.stringify(limits) });
      }
    }
    await sql`INSERT INTO role_config_heads(repository_id,revision,follows_default,config)
      VALUES(${repositoryId},${revision},${input.follow_default === true},${JSON.stringify(saved)})
      ON CONFLICT(repository_id) DO UPDATE SET revision=excluded.revision,follows_default=excluded.follows_default,config=excluded.config`;
    await s.changes.changed('role_config_heads');
    return effectiveRoleConfiguration(s, repositoryId, JSON.stringify(saved));
  });
}
export async function configurationRevision(s: Store, repositoryId: string, revision: number): Promise<RoleConfiguration | undefined> {
  const [row] = await s.pg.sql`SELECT config FROM role_config_revisions WHERE repository_id=${repositoryId} AND revision=${revision}`;
  return row ? JSON.parse(row.config) : undefined;
}
async function readSkillBundle(s: Store, repositoryId: string, ref: SkillBundleRef): Promise<Row | undefined> {
  const [row] = await s.pg.sql`SELECT files,content_hash FROM skill_bundle_revisions
    WHERE repository_id=${repositoryId} AND id=${ref.id} AND revision=${ref.revision}`;
  return row;
}

export async function readSkillFiles(s: Store, repositoryId: string, ref: SkillBundleRef): Promise<{ path: string; sha256: string; bytes: number; content: string; encoding?: SkillFileEncoding; executable?: boolean }[]> {
  const row = await readSkillBundle(s, repositoryId, ref);
  if (!row || row.content_hash !== ref.content_hash)
    return stop('skill_bundle_unavailable', 'waiting_configuration', `技能包 ${ref.id}@${ref.revision} 已不存在或内容不一致。`);
  return JSON.parse(row.files);
}

/**
 * Resolves all skill bundles explicitly bound to `definition` (`skill_bundle_refs`, falling back to legacy `skill_bundle_ref`),
 * reading saved revisions from `skill_bundle_revisions` and unpersisted `follows_default` built-in library bundles directly
 * from `skill_versions` so preview/dispatch paths remain side-effect free.
 */
export async function resolveRoleBoundBundles(
  s: Store,
  repositoryId: string,
  config: RoleConfiguration,
  definition: RoleDefinitionV2,
): Promise<BoundRoleBundle[]> {
  const out: BoundRoleBundle[] = [];
  for (const ref of Array.isArray(definition.skill_refs) ? definition.skill_refs : []) {
    let resolved;
    try {
      resolved = await readSkillVersion(s, repositoryId, String(ref.skill_id), Number(ref.version));
    } catch {
      return stop('skill_unavailable', 'waiting_configuration', `Skill ${ref.skill_id}@v${ref.version} 已不存在或不可访问。`);
    }
    if (ref.content_hash && resolved.version.content_hash !== ref.content_hash) {
      return stop('skill_unavailable', 'waiting_configuration', `Skill ${ref.skill_id}@v${ref.version} 内容校验不一致。`);
    }
    const files: { path: string; sha256: string; bytes: number; content: string; encoding?: SkillFileEncoding; executable?: boolean }[] = resolved.version.files.map(file => ({
      path: `${resolved.skill.slug}/${file.path}`,
      sha256: file.sha256,
      bytes: file.bytes,
      content: file.content,
      ...(file.encoding === 'base64' ? { encoding: 'base64' as const } : {}),
      ...(file.executable ? { executable: true } : {}),
    }));
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    out.push({
      bundle: {
        id: resolved.skill.id,
        revision: resolved.version.version,
        content_hash: resolved.version.content_hash,
        source: {
          type: 'skill_ref',
          origin: resolved.skill.origin === 'builtin' ? 'builtin' : 'project',
          skill_id: resolved.skill.id,
          version: resolved.version.version,
          slug: resolved.skill.slug,
          skill_origin: resolved.skill.origin,
        },
        files: files.map(({ path, sha256: d, bytes }) => ({ path, sha256: d, bytes })),
      },
      files,
      persisted: false,
    });
  }

  const refs = Array.isArray(definition.skill_bundle_refs)
    ? definition.skill_bundle_refs
    : definition.skill_bundle_ref ? [definition.skill_bundle_ref] : [];
  for (const ref of refs) {
    const bundle = config.skills.find(b => b.id === ref.id && b.revision === ref.revision)
      ?? config.skills.find(b => b.id === ref.id);
    const storedRow = await readSkillBundle(s, repositoryId, ref);
    if (storedRow && storedRow.content_hash === ref.content_hash) {
      const files = JSON.parse(String(storedRow.files));
      const effectiveBundle = bundle
        ? { id: bundle.id, revision: bundle.revision, content_hash: bundle.content_hash, source: bundle.source, files: bundle.files }
        : { id: ref.id, revision: ref.revision, content_hash: ref.content_hash, source: { type: 'inline' }, files: files.map(({ path, sha256: d, bytes }: any) => ({ path, sha256: d, bytes })) };
      out.push({ bundle: effectiveBundle, files, persisted: true });
      continue;
    }
    if (bundle?.source?.type === 'library' && Array.isArray(bundle.source.items)) {
      const files: { path: string; sha256: string; bytes: number; content: string; encoding?: SkillFileEncoding; executable?: boolean }[] = [];
      for (const item of bundle.source.items) {
        const resolved = await readSkillVersion(s, repositoryId, String(item.skill_id), Number(item.version));
        for (const file of resolved.version.files) {
          files.push({
            path: `${resolved.skill.slug}/${file.path}`,
            sha256: file.sha256,
            bytes: file.bytes,
            content: file.content,
            ...(file.encoding === 'base64' ? { encoding: 'base64' as const } : {}),
            ...(file.executable ? { executable: true } : {}),
          });
        }
      }
      files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      out.push({
        bundle: { id: bundle.id, revision: bundle.revision, content_hash: bundle.content_hash, source: bundle.source, files: bundle.files },
        files,
        persisted: false,
      });
      continue;
    }
    // Missing or tampered saved revision fails closed via readSkillFiles().
    const files = await readSkillFiles(s, repositoryId, ref);
    out.push({
      bundle: bundle ?? { id: ref.id, revision: ref.revision, content_hash: ref.content_hash, source: { type: 'inline' }, files: files.map(({ path, sha256: d, bytes }) => ({ path, sha256: d, bytes })) },
      files,
      persisted: true,
    });
  }
  return out;
}

export interface RoleSnapshot {
  schema: 2; repository_id: string; role_id: string; kind: RoleKind; role_revision: number; config_revision: number; legacy: boolean; name: string; responsibility: string;
  prompt: { framework_hash: string; persona_hash: string; system_hash: string };
  model: { source: 'role' | 'workflow' | 'project' | 'external_harness' | 'local_config'; workflow: string; requested: ModelProfileRef | null; id: string; version: number; name: string; profile_hash: string | null; api: string | null; tool_calls: boolean | null; structured_output: string | null };
  skills: { id: string; revision: number; content_hash: string; source: any; files: { path: string; sha256: string; bytes: number }[] } | null;
  harness: {
    id: string; version: string; session: string; events: string; environment: string; runtime: { package: string; version: string } | null;
    source: 'role' | 'entry_executor' | 'legacy';
    model_source?: HarnessModelSource;
    subscription_account_id?: string;
    model?: string;
    effort?: string;
  };
  capability: { id: string; version: string; tools: readonly string[] | null; authorities: Record<string, boolean>; permissions?: RolePermissions };
  environment: { id: string; version: string; workspace: string; repository: boolean; isolation?: string };
  budget: RoleDefinitionV2['budget_policy_ref'];
  output_schema: { id: string; version: string; tool: string | null };
}
/** Only environment/background rules are fixed; all role duties live in the editable template. */
export function rolePrompt(definition: RoleDefinitionV2) {
  return systemInstructions + '\n\nRole instructions:\n' + definition.persona_prompt;
}

/**
 * Resolves one role for one work type into an auditable run snapshot and its run-time model. Read-only apart from storing
 * the snapshot body and its effective skill bundle under their own hashes. Preview resolution stores neither.
 * Model order: the role's explicit profile, then the work type's model, then the
 * project default; the actual result is part of the snapshot. Unsupported combinations stop here, before any run starts.
 */
export async function resolveRole(s: Store, repositoryId: string, roleId: string, workflow: string,
  options: ResolveRoleOptions & { configuration?: RoleConfiguration } = {}) {
  const config = options.configuration ? roleConfiguration(s, repositoryId, options.configuration) : await liveRoleConfiguration(s, repositoryId);
  return resolveConfiguredRole(s, repositoryId, roleId, workflow, config, options);
}

type FallbackRoleModel = { model: ReturnType<typeof openModel>; source: 'workflow' | 'project' };
interface ResolveRoleOptions {
  expectedRevision?: number;
  harness?: string;
  pinned?: boolean;
  persist?: boolean;
  entryExecutor?: boolean;
  fallbackModel?: () => FallbackRoleModel | Promise<FallbackRoleModel>;
  /** Trusted base-branch `.agents/skills/` snapshot for this task; `undefined` reads the project's rule cache. */
  repositorySkills?: { sha: string | null; files: Record<string, string> } | null;
}

/** Resolves a role from an already normalized configuration read for this request. */
export async function resolveConfiguredRole(s: Store, repositoryId: string, roleId: string, workflow: string,
  config: RoleConfiguration, options: ResolveRoleOptions) {
  if (options.expectedRevision !== undefined && options.expectedRevision !== config.revision) stop('role_configuration_changed', 'retry_wait', `角色配置已更新到 revision ${config.revision}，请求的是 ${options.expectedRevision}。`);
  const definition = config.roles.find(r => r.role_id === roleId), field = `roles.${roleId}`;
  if (!definition) return stop('unknown_role', 'waiting_configuration', `${field}：项目没有这个角色。`);
  if (!definition.enabled) return stop('role_disabled', 'waiting_configuration', `${field}.enabled：角色已停用。`);
  const entryHarness = options.entryExecutor && roleId === 'dev' && definition.entry_harness_source !== 'role' ? 'pi' : undefined;
  const harnessOverride = options.harness ?? entryHarness;
  const harnessId = harnessOverride ?? definition.harness_ref.id, harness = harnesses.find(h => h.id === harnessId);
  if (!harness) return stop('unknown_role_harness', 'waiting_configuration', `${field}.harness_ref.id：没有注册 ${harnessId}。`);
  if (!harnessOverride && harness.version !== definition.harness_ref.version) return stop('harness_version_unavailable', 'waiting_configuration', `${field}.harness_ref.version：固定的是 ${definition.harness_ref.version}，当前注册的是 ${harness.version}。`);
  const modelSource: HarnessModelSource = !harnessOverride ? (normalizeHarnessModelSource(definition.harness_ref.model_source) ?? 'gateway') : 'gateway';
  assertHarnessModelSourceImplemented(modelSource, `${field}.harness_ref.model_source`, harness.id);
  // Container backends must enforce their declared kinds even for legacy bindings and explicit overrides.
  if(runsInTaskCheckout(harness)&&!harness.kinds.includes(definition.kind))return stop('harness_role_unsupported','waiting_configuration',`${field}.harness_ref.id：${harness.id} 未声明 ${definition.kind} 能力。`);
  // Resolve the model in order, and keep the precise reason when a configured one is not usable.
  let model: ReturnType<typeof openModel>, source: RoleSnapshot['model']['source'], profile: { api: string | null; tool_calls: boolean | null; structured_output: string | null } = { api: 'openai-chat-completions', tool_calls: true, structured_output: 'tool_call' }, profileHash: string | null;
  let resolvedSubAccountId: string | undefined;
  let resolvedAntigravityModel: string | undefined;
  let resolvedAntigravityEffort: string | undefined;
  const hasConfigOverride = (harness.id === 'claude_code' && Boolean(process.env.BOT_CLAUDE_CODE_CONFIG)) || (harness.id === 'codex' && Boolean(process.env.BOT_CODEX_CONFIG));
  if (modelSource === 'local_config') {
    // Local project-computer config mode (#1260): platform injects no model configuration; CLI reads /workspace/home.
    if (definition.model_profile_ref) return stop('harness_model_profile_unsupported', 'waiting_configuration', `${field}.model_profile_ref：${harness.id} 已设为项目电脑内自行配置，不能再指定平台模型。`);
    model = { id: `${harness.id}:local_config`, version: 1, url: '', key: '', model: 'local_config', pricing: null as any };
    source = 'local_config';
    profile = { api: null, tool_calls: null, structured_output: null };
    profileHash = null;
  } else if (harness.externalModel) {
    // The driver brings its own model: no project model is resolved, opened or substituted, and a role model is an error.
    if (definition.model_profile_ref) return stop('harness_model_profile_unsupported', 'waiting_configuration', `${field}.model_profile_ref：${harness.id} 使用执行器自带的模型，不能再指定项目模型。`);
    if (harness.id === antigravityCliProductId) {
      const explicitSubId = !harnessOverride ? definition.harness_ref.subscription_account_id?.trim() : undefined;
      const resolvedSub = await getStoreSubscriptionService(s).resolveAccountForRun('antigravity_cli', explicitSubId);
      resolvedSubAccountId = resolvedSub.account.id;
      resolvedAntigravityModel = !harnessOverride ? definition.harness_ref.model?.trim() || undefined : undefined;
      resolvedAntigravityEffort = !harnessOverride ? definition.harness_ref.effort?.trim() || undefined : undefined;
      model = {
        id: `${antigravityCliProductId}:${resolvedSub.account.id}`,
        version: 1,
        url: '',
        key: '',
        model: resolvedAntigravityModel || `${antigravityCliProductId}:default`,
        pricing: null as any,
      };
      source = 'external_harness';
      profile = { api: null, tool_calls: null, structured_output: null };
      profileHash = null;
    } else {
      model = { id: harness.id, version: 1, url: '', key: '', model: 'external', pricing: null as any }; source = 'external_harness'; profile = { api: null, tool_calls: null, structured_output: null }; profileHash = null;
    }
  } else if (definition.model_profile_ref) {
    const ref = definition.model_profile_ref, row = await readVisibleModel(s, repositoryId, ref.model_id);
    if (!row?.api_key) return stop('role_model_not_available', 'waiting_configuration', `${field}.model_profile_ref.model_id：模型 ${ref.model_id} 已删除、撤销或没有凭据；不会换用其他模型。`);
    if (modelProfileHash(row) !== ref.profile_hash) return stop('role_model_profile_changed', 'waiting_configuration', `${field}.model_profile_ref.profile_hash：模型 ${ref.model_id} 的地址或名称已变化，请重新保存角色配置。`);
    model = openModel(s, row); source = 'role';
    const effectiveApi = model.protocol?.interface_type ?? ref.api;
    profile = { api: effectiveApi, tool_calls: ref.tool_calls, structured_output: ref.structured_output }; profileHash = ref.profile_hash;
  } else {
    try {
      const fallback = await options.fallbackModel?.();
      model = fallback?.model ?? await selectedModel(s, repositoryId, undefined, await readPolicy(s, repositoryId) ?? {});
      source = fallback?.source ?? 'project';
      profile = { api: model.protocol?.interface_type ?? 'openai-chat-completions', tool_calls: true, structured_output: 'tool_call' };
      profileHash = modelProfileHash({ api_url: model.url, model_name: model.model });
    } catch (err) {
      if (hasConfigOverride && (err as any)?.code === 'model_not_configured') {
        model = { id: harness.id, version: 1, url: '', key: '', model: 'external', pricing: null as any };
        source = 'external_harness';
        profile = { api: null, tool_calls: null, structured_output: null };
        profileHash = null;
      } else {
        throw err;
      }
    }
  }
  if (!harness.externalModel && source !== 'external_harness' && source !== 'local_config') {
    checkMatrix(harness, profile as { api: string; tool_calls: boolean; structured_output: string }, `${field}.model_profile_ref`, (code, at) => {
      const detail = code === 'harness_model_api_unsupported'
        ? `${at}：${harness.id} 不支持模型接口协议 ${profile.api}（支持：${harness.model_api.join('、')}）；统一透传网关不做跨协议转换。`
        : `${at}：${harness.id} 不支持这个模型配置。`;
      throw new TaskError(code, 'waiting_configuration', detail);
    });
  }
  if (!harness.kinds.includes(definition.kind) && !harnessOverride && !config.legacy) return stop('harness_role_unsupported', 'waiting_configuration', `${field}.harness_ref.id：${harness.id} 不能运行 ${definition.kind} 角色。`);
  const permission = permissionSnapshot(definition.permissions,definition.kind);
  const environment = environmentProfiles.find(e => e.id === definition.environment_profile_ref.id)!, schema = outputSchemas.find(o => o.id === definition.output_schema_ref.id)!;
  const boundBundles = await resolveRoleBoundBundles(s, repositoryId, config, definition);
  const repositorySource=options.repositorySkills===undefined
    ? await (async()=>{const cached=await trustedCachedRuleFiles(s,repositoryId);return cached?{sha:cached.sha,files:cached.files}:null;})()
    : options.repositorySkills;
  const skills=await roleSkills(s,repositoryId,{id:roleId,kind:definition.kind},boundBundles,options.persist!==false,repositorySource);
  const system = rolePrompt(definition);
  const snapshot: RoleSnapshot = { schema: 2, repository_id: repositoryId, role_id: roleId, kind: definition.kind, role_revision: definition.revision, config_revision: config.revision, legacy: !!config.legacy,
    name: definition.name, responsibility: definition.responsibility,
    prompt: { framework_hash: sha256(systemInstructions), persona_hash: sha256(definition.persona_prompt), system_hash: sha256(system) },
    model: { source, workflow, requested: definition.model_profile_ref, id: model.id, version: model.version, name: model.model, profile_hash: profileHash, ...profile },
    skills,
    harness: {
      id: harness.id, version: harness.version, session: harness.session, events: harness.events, environment: harness.environment, runtime: harness.runtime,
      source: harnessOverride ? (options.pinned ? 'legacy' : 'entry_executor') : config.legacy ? 'legacy' : 'role',
      ...(modelSource === 'local_config' ? { model_source: 'local_config' as const } : {}),
      ...(resolvedSubAccountId ? { subscription_account_id: resolvedSubAccountId } : {}),
      ...(resolvedAntigravityModel ? { model: resolvedAntigravityModel } : {}),
      ...(resolvedAntigravityEffort ? { effort: resolvedAntigravityEffort } : {}),
    },
    capability: permission,
    environment: { id: environment.id, version: environment.version, workspace: environment.workspace, repository: environment.repository },
    budget: definition.budget_policy_ref, output_schema: { id: schema.id, version: schema.version, tool: schema.tool } };
  const id = sha256(JSON.stringify(snapshot));
  if (options.persist !== false) {
    const sql = s.pg.sql;
    await sql`INSERT INTO role_snapshots(id,repository_id,role,config_revision,role_revision,snapshot,created_at)
      VALUES(${id},${repositoryId},${roleId},${config.revision},${definition.revision},${JSON.stringify(snapshot)},now()) ON CONFLICT(id) DO NOTHING`;
  }
  return { id, snapshot, definition, system, model };
}

/**
 * Live authority of a running role. A snapshot explains what a run started with; it never keeps authority that has since
 * been withdrawn. Disabling the role or narrowing its permissions stops further tool use. This is the synchronous check
 * against the project's role configuration as the run last read it (checkRoleAuthority reads it).
 */
export function roleAuthority(config: RoleConfiguration, snapshot: RoleSnapshot, tool?: string, direct=false): string | null {
  return roleRefusal(config, snapshot, tool, direct);
}

export async function checkRoleAuthority(s: Store, repositoryId: string, snapshot: RoleSnapshot, tool?: string, direct=false, config?: RoleConfiguration): Promise<string | null> {
  return roleRefusal(config ?? await liveRoleConfiguration(s, repositoryId), snapshot, tool, direct);
}

function roleRefusal(config: RoleConfiguration, snapshot: RoleSnapshot, tool?: string, _direct=false): string | null {
  const definition = config.roles.find(r => r.role_id === snapshot.role_id);
  if (!definition) return 'role_removed';
  if (!definition.enabled) return 'role_disabled';
  const live = definition.permissions;
  for (const name of ['read_file','write_file','run_command']) if(snapshot.capability.permissions&&permitsTool(snapshot.capability.permissions,name)&&!permitsTool(live,name))return 'capability_revoked';
  const reads=snapshot.capability.permissions?githubReadScopes(snapshot.capability.permissions)
    :snapshot.capability.tools?.includes('github_read_token')?['issues','pull_requests','contents','actions','checks','statuses']:[];
  if(reads.some(scope=>!githubReadScopes(live).includes(scope)))return 'capability_revoked';
  if (tool && snapshot.capability.tools && !snapshot.capability.tools.includes(tool)) return 'tool_not_in_permissions';
  if (tool && !permitsTool(live, tool)) return 'capability_revoked';
  return null;
}
