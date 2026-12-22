import type { Store } from '../storage/database.js';
import type { Queryable, TransactionSql } from '../db/database.js';
import { repository, type Actor } from '../app/auth.js';
import { fail, HttpError, randomId, type Json } from '../core/security.js';
import { authorize, confinedTenant, principalHolds } from '../identity/authorization.js';
import { loadIdentityView, type IdentityView } from '../identity/directory.js';
import { parseComponentsInput, parseOwnerInput, parseRolesInput } from './responsibility-rules.js';

// Project responsibilities (#55, slice 1): the components of a project, its architects, each component's SEs and its
// Owner. A responsibility routes decisions and explains them; it grants nothing, and every write is checked here, on
// the server, against the grants of the acting principal and of the people it names.
//
// A read answers from the identity directory. A write loads the identity of the people it names inside its transaction
// and locks the project's row in `project_responsibility_sets`, so a holder who lost authority meanwhile is seen, and
// two writers of the same revision cannot both commit. The answer of a write is read through that same transaction.

export type Eligibility = { eligible: boolean; reason: string | null };

/** Why a holder is (not) routable now: an active person with `tasks.read` here, plus `release.manage` for the Owner. */
export function eligibility(view: IdentityView, principal: string, tenant: string | null, project: string, role: string): Eligibility {
  const row = view.principal(principal);
  if (!row) return { eligible: false, reason: 'principal_not_found' };
  if (row.kind !== 'human') return { eligible: false, reason: 'not_a_person' };
  if (!row.active || !row.user_id || !view.user(row.user_id)?.active) return { eligible: false, reason: 'account_inactive' };
  if (!principalHolds(view, principal, 'tasks.read', tenant, project)) return { eligible: false, reason: 'tasks_read_missing' };
  if (role === 'project_owner' && !principalHolds(view, principal, 'release.manage', tenant, project)) return { eligible: false, reason: 'release_manage_missing' };
  return { eligible: true, reason: null };
}
function requireEligible(view: IdentityView, principal: string, tenant: string | null, project: string, role: string, field: string): void {
  const state = eligibility(view, principal, tenant, project, role);
  if (!state.eligible) fail(400, 'responsibility_invalid', field, { reason: state.reason });
}
function permitted(check: () => void): boolean {
  try { check(); return true; } catch (error) { if (error instanceof HttpError && error.status === 403) return false; throw error; }
}
/** A platform administrator nothing confines: the only one who appoints the first Owner of a project. */
function platformAdministrator(user: Actor): boolean {
  const context = user.context;
  if (!context || user.role !== 'super_admin' || context.project_id || confinedTenant(context)) return false;
  return permitted(() => authorize(context, 'platform.manage'));
}
/** A display identifier only: never a contact, never an external credential. */
export function displayName(store: Store, principal: string): string {
  const directory = store.directory;
  const github = directory.identities(principal).filter(identity => identity.provider === 'github' && identity.status !== 'revoked')
    .sort((left, right) => right.verified_at - left.verified_at)[0]?.display_name;
  const user = directory.principal(principal)?.user_id;
  return github || (user ? directory.user(user)?.username : undefined) || principal;
}
const tenantOf = async (sql: Queryable, project: string): Promise<string | null> =>
  (await sql`SELECT tenant_id FROM repositories WHERE id = ${project}`)[0]?.tenant_id ?? null;

/** Who may appoint or transfer the Owner: the unconfined platform administrator, or the Owner while still valid. */
function mayAssignOwner(user: Actor, owner: { principal_id: string; eligible: boolean } | null): boolean {
  const context = user.context;
  if (!context) return false;
  if (platformAdministrator(user)) return true;
  return !!owner && owner.principal_id === context.principal_id && owner.eligible;
}

/**
 * The configuration as `sql` sees it, with the holders' eligibility as `view` sees it. Every list is the active one;
 * nothing here writes.
 */
async function configuration(store: Store, user: Actor, project: string, sql: Queryable, view: IdentityView, tenant: string | null): Promise<Json> {
  const [set] = await sql`SELECT revision::text AS revision, updated_at FROM project_responsibility_sets WHERE repository_id = ${project}`;
  const components = await sql`SELECT id, name, description, github_labels, path_prefixes, created_at, updated_at FROM project_components
    WHERE repository_id = ${project} AND archived_at IS NULL ORDER BY name_key, id`;
  const held = await sql`SELECT id, principal_id, role, component_id, assigned_by, assigned_at FROM project_responsibilities
    WHERE repository_id = ${project} AND revoked_at IS NULL ORDER BY role, principal_id, id`;
  const responsibilities = held.map(row => {
    const principal = String(row.principal_id), state = eligibility(view, principal, tenant, project, String(row.role));
    return {
      id: String(row.id), role: String(row.role), principal_id: principal, display_name: displayName(store, principal),
      component_id: row.component_id === null ? null : String(row.component_id),
      assigned_by: String(row.assigned_by), assigned_by_name: displayName(store, String(row.assigned_by)), assigned_at: row.assigned_at,
      eligible: state.eligible, ineligible_reason: state.reason,
    };
  });
  const owner = responsibilities.find(row => row.role === 'project_owner') ?? null;
  // Who may be named here: the people who hold tasks.read on the project now. Their display identifiers only.
  const directory = store.directory;
  const members = directory.principals().filter(principal => principal.kind === 'human')
    .filter(principal => eligibility(directory, principal.id, directory.project(project)?.tenant_id ?? tenant, project, 'architect').eligible)
    .map(principal => ({ principal_id: principal.id, display_name: displayName(store, principal.id) }))
    .sort((left, right) => left.display_name.localeCompare(right.display_name, 'zh-CN') || left.principal_id.localeCompare(right.principal_id));
  return {
    revision: set ? String(set.revision) : '0',
    updated_at: set?.updated_at ?? null,
    components: components.map(row => ({
      id: String(row.id), name: String(row.name), description: String(row.description),
      github_labels: row.github_labels as string[], path_prefixes: row.path_prefixes as string[],
      created_at: row.created_at, updated_at: row.updated_at,
    })),
    responsibilities,
    owner,
    members,
    can_configure: user.context ? permitted(() => authorize(user.context!, 'config.write', { project_id: project })) : false,
    can_assign_owner: mayAssignOwner(user, owner),
  };
}

/**
 * `GET /api/repositories/:id/responsibilities` (`tasks.read`): the active components, the responsibilities held now
 * with whether each holder is still routable, the Owner, the revision, and the display identifiers of the people who
 * may be named. It writes nothing.
 */
export async function readResponsibilities(store: Store, user: Actor, project: string): Promise<Json> {
  repository(store, user, project);
  return configuration(store, user, project, store.pg.sql, store.directory, store.directory.project(project)?.tenant_id ?? null);
}

/** Locks the project's configuration row, refuses a revision that is not the one the writer read, and returns the next. */
async function lockRevision(sql: TransactionSql, project: string, expected: string): Promise<string> {
  await sql`INSERT INTO project_responsibility_sets (repository_id) VALUES (${project}) ON CONFLICT (repository_id) DO NOTHING`;
  const [row] = await sql`SELECT revision::text AS revision FROM project_responsibility_sets WHERE repository_id = ${project} FOR UPDATE`;
  if (!row || String(row.revision) !== expected) fail(409, 'responsibility_revision_conflict');
  const [next] = await sql`UPDATE project_responsibility_sets SET revision = revision + 1, updated_at = now()
    WHERE repository_id = ${project} RETURNING revision::text AS revision`;
  return String(next!.revision);
}

/** The answer of a write: what the transaction now holds, with the holders' eligibility as this transaction sees it. */
async function written(store: Store, user: Actor, project: string, sql: TransactionSql, actor: string): Promise<Json> {
  const holders = (await sql`SELECT principal_id FROM project_responsibilities WHERE repository_id = ${project} AND revoked_at IS NULL`)
    .map(row => String(row.principal_id));
  const view = await loadIdentityView(sql, [...new Set([...holders, actor])]);
  return configuration(store, user, project, sql, view, await tenantOf(sql, project));
}

/**
 * `PUT /api/repositories/:id/responsibilities/components` (`config.write`): replaces the whole active set. A component
 * the body leaves out is archived, which also ends the SEs it had; history keeps both.
 */
export async function putComponents(store: Store, user: Actor, project: string, input: Json): Promise<Json> {
  const context = user.context!;
  repository(store, user, project);
  authorize(context, 'config.write', { project_id: project });
  const { revision, components } = parseComponentsInput(input);
  return store.pg.transaction(async sql => {
    authorize(context, 'config.write', { project_id: project });
    const next = await lockRevision(sql, project, revision);
    const active = new Map((await sql`SELECT id, name_key FROM project_components WHERE repository_id = ${project} AND archived_at IS NULL FOR UPDATE`)
      .map(row => [String(row.id), String(row.name_key)]));
    for (const [index, draft] of components.entries()) {
      if (draft.id && !active.has(draft.id)) fail(400, 'responsibility_invalid', `components[${index}].id`, { reason: 'unknown_component_id' });
    }
    const kept = new Set(components.map(draft => draft.id).filter(id => id !== null));
    for (const id of active.keys()) {
      if (kept.has(id)) continue;
      await sql`UPDATE project_components SET archived_at = now(), updated_at = now() WHERE id = ${id} AND repository_id = ${project}`;
      await sql`UPDATE project_responsibilities SET revoked_at = now() WHERE repository_id = ${project} AND component_id = ${id} AND revoked_at IS NULL`;
    }
    // The unique index of active names is checked row by row, so a save that renames two kept components into each
    // other's old names (a swap, or A→B with B→C) would fail on whichever row is written first, and a new component
    // could not take a name a kept one is giving up. Every kept row whose name changes takes a key no name can have
    // first; the final names are written below. A name never holds a control character, so that key is no name.
    for (const draft of components) {
      if (!draft.id || active.get(draft.id) === draft.name_key) continue;
      await sql`UPDATE project_components SET name_key = ${'\u0001' + draft.id} WHERE id = ${draft.id} AND repository_id = ${project}`;
    }
    for (const draft of components) {
      const labels = sql.json(draft.github_labels), prefixes = sql.json(draft.path_prefixes);
      if (draft.id) {
        await sql`UPDATE project_components SET name = ${draft.name}, name_key = ${draft.name_key}, description = ${draft.description},
          github_labels = ${labels}, path_prefixes = ${prefixes}, updated_at = now() WHERE id = ${draft.id} AND repository_id = ${project}`;
      } else {
        await sql`INSERT INTO project_components (id, repository_id, name, name_key, description, github_labels, path_prefixes)
          VALUES (${randomId()}, ${project}, ${draft.name}, ${draft.name_key}, ${draft.description}, ${labels}, ${prefixes})`;
      }
    }
    store.audit(user.id, 'responsibility.components.updated', next, project);
    return written(store, user, project, sql, context.principal_id);
  });
}

/**
 * `PUT /api/repositories/:id/responsibilities/roles` (`config.write`): replaces every architect and every component's
 * SEs. The Owner is not among them. A person who may not be routed to any more is not newly assigned; one who already
 * holds the responsibility keeps it until this write leaves them out.
 */
export async function putRoles(store: Store, user: Actor, project: string, input: Json): Promise<Json> {
  const context = user.context!;
  repository(store, user, project);
  authorize(context, 'config.write', { project_id: project });
  const { revision, architects, component_ses } = parseRolesInput(input);
  return store.pg.transaction(async sql => {
    authorize(context, 'config.write', { project_id: project });
    const next = await lockRevision(sql, project, revision);
    const components = new Set((await sql`SELECT id FROM project_components WHERE repository_id = ${project} AND archived_at IS NULL`)
      .map(row => String(row.id)));
    for (const [index, entry] of component_ses.entries()) {
      if (!components.has(entry.component_id)) fail(400, 'responsibility_invalid', `component_ses[${index}].component_id`, { reason: 'unknown_component_id' });
    }
    // What is held now, by role, component and person: what the body leaves out ends, what it adds is assigned.
    const key = (role: string, component: string | null, principal: string) => `${role}\n${component ?? ''}\n${principal}`;
    const have = new Map((await sql`SELECT id, role, component_id, principal_id FROM project_responsibilities
      WHERE repository_id = ${project} AND revoked_at IS NULL AND role IN ('architect', 'component_se') FOR UPDATE`)
      .map(row => [key(String(row.role), row.component_id === null ? null : String(row.component_id), String(row.principal_id)), String(row.id)]));
    const wanted = new Map<string, { role: string; component_id: string | null; principal_id: string; field: string }>();
    for (const [index, principal] of architects.entries()) wanted.set(key('architect', null, principal), { role: 'architect', component_id: null, principal_id: principal, field: `architects[${index}]` });
    for (const [componentIndex, entry] of component_ses.entries()) {
      for (const [principalIndex, principal] of entry.principal_ids.entries()) {
        wanted.set(key('component_se', entry.component_id, principal), { role: 'component_se', component_id: entry.component_id, principal_id: principal, field: `component_ses[${componentIndex}].principal_ids[${principalIndex}]` });
      }
    }
    const added = [...wanted].filter(([identity]) => !have.has(identity)).map(([, want]) => want);
    const tenant = await tenantOf(sql, project);
    if (added.length) {
      const view = await loadIdentityView(sql, [...new Set(added.map(want => want.principal_id))]);
      for (const want of added) requireEligible(view, want.principal_id, tenant, project, want.role, want.field);
    }
    for (const [identity, id] of have) if (!wanted.has(identity)) await sql`UPDATE project_responsibilities SET revoked_at = now() WHERE id = ${id}`;
    for (const want of added) {
      await sql`INSERT INTO project_responsibilities (id, repository_id, principal_id, role, component_id, assigned_by)
        VALUES (${randomId()}, ${project}, ${want.principal_id}, ${want.role}, ${want.component_id}, ${context.principal_id})`;
    }
    store.audit(user.id, 'responsibility.roles.updated', next, project);
    return written(store, user, project, sql, context.principal_id);
  });
}

/**
 * `PUT /api/repositories/:id/responsibilities/owner`: transfers the Owner in one transaction; there is no way to clear
 * it. The first Owner is appointed by an unconfined platform administrator; after that the Owner may hand it over while
 * they still hold `release.manage` and `tasks.read` here. A project administrator never appoints themselves: nobody
 * without the platform role or the office itself may assign it, and the office cannot be handed to oneself.
 */
export async function putOwner(store: Store, user: Actor, project: string, input: Json): Promise<Json> {
  const context = user.context!;
  repository(store, user, project);
  const { revision, principal_id } = parseOwnerInput(input);
  const currentOwner = async (sql: Queryable, lock: boolean) => (await sql`SELECT id, principal_id FROM project_responsibilities
    WHERE repository_id = ${project} AND role = 'project_owner' AND revoked_at IS NULL ${lock ? sql`FOR UPDATE` : sql``}`)[0] ?? null;
  const refuse = (): never => fail(403, 'capability_forbidden', 'principal_id', { reason: 'owner_assignment_forbidden' });
  if (!platformAdministrator(user)) {
    // Refuse before touching the configuration: only the Owner in office, still valid, hands the role over.
    const owner = await currentOwner(store.pg.sql, false);
    const tenant = store.directory.project(project)?.tenant_id ?? null;
    if (!owner || String(owner.principal_id) !== context.principal_id || !eligibility(store.directory, context.principal_id, tenant, project, 'project_owner').eligible) refuse();
  }
  return store.pg.transaction(async sql => {
    const next = await lockRevision(sql, project, revision);
    const owner = await currentOwner(sql, true);
    const tenant = await tenantOf(sql, project);
    const view = await loadIdentityView(sql, [...new Set([principal_id, context.principal_id, ...(owner ? [String(owner.principal_id)] : [])])]);
    if (!platformAdministrator(user)) {
      if (!owner || String(owner.principal_id) !== context.principal_id || !eligibility(view, context.principal_id, tenant, project, 'project_owner').eligible) refuse();
    }
    if (owner && String(owner.principal_id) === principal_id) fail(400, 'responsibility_invalid', 'principal_id', { reason: 'owner_unchanged' });
    requireEligible(view, principal_id, tenant, project, 'project_owner', 'principal_id');
    if (owner) await sql`UPDATE project_responsibilities SET revoked_at = now() WHERE id = ${String(owner.id)}`;
    await sql`INSERT INTO project_responsibilities (id, repository_id, principal_id, role, assigned_by)
      VALUES (${randomId()}, ${project}, ${principal_id}, 'project_owner', ${context.principal_id})`;
    store.audit(user.id, owner ? 'responsibility.owner.transferred' : 'responsibility.owner.assigned', next, project);
    return written(store, user, project, sql, context.principal_id);
  });
}

export const responsibilityPaths = {
  read: /^\/api\/repositories\/([^/]+)\/responsibilities$/,
  write: /^\/api\/repositories\/([^/]+)\/responsibilities\/(components|roles|owner)$/,
};

/** The three writes, for the dedicated route of `src/server.ts`; `undefined` for any other address. */
export async function responsibilitiesWriteApi(store: Store, user: Actor, method: string, url: URL, input: Json): Promise<Json | undefined> {
  const match = responsibilityPaths.write.exec(url.pathname);
  if (!match) return undefined;
  if (method !== 'PUT') fail(405, 'method_not_allowed');
  const [, project, target] = match;
  if (target === 'components') return putComponents(store, user, project!, input);
  if (target === 'roles') return putRoles(store, user, project!, input);
  return putOwner(store, user, project!, input);
}
