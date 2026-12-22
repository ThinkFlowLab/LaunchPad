import { RefreshQueue } from '../db/refresh.js';
import type { Database, Queryable } from '../db/database.js';
import type { Notifications } from '../db/notify.js';

// The identity directory (design/postgresql W1 §2.4, §4.5): what authorization reads, held in memory so that the checks on
// every request, task step, tool call and group message stay synchronous and send no query. Writers already announce the
// tables they changed (store.changes.changed); the directory notifies `identity` in the same transaction and reloads those
// tables once it commits, before the writer's transaction() resolves, so this process reads its own writes. Other
// processes reload on the notification, and everything again whenever their listening connection is re-established.
//
// A view can also be loaded inside a transaction for a few principals (loadIdentityView): it reads what that transaction
// has written but not committed, which is how a write decides whether it took authority away before it commits.

export interface DirectoryUser { id: string; username: string; role: string; active: boolean }
export interface DirectorySession { token_hash: string; user_id: string; csrf: string; tenant_id: string | null; identity_id: string | null; expires_at: number }
export interface DirectoryPrincipal {
  id: string; kind: string; user_id: string | null; authorization_revision: number; active: boolean;
  project_id: string | null; tenant_id: string | null; maintenance: string | null;
}
/** Times are epoch milliseconds, as the copies hold them: a manual delegation's missing verification time is 0, a grant waiting for verification expires at 0. */
export interface DirectoryGrant {
  id: string; principal_id: string; tenant_id: string | null; project_id: string | null; scope: string; role: string; capabilities: string[];
  source: string; grantor_id: string | null; policy: string; evidence: string; verified_at: number; expires_at: number | null; revoked_at: number | null;
  installation_ref: string | null; installation_revision: number | null;
}
/** An external identity without its credentials, only whether it has any. */
export interface DirectoryIdentity {
  id: string; principal_id: string; provider: string; host: string; connector: string; external_tenant: string; external_actor: string;
  display_name: string; has_credentials: boolean; status: string; verified_at: number; expires_at: number | null; refresh_expires_at: number | null;
  verification_issues: unknown;
}
export interface DirectoryTenant { id: string; github_host: string; github_account_id: string; display_name: string }
/**
 * A registered project, with what the synchronous checks of group assistants and work starters read beside it: whether the
 * repository is private as its account's installation lists it (private when unlisted), whether its policy enables it,
 * and the engine instance removing it (src/projects/removal.ts), if one is.
 */
export interface DirectoryProject {
  id: string; full_name: string; owner_id: string; account_id: string; tenant_id: string | null;
  private: boolean; enabled: boolean; removing_by: string | null;
}
export interface DirectoryInstallation { ref: string; status: string; scope_pending: boolean; revision: number }

/** What authorization reads; the directory's snapshot and a transaction's view both answer it. */
export interface IdentityView {
  user(id: string): DirectoryUser | undefined;
  principal(id: string): DirectoryPrincipal | undefined;
  grants(principal: string): readonly DirectoryGrant[];
  grant(id: string): DirectoryGrant | undefined;
  identities(principal: string): readonly DirectoryIdentity[];
  tenant(id: string): DirectoryTenant | undefined;
  project(id: string): DirectoryProject | undefined;
  installation(ref: string): DirectoryInstallation | undefined;
  /** Whether the installation currently includes the repository. */
  present(ref: string, repository: string): boolean;
}

// The tables a load reads, and the parts of the snapshot each one rebuilds.
type Part = 'users' | 'sessions' | 'principals' | 'grants' | 'identities' | 'tenants' | 'projects' | 'installations' | 'presence';
const parts: Record<string, Part> = {
  users: 'users', sessions: 'sessions', principals: 'principals', scoped_grants: 'grants', external_identities: 'identities', tenants: 'tenants',
  repositories: 'projects', identity_projects: 'projects', policies: 'projects', installed_repositories: 'projects',
  github_installations: 'installations', installation_repositories: 'presence',
};
const allParts = [...new Set(Object.values(parts))];
export const directoryChannel = 'identity';

const ms = (value: unknown): number | null => value === null || value === undefined ? null : value instanceof Date ? value.getTime() : Number(value);
const text = (value: unknown): string | null => value === null || value === undefined ? null : String(value);

interface Rows {
  users?: DirectoryUser[]; sessions?: DirectorySession[]; principals?: DirectoryPrincipal[]; grants?: DirectoryGrant[];
  identities?: DirectoryIdentity[]; tenants?: DirectoryTenant[]; projects?: DirectoryProject[]; installations?: DirectoryInstallation[];
  presence?: { installation_ref: string; repository_id: string }[];
}

/** Reads the parts in full, or for the given principals only (and the grantors their project delegations lead to). */
async function read(sql: Queryable, wanted: readonly Part[], principals?: readonly string[]): Promise<Rows> {
  const rows: Rows = {}, has = (part: Part) => wanted.includes(part);
  let principalIds: string[] | undefined, userIds: string[] | undefined, refs: string[] | undefined;
  const tasks: Promise<void>[] = [];
  if (principals) {
    // The closure over project delegations: a delegation counts only while its grantor holds what it delegated.
    const seen = new Set<string>(), all: DirectoryPrincipal[] = [], grants: DirectoryGrant[] = [];
    for (let frontier = [...new Set(principals)]; frontier.length;) {
      for (const id of frontier) seen.add(id);
      const [foundPrincipals, foundGrants] = await Promise.all([
        sql`SELECT * FROM principals WHERE id = ANY(${frontier}::text[]) ORDER BY id COLLATE "C"`,
        sql`SELECT * FROM scoped_grants WHERE principal_id = ANY(${frontier}::text[]) ORDER BY id COLLATE "C"`,
      ]);
      all.push(...foundPrincipals.map(principalRow));
      const mapped = foundGrants.map(grantRow);
      grants.push(...mapped);
      frontier = [...new Set(mapped.map(g => g.grantor_id).filter((id): id is string => !!id && !seen.has(id)))];
    }
    rows.principals = all; rows.grants = grants;
    principalIds = [...seen];
    userIds = all.map(p => p.user_id).filter((id): id is string => !!id);
    refs = [...new Set(grants.map(g => g.installation_ref).filter((ref): ref is string => !!ref))];
  } else {
    if (has('principals')) tasks.push(sql`SELECT * FROM principals ORDER BY id COLLATE "C"`.then(res => { rows.principals = res.map(principalRow); }));
    if (has('grants')) tasks.push(sql`SELECT * FROM scoped_grants ORDER BY id COLLATE "C"`.then(res => { rows.grants = res.map(grantRow); }));
  }
  if (has('users')) tasks.push((userIds ? sql`SELECT id, username, role, active FROM users WHERE id = ANY(${userIds}::text[]) ORDER BY id COLLATE "C"`
    : sql`SELECT id, username, role, active FROM users ORDER BY id COLLATE "C"`).then(res => {
    rows.users = res.map(row => ({ id: String(row.id), username: String(row.username), role: String(row.role), active: !!row.active }));
  }));
  if (has('sessions') && !principals) tasks.push(sql`SELECT token_hash, user_id, csrf, tenant_id, identity_id, expires_at FROM sessions WHERE expires_at > now()`.then(res => {
    rows.sessions = res.map(row => ({ token_hash: String(row.token_hash), user_id: String(row.user_id), csrf: String(row.csrf), tenant_id: text(row.tenant_id),
      identity_id: text(row.identity_id), expires_at: ms(row.expires_at)! }));
  }));
  if (has('identities')) tasks.push((principalIds
    ? sql`SELECT *, credentials IS NOT NULL AS has_credentials FROM external_identities WHERE principal_id = ANY(${principalIds}::text[]) ORDER BY id COLLATE "C"`
    : sql`SELECT *, credentials IS NOT NULL AS has_credentials FROM external_identities ORDER BY id COLLATE "C"`).then(res => {
    rows.identities = res.map(identityRow);
  }));
  if (has('tenants')) tasks.push(sql`SELECT id, github_host, github_account_id, display_name FROM tenants ORDER BY id COLLATE "C"`.then(res => {
    rows.tenants = res.map(row => ({ id: String(row.id), github_host: String(row.github_host), github_account_id: String(row.github_account_id), display_name: String(row.display_name) }));
  }));
  if (has('projects') && !principals) tasks.push(sql`SELECT r.id, r.full_name, r.owner_id, r.account_id, r.tenant_id, r.removing_by,
      coalesce(i.private, true) AS private, coalesce(p.enabled, 0) <> 0 AS enabled
    FROM repositories r LEFT JOIN installed_repositories i ON i.account_id = r.account_id AND i.repository_id = r.id
      LEFT JOIN policies p ON p.repository_id = r.id`.then(res => {
    rows.projects = res.map(row => ({ id: String(row.id), full_name: String(row.full_name), owner_id: String(row.owner_id), account_id: String(row.account_id), tenant_id: text(row.tenant_id),
      private: !!row.private, enabled: !!row.enabled, removing_by: text(row.removing_by) }));
  }));
  if (has('installations')) tasks.push((refs ? sql`SELECT ref, status, scope_pending, revision FROM github_installations WHERE ref = ANY(${refs}::text[])`
    : sql`SELECT ref, status, scope_pending, revision FROM github_installations`).then(res => {
    rows.installations = res.map(row => ({ ref: String(row.ref), status: String(row.status), scope_pending: !!row.scope_pending, revision: Number(row.revision) }));
  }));
  if (has('presence')) tasks.push((refs
    ? sql`SELECT installation_ref, repository_id FROM installation_repositories WHERE present AND installation_ref = ANY(${refs}::text[])`
    : sql`SELECT installation_ref, repository_id FROM installation_repositories WHERE present`).then(res => {
    rows.presence = res.map(row => ({ installation_ref: String(row.installation_ref), repository_id: String(row.repository_id) }));
  }));
  if (tasks.length) await Promise.all(tasks);
  return rows;
}
function principalRow(row: Record<string, unknown>): DirectoryPrincipal {
  return { id: String(row.id), kind: String(row.kind), user_id: text(row.user_id), authorization_revision: Number(row.authorization_revision),
    active: !!row.active, project_id: text(row.project_id), tenant_id: text(row.tenant_id), maintenance: text(row.maintenance) };
}
function grantRow(row: Record<string, unknown>): DirectoryGrant {
  return { id: String(row.id), principal_id: String(row.principal_id), tenant_id: text(row.tenant_id), project_id: text(row.project_id),
    scope: String(row.scope), role: String(row.role), capabilities: Array.isArray(row.capabilities) ? row.capabilities.map(String) : [],
    source: String(row.source), grantor_id: text(row.grantor_id), policy: String(row.policy), evidence: String(row.evidence),
    verified_at: ms(row.verified_at) ?? 0, expires_at: ms(row.expires_at), revoked_at: ms(row.revoked_at),
    installation_ref: text(row.installation_ref), installation_revision: row.installation_revision === null ? null : Number(row.installation_revision) };
}
function identityRow(row: Record<string, unknown>): DirectoryIdentity {
  return { id: String(row.id), principal_id: String(row.principal_id), provider: String(row.provider), host: String(row.host),
    connector: String(row.connector), external_tenant: String(row.external_tenant), external_actor: String(row.external_actor),
    display_name: String(row.display_name), has_credentials: !!row.has_credentials, status: String(row.status), verified_at: ms(row.verified_at) ?? 0,
    expires_at: ms(row.expires_at), refresh_expires_at: ms(row.refresh_expires_at), verification_issues: row.verification_issues ?? null };
}

// Code-unit order, as SQLite's ORDER BY gave it.
const byCode = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const subjectKey = (s: { provider: string; host: string; connector: string; external_tenant: string; external_actor: string }) =>
  [s.provider, s.host, s.connector, s.external_tenant, s.external_actor].join('\n');
const group = <T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> => {
  const map = new Map<string, T[]>();
  for (const row of rows) { const k = key(row); const list = map.get(k); if (list) list.push(row); else map.set(k, [row]); }
  return map;
};

/** One consistent set of indexes over the rows of each part. */
class Snapshot implements IdentityView {
  users = new Map<string, DirectoryUser>(); sessions = new Map<string, DirectorySession>();
  principals = new Map<string, DirectoryPrincipal>(); principalsByUser = new Map<string, DirectoryPrincipal>();
  grantsById = new Map<string, DirectoryGrant>(); grantsByPrincipal = new Map<string, DirectoryGrant[]>(); grantsByInstallation = new Map<string, DirectoryGrant[]>();
  identitiesById = new Map<string, DirectoryIdentity>(); identitiesByPrincipal = new Map<string, DirectoryIdentity[]>();
  identitiesBySubject = new Map<string, DirectoryIdentity>();
  tenants = new Map<string, DirectoryTenant>(); projects = new Map<string, DirectoryProject>(); projectList: DirectoryProject[] = [];
  installations = new Map<string, DirectoryInstallation>(); presence = new Set<string>();

  apply(rows: Rows): void {
    if (rows.users) this.users = new Map(rows.users.map(row => [row.id, row]));
    if (rows.sessions) this.sessions = new Map(rows.sessions.map(row => [row.token_hash, row]));
    if (rows.principals) {
      this.principals = new Map(rows.principals.map(row => [row.id, row]));
      this.principalsByUser = new Map(rows.principals.filter(row => row.user_id).map(row => [row.user_id!, row]));
    }
    if (rows.grants) {
      this.grantsById = new Map(rows.grants.map(row => [row.id, row]));
      this.grantsByPrincipal = group(rows.grants, row => row.principal_id);
      this.grantsByInstallation = group(rows.grants.filter(row => row.installation_ref), row => row.installation_ref!);
    }
    if (rows.identities) {
      this.identitiesById = new Map(rows.identities.map(row => [row.id, row]));
      this.identitiesByPrincipal = group(rows.identities, row => row.principal_id);
      // Partial unique index `external_identities_active_subject` guarantees at most one non-revoked row per subject;
      // historical revoked rows must never shadow or hijack a live binding.
      const bySubject = new Map<string, DirectoryIdentity>();
      for (const row of rows.identities) {
        if (row.status !== 'revoked') bySubject.set(subjectKey(row), row);
      }
      this.identitiesBySubject = bySubject;
    }
    if (rows.tenants) this.tenants = new Map(rows.tenants.map(row => [row.id, row]));
    if (rows.projects) {
      this.projects = new Map(rows.projects.map(row => [row.id, row]));
      this.projectList = [...rows.projects].sort((a, b) => byCode(a.full_name, b.full_name) || byCode(a.id, b.id));
    }
    if (rows.installations) this.installations = new Map(rows.installations.map(row => [row.ref, row]));
    if (rows.presence) this.presence = new Set(rows.presence.map(row => row.installation_ref + '\n' + row.repository_id));
  }
  user(id: string) { return this.users.get(id); }
  principal(id: string) { return this.principals.get(id); }
  grants(principal: string) { return this.grantsByPrincipal.get(principal) ?? []; }
  grant(id: string) { return this.grantsById.get(id); }
  identities(principal: string) { return this.identitiesByPrincipal.get(principal) ?? []; }
  tenant(id: string) { return this.tenants.get(id); }
  project(id: string) { return this.projects.get(id); }
  installation(ref: string) { return this.installations.get(ref); }
  present(ref: string, repository: string) { return this.presence.has(ref + '\n' + repository); }
}

/** A view of the given principals as the caller's transaction sees them, for deciding inside it whether they lost authority. */
export async function loadIdentityView(sql: Queryable, principals: readonly string[]): Promise<IdentityView> {
  const view = new Snapshot();
  view.apply(await read(sql, ['users', 'principals', 'grants', 'identities', 'tenants', 'installations', 'presence'], principals));
  return view;
}

/** Rows a preview adds for the duration of a synchronous rehearsal (see IdentityDirectory.rehearsing). */
export interface Rehearsal { principals: DirectoryPrincipal[]; grants: DirectoryGrant[] }

export class IdentityDirectory implements IdentityView {
  private current = new Snapshot();
  private rehearsal: { view: Snapshot } | undefined;
  private pending = new Set<Part>();
  private readonly refreshes = new RefreshQueue('identity', recovering => this.drain(recovering));
  private readonly announce = (names: string[][]) => this.notifications.notify(directoryChannel, [...new Set(names.flat())].join(','));
  private loaded = false;
  private unlisten: (() => Promise<void>) | undefined;
  private loads = 0;

  constructor(private readonly db: Database, private readonly notifications: Notifications) {}

  /** Loads every part and starts following other processes' writes; resolves once loaded. */
  async start(): Promise<void> {
    this.refreshes.start();
    if (!this.unlisten) {
      let initialized = false;
      this.unlisten = await this.notifications.listen(directoryChannel,
        payload => void this.refresh(payload.split(',').filter(Boolean)).catch(logRefreshFailure),
        () => {
          if (!initialized) return;
          void this.refresh().catch(logRefreshFailure);
        });
      initialized = true;
    }
    await this.refresh();
  }
  async stop(): Promise<void> {
    this.refreshes.stop();
    const unlisten = this.unlisten; this.unlisten = undefined;
    await unlisten?.();
  }

  /**
   * Called by writers with the tables they changed: other processes hear of it when the caller's transaction commits,
   * and this one reloads them before that transaction resolves.
   */
  async changed(tables: readonly string[]): Promise<void> {
    const names = [...new Set(tables.filter(table => parts[table]))];
    if (!names.length) return;
    if (this.db.inTransaction) {
      this.db.beforeCommit(this.announce, names);
      await this.db.afterCommitGather(this, () => new Set<string>(), batch => {
        for (const name of names) batch.add(name);
      }, batch => this.refresh([...batch]));
    } else {
      await Promise.all([this.refresh(names), this.announce([names])]);
    }
  }

  /**
   * Reloads the parts of the given tables, or all of them. One reload runs at a time; tables asked for meanwhile are
   * read by the next one, so a reload asked for after a commit always ends with that commit included.
   */
  refresh(tables?: readonly string[]): Promise<void> {
    for (const part of tables ? tables.map(table => parts[table]).filter((part): part is Part => !!part) : allParts) this.pending.add(part);
    return this.refreshes.refresh();
  }
  private async drain(recovering: boolean): Promise<void> {
    // A failed read may have consumed one or more invalidations. Recover the entire authorization snapshot.
    if (recovering) for (const part of allParts) this.pending.add(part);
    if (this.pending.size) {
      const wanted = [...this.pending]; this.pending.clear();
      // The parts of one reload come from one snapshot of the database.
      const rows = await this.db.independentSql.begin('isolation level repeatable read read only', sql => read(sql, wanted));
      this.current.apply(rows);
      this.loaded = true;
      this.loads++;
    }
  }
  /** Changes with every reload of any part: what was read from the directory's tables under one value may be kept. */
  get revision(): number { this.refreshes.check(); return this.loads; }

  /**
   * Runs `fn` (synchronous: a preview inside an SQLite transaction that is rolled back) with the rows `rehearse` adds
   * visible to authorization, as if they had been written; they are gone once `fn` returns.
   */
  rehearsing<T>(fn: () => T): T {
    const previous = this.rehearsal;
    const view = Object.assign(Object.create(Snapshot.prototype) as Snapshot, this.view);
    // Copies of the maps the rehearsal may extend, so the shared snapshot never sees its rows.
    view.principals = new Map(view.principals); view.grantsById = new Map(view.grantsById); view.grantsByPrincipal = new Map(view.grantsByPrincipal);
    this.rehearsal = { view };
    try { return fn(); } finally { this.rehearsal = previous; }
  }
  /** Adds a rehearsal's rows; only inside `rehearsing`. */
  rehearse(rows: Rehearsal): void {
    const view = this.rehearsal?.view;
    if (!view) throw new Error('identity rows can only be rehearsed inside IdentityDirectory.rehearsing()');
    for (const principal of rows.principals) view.principals.set(principal.id, principal);
    for (const grant of rows.grants) {
      view.grantsById.set(grant.id, grant);
      view.grantsByPrincipal.set(grant.principal_id, [...view.grantsByPrincipal.get(grant.principal_id) ?? [], grant]);
    }
  }

  /** The snapshot authorization reads now. */
  get view(): Snapshot {
    this.refreshes.check();
    if (!this.loaded) throw new Error('the identity directory was read before it was loaded');
    return this.rehearsal?.view ?? this.current;
  }
  user(id: string) { return this.view.user(id); }
  principal(id: string) { return this.view.principal(id); }
  principalOfUser(user: string) { return this.view.principalsByUser.get(user); }
  /** The user behind a person's principal. */
  userOfPrincipal(principal: string): DirectoryUser | undefined {
    const user = this.view.principal(principal)?.user_id;
    return user ? this.view.user(user) : undefined;
  }
  /** Whether the principal is a person whose principal and account are both active. */
  activePerson(principal: string): boolean {
    const p = this.view.principal(principal);
    return !!p && p.kind === 'human' && p.active && !!p.user_id && !!this.view.user(p.user_id)?.active;
  }
  grants(principal: string) { return this.view.grants(principal); }
  grant(id: string) { return this.view.grant(id); }
  grantsOfInstallation(ref: string): readonly DirectoryGrant[] { return this.view.grantsByInstallation.get(ref) ?? []; }
  identities(principal: string) { return this.view.identities(principal); }
  identity(id: string) { return this.view.identitiesById.get(id); }
  session(tokenHash: string) { return this.view.sessions.get(tokenHash); }
  tenant(id: string) { return this.view.tenant(id); }
  project(id: string) { return this.view.project(id); }
  /** Projects ordered by full name. */
  projects(): readonly DirectoryProject[] { return this.view.projectList; }
  /** Tenants ordered by display name. */
  tenants(): readonly DirectoryTenant[] {
    return [...this.view.tenants.values()].sort((a, b) => byCode(a.display_name, b.display_name) || byCode(a.id, b.id));
  }
  users(): DirectoryUser[] { return [...this.view.users.values()]; }
  principals(): DirectoryPrincipal[] { return [...this.view.principals.values()]; }
  allIdentities(): DirectoryIdentity[] { return [...this.view.identitiesById.values()]; }
  allGrants(): DirectoryGrant[] { return [...this.view.grantsById.values()]; }
  /** The current non-revoked external identity of a subject (provider, host, connector, external tenant and actor), or undefined when unlinked. */
  identityOf(subject: { provider: string; host: string; connector: string; external_tenant: string; external_actor: string }): DirectoryIdentity | undefined {
    return this.view.identitiesBySubject.get(subjectKey(subject));
  }
  installation(ref: string) { return this.view.installation(ref); }
  present(ref: string, repository: string) { return this.view.present(ref, repository); }
}

function logRefreshFailure(error: unknown): void {
  console.error('[identity] directory refresh failed:', error instanceof Error ? error.message : error);
}
