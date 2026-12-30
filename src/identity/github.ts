import { createHash, randomBytes } from 'node:crypto';
import type { Store, Row } from '../storage/database.js';
import { digest, fail, randomId, HttpError, type Json } from '../core/security.js';
import { installationRef, numericId, type InstallationIdentity, type InstallationRef, type VerifiedInstallationAccess } from '../installations/archive.js';
import type { Queryable, TransactionSql } from '../db/database.js';
import { authorityHeld, changeAuthority, listEffectiveScopes, raiseIfLost, resolveActor, revision } from './authorization.js';
import { currentRevision } from './records.js';
import { lockExternalSubject } from './bindings.js';
import { createSession, createUser, usersChanged } from './users.js';
import {
  markInstallationMemberCacheDirty,
  markRepositoryMemberCacheDirty,
  memberCacheTables,
  memberCapabilities,
  projectCapabilities,
  readerCapabilities,
  tenantId,
} from './storage.js';
import {
  boundGitHubUsers,
  collaboratorKey,
  failureCode as errorCode,
  GitHubPermissions,
  isTransientGitHubError,
  loadMemberCaches,
  ownerKey,
  repositoryNeedsBoundUserRole,
  type BoundGitHubUser,
  type MemberCaches,
} from './github-permissions.js';
import { oauthBucket } from '../github/rate-limits.js';
import { GithubPacerBlockedError, GithubPacerDeferredError } from '../github/pacer.js';
import { GithubGatewayNetworkError, storeGithubGateway } from '../github/gateway.js';

// What made the latest permission check uncertain, kept on the identity for diagnosis; null once everything was settled.
const issues = (sql: Queryable, list: { installation: string | null; code: string }[]) => list.length ? sql.json(list) : null;
// Times of the identity tables are timestamptz; the reconcile compares epoch milliseconds, as the copies hold them.
const ms = (value: unknown): number | null => value instanceof Date ? value.getTime() : value === null || value === undefined ? null : Number(value);
const at = (value: number | null): Date | null => value === null ? null : new Date(value);

// A write or Feishu turn whose proof is pending does not repeat a check that failed this recently.
const retryPause = 60_000;

function isSuperAdmin(store: Store, principal: string): boolean {
  return store.directory.userOfPrincipal(principal)?.role === 'super_admin';
}

/**
 * Principals holding independent explicit delegation (manual assignments or super-admin console delegations)
 * receive no GitHub-derived grants (#708). A project administrator's delegation (#847) adds to what GitHub gives
 * its holder, so they keep deriving from GitHub.
 *
 * Platform super administrators with a bound GitHub identity still derive their real organization/repository grants
 * from the local member cache: their platform role covers the console and platform-wide Feishu apps, while
 * organization-owned Feishu apps (#424) strip `platform` grants via `confineActor` and rely on tenant-scoped grants.
 */
export function derivedGrantsExempt(store: Store, principal: string): boolean {
  const now = Date.now();
  return !isSuperAdmin(store, principal) && store.directory.grants(principal).some(g => g.source === 'explicit_delegation' &&
    g.policy !== 'project_delegation' && g.revoked_at === null && (g.expires_at === null || g.expires_at > now));
}

/**
 * Platform super administrators and principals holding independent explicit delegation are never forced through
 * blocking GitHub OAuth checks on unconfined console writes or platform-wide logins (#708): their platform access
 * does not depend on GitHub. A project administrator's delegation (#847) is not that kind, so its holder keeps being
 * checked.
 */
export function verificationExempt(store: Store, principal: string): boolean {
  return isSuperAdmin(store, principal) || derivedGrantsExempt(store, principal);
}

// Installations whose member caches are synchronized: active, settled github.com installations.
const syncable = (snapshot: Row) => snapshot.status === 'active' && !snapshot.scope_pending && snapshot.completeness === 'complete';
// Whether an installation's cache was synchronized for its current target, selection and revision.
const cacheCurrent = (cache: Row | undefined, snapshot: Row) => !!cache && cache.synced_at !== null && cache.target_id === snapshot.target_id &&
  cache.repository_selection === snapshot.repository_selection && String(cache.installation_revision) === String(snapshot.revision);

/** Whether every active installation and present repository in `caches` has completed its initial member-cache sync (#1158). */
function warmIn(caches: MemberCaches, users: readonly BoundGitHubUser[]): boolean {
  for (const snapshot of caches.installations.filter(syncable)) {
    const ref = String(snapshot.ref), cache = caches.caches.get(ref);
    if (!cacheCurrent(cache, snapshot)) return false;
    if (cache!.last_error && !isTransientGitHubError(String(cache!.last_error))) return false;
    const repoCaches = caches.repoCaches.get(ref);
    for (const repo of caches.repositories.get(ref) ?? []) {
      const repoId = String(repo.repository_id), rc = repoCaches?.get(repoId);
      if (!rc || rc.synced_at === null || rc.full_name !== repo.full_name ||
        (rc.last_error !== null && !isTransientGitHubError(String(rc.last_error))) ||
        (repo.started && rc.tier !== 'full') ||
        repositoryNeedsBoundUserRole(caches, ref, repoId, rc, users)) return false;
    }
  }
  return true;
}

/** The installations in `caches` whose member caches are cold, dirty, errored past their retry wait, or lack a bound user (#1158). */
function needingSyncIn(caches: MemberCaches, users: readonly BoundGitHubUser[], now: number, options: { checkAll?: boolean; bypassBackoff?: boolean }): Row[] {
  return caches.installations.filter(syncable).filter(snapshot => {
    const ref = String(snapshot.ref);
    if (options.checkAll) return true;
    const cache = caches.caches.get(ref);
    if (!cacheCurrent(cache, snapshot)) return Boolean(options.bypassBackoff || !cache || cache.next_retry_at <= now || Number(cache.dirty) > 0);
    if (Number(cache!.dirty) > 0) return true;
    if (cache!.last_error && (options.bypassBackoff || cache!.next_retry_at <= now)) return true;
    const repoCaches = caches.repoCaches.get(ref);
    return (caches.repositories.get(ref) ?? []).some(repo => {
      const repoId = String(repo.repository_id), rc = repoCaches?.get(repoId);
      if (!rc || rc.synced_at === null || Number(rc.dirty) > 0 || rc.full_name !== repo.full_name ||
        (repo.started && rc.tier !== 'full') ||
        repositoryNeedsBoundUserRole(caches, ref, repoId, rc, users)) return true;
      return Boolean(rc.last_error !== null && (options.bypassBackoff || rc.next_retry_at <= now));
    });
  });
}

/** The bound GitHub users (of one principal, or everyone's) and the member caches read for them. */
async function memberCacheState(store: Store, principal?: string, refs?: readonly string[]): Promise<{ users: BoundGitHubUser[]; caches: MemberCaches }> {
  const users = boundGitHubUsers(store, principal);
  return { users, caches: await loadMemberCaches(store, users.map(user => user.id), refs) };
}

/** Whether every active installation and present repository has completed its initial local member-cache sync (#1158). */
export async function memberCacheWarm(store: Store, principal?: string): Promise<boolean> {
  const { users, caches } = await memberCacheState(store, principal);
  return warmIn(caches, users);
}

async function installationsNeedingMemberSync(store: Store, now = Date.now(), options: { refs?: ReadonlySet<string>; checkAll?: boolean; bypassBackoff?: boolean; principal?: string } = {}): Promise<Row[]> {
  const { users, caches } = await memberCacheState(store, options.principal, options.refs ? [...options.refs] : undefined);
  return needingSyncIn(caches, users, now, options);
}

// Check failures that only a new GitHub sign-in mends: GitHub refused the stored authorization, or it now names someone else.
const reauthorization = ['github_reauthorization_required', 'github_oauth_failed', 'github_identity_mismatch'];

/**
 * Where a principal's GitHub proof stands, for replies outside the console (#846, #1158), or null without a GitHub identity.
 * `reauthorize`: only a new GitHub sign-in proves it again (the authorization was revoked, dropped when the login
 * configuration changed, or refused by GitHub). `pending`: the identity or its derived grants wait on verification or an
 * initial member-cache sync. `checked`: local member caches are settled, so missing grants mean GitHub gives no authority there.
 */
export async function githubProof(store: Store, principal: string): Promise<{ state: 'reauthorize' | 'pending' | 'checked'; login: string } | null> {
  const identity = store.directory.identities(principal).filter(i => i.provider === 'github' && i.status !== 'revoked')
    .sort((a, b) => b.verified_at - a.verified_at)[0];
  if (!identity) return null;
  const codes = (Array.isArray(identity.verification_issues) ? identity.verification_issues as { code: string }[] : []).map(issue => issue.code);
  if (!identity.has_credentials || identity.status === 'pending_verification' && codes.some(code => reauthorization.includes(code))) {
    return { state: 'reauthorize', login: String(identity.display_name) };
  }
  const hasPendingGrant = listEffectiveScopes(store, principal).some(g => g.source === 'github_derived' && g.state === 'pending_verification');
  const state = identity.status === 'pending_verification' || hasPendingGrant || !await memberCacheWarm(store, principal) ? 'pending' : 'checked';
  return { state, login: String(identity.display_name) };
}

interface SyncWaiter {
  mode: 'dirty' | 'all';
  bypassBackoff: boolean;
}

export interface GitHubOAuthConfig { clientId: string; clientSecret: string; redirectUri: string; apiUrl?: string; webUrl?: string; applicationType?: 'oauth_app' | 'github_app' }
export class GitHubIdentity implements InstallationIdentity {
  private refreshing = new Map<string, Promise<void>>();
  // When each principal's latest check ended, for the pause after a failed one.
  private finished = new Map<string, number>();
  // How far the cold-start or manual check in flight has come, for the console's progress line.
  private progress = new Map<string, { checked: number; total: number }>();
  private tokens = new Map<string, Promise<string>>();
  // Single-flight per installation_ref so concurrent logins, webhooks and periodic refreshes share one GitHub pass (#1158).
  private syncingInstallations = new Map<string, Promise<void>>();
  private queuedInstallationSync = new Map<string, SyncWaiter>();
  private scheduledSyncs = new Set<Promise<void>>();
  private closed = false;
  /** Until when GitHub asked this deployment to stop sending, as reported by the latest rate-limited response; the background refresh waits for it. */
  rateLimitedUntil = 0;
  private limited = (until: number) => { this.rateLimitedUntil = Math.max(this.rateLimitedUntil, until); };

  constructor(readonly store: Store, readonly config: GitHubOAuthConfig, private readonly assertConfiguration: (sql?: Queryable) => Promise<void> = async () => {}) {
    const redirect = new URL(config.redirectUri);
    if (redirect.pathname !== '/auth/github/callback' || redirect.search || redirect.hash ||
      redirect.protocol !== 'https:' && !(redirect.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(redirect.hostname))) throw new Error('invalid_oauth_redirect');
  }

  async begin(browser: string, mode: 'login' | 'bind', sessionRef = '', setupState: string | null = null): Promise<{ url: string }> {
    await this.assertConfiguration();
    if (!browser) return fail(400, 'oauth_browser_required');
    const principal = mode === 'bind' ? resolveActor(this.store, sessionRef).principal_id : null;
    const state = randomId(), verifier = randomBytes(32).toString('base64url');
    await this.store.pg.transaction(async sql => {
      await sql`DELETE FROM github_oauth_states WHERE expires_at < now()`;
      await sql`INSERT INTO github_oauth_states (state_hash, browser_hash, session_hash, principal_id, verifier, mode, expires_at, setup_state)
        VALUES (${digest(state)}, ${digest(browser)}, ${mode === 'bind' ? digest(sessionRef) : null}, ${principal},
          ${this.store.secrets.seal({ verifier }, `oauth:${digest(state)}`)}, ${mode}, now() + interval '10 minutes', ${setupState})`;
    });
    const url = new URL('/login/oauth/authorize', this.config.webUrl || 'https://github.com');
    url.search = new URLSearchParams({ client_id: this.config.clientId, redirect_uri: this.config.redirectUri, state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', scope: '' }).toString();
    return { url: url.toString() };
  }

  sessionReference(sessionRef: string): string {
    resolveActor(this.store, sessionRef);
    return this.store.secrets.seal({ session_ref: sessionRef }, 'installation-identity-session');
  }

  private async exchange(values: Record<string, string>): Promise<Json> {
    let response: Response;
    try { response = await fetch(new URL('/login/oauth/access_token', this.config.webUrl || 'https://github.com'), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: this.config.clientId, client_secret: this.config.clientSecret, ...values }) }); }
    catch { return fail(502, 'github_oauth_unavailable'); }
    let token: Json; try { token = await response.json() as Json; } catch { return fail(502, 'github_oauth_failed'); }
    if (!response.ok || typeof token.access_token !== 'string' || !token.access_token || token.error) return fail(401, 'github_oauth_failed');
    // An OAuth App previously authorized with broader scopes may retain them. Never accept that token for identity-only login.
    if (this.config.applicationType !== 'github_app' && (typeof token.scope !== 'string' || token.scope.trim())) return fail(403, 'github_oauth_excessive_scope');
    return token;
  }

  private async api(token: string, path: string): Promise<Json> {
    const bucket = oauthBucket(this.config.clientId);
    let response: Response;
    let rateLimited: { until: number; reported: boolean } | null = null;
    try {
      const result = await storeGithubGateway(this.store).request({
        apiUrl: this.config.apiUrl || 'https://api.github.com',
        method: 'GET',
        path,
        token,
        bucket,
        timeoutMs: 15_000,
      });
      response = result.response;
      rateLimited = result.rateLimited;
    } catch (error) {
      if (error instanceof GithubPacerBlockedError) {
        this.limited(error.until);
        return fail(429, 'github_rate_limited');
      }
      if (error instanceof GithubPacerDeferredError) {
        this.limited(Date.now() + error.waitMs);
        return fail(429, 'github_rate_limited');
      }
      if (error instanceof GithubGatewayNetworkError) {
        return fail(502, 'github_verification_unavailable');
      }
      return fail(502, 'github_verification_unavailable');
    }
    if (rateLimited) { this.limited(rateLimited.until); return fail(429, 'github_rate_limited'); }
    if (!response.ok) return fail(response.status === 401 ? 401 : 403, response.status === 401 ? 'github_reauthorization_required' : 'github_permission_pending');
    try { return await response.json() as Json; } catch { return fail(502, 'github_verification_unavailable'); }
  }

  private async saveToken(sql: Queryable, id: string, token: Json, now = Date.now()): Promise<void> {
    // Only a positive lifetime is an expiry; GitHub sends 0 or nothing for a token that does not expire.
    const positiveSeconds = (value: unknown): Date | null => {
      if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? new Date(now + n * 1000) : null;
    };
    await sql`UPDATE external_identities SET credentials = ${this.store.secrets.seal(token, `identity:${id}`)},
      expires_at = ${positiveSeconds(token.expires_in)}, refresh_expires_at = ${positiveSeconds(token.refresh_token_expires_in)},
      status = 'active', verified_at = ${new Date(now)} WHERE id = ${id}`;
  }

  /** Recheck under the configuration lock: rotation can race the asynchronous work after primary sign-in. */
  async issueSession(principal: string, identity: string) {
    return this.store.pg.transaction(async sql => {
      await this.assertConfiguration(sql);
      const [active] = await sql`SELECT 1 FROM external_identities i JOIN users u ON u.id=i.principal_id
        WHERE i.id=${identity} AND i.principal_id=${principal} AND i.provider='github' AND i.status<>'revoked'
        AND i.credentials IS NOT NULL AND u.active FOR SHARE OF i,u`;
      if (!active) return fail(409, 'github_login_configuration_changed');
      return createSession(this.store, principal, identity);
    });
  }

  /**
   * Signing in exchanges the OAuth code, verifies `/user`, and immediately derives `scoped_grants` from the local member
   * cache when warm (#1158) — no per-installation serial crawl. When an installation or started repository has not yet
   * finished its initial cache sync (cold start), a single-flight background sync runs and updates grants once settled.
   */
  async callback(browser: string, state: string, code: string, sessionRef = ''): Promise<{ principal_id: string; identity_id: string; setup_state: string | null; verification: Promise<void> }> {
    // The state is consumed once: the row lock makes a second callback with it wait, then see it consumed.
    const row = await this.store.pg.transaction(async sql => {
      const [row] = await sql`SELECT * FROM github_oauth_states WHERE state_hash = ${digest(state)} FOR UPDATE`;
      if (!row || row.browser_hash !== digest(browser) || row.expires_at.getTime() <= Date.now() || row.consumed_at) return fail(400, 'invalid_oauth_state');
      if (row.mode === 'bind' && (row.session_hash !== digest(sessionRef) || resolveActor(this.store, sessionRef).principal_id !== row.principal_id)) return fail(403, 'oauth_session_mismatch');
      await sql`UPDATE github_oauth_states SET consumed_at = now() WHERE state_hash = ${digest(state)}`;
      return row;
    });
    if (!code || code.length > 2048) return fail(400, 'github_oauth_denied');
    const token = await this.exchange({ code, redirect_uri: this.config.redirectUri, code_verifier: String(this.store.secrets.open(row.verifier, `oauth:${digest(state)}`).verifier) });
    const user = await this.api(String(token.access_token), '/user'), userId = numericId(user.id);
    if (!userId || typeof user.login !== 'string') return fail(502, 'github_invalid_user');
    const login = user.login, now = Date.now();
    const signedIn = await this.store.pg.transaction(async sql => {
      await this.assertConfiguration(sql);
      if (row.mode === 'bind' && resolveActor(this.store, sessionRef).principal_id !== row.principal_id) return fail(403, 'oauth_session_mismatch');
      await lockExternalSubject(sql, { provider: 'github', host: 'github.com', connector: '', external_tenant: '', external_actor: userId });
      const [previous] = await sql`SELECT * FROM external_identities
        WHERE provider = 'github' AND host = 'github.com' AND connector = '' AND external_tenant = '' AND external_actor = ${userId}
          AND status <> 'revoked' FOR UPDATE`;
      if (previous && row.mode === 'bind' && previous.principal_id !== row.principal_id) return fail(409, 'external_identity_conflict');
      const principal = String(previous?.principal_id || row.principal_id || randomId()), id = String(previous?.id || randomId());
      if ((await sql`SELECT 1 FROM external_identities WHERE principal_id = ${principal} AND provider = 'github' AND status <> 'revoked' AND id <> ${id}`).length)
        return fail(409, 'github_identity_already_bound');
      // An opaque local name prevents collisions. GitHub login and email never merge local accounts.
      if (!previous && !row.principal_id) await createUser(sql, { id: principal, username: `github:${userId}:${principal.slice(0, 8)}`, passwordHash: '!external-only', role: 'project_admin' });
      if (!(await sql`SELECT 1 FROM users WHERE id = ${principal} AND active`).length) return fail(403, 'user_disabled');
      if (!previous) await sql`INSERT INTO external_identities (id, principal_id, provider, host, connector, external_tenant, external_actor, display_name, status, verified_at)
        VALUES (${id}, ${principal}, 'github', 'github.com', '', '', ${userId}, ${login}, 'active', ${new Date(now)})`;
      else await sql`UPDATE external_identities SET display_name = ${login}, verification_issues = NULL WHERE id = ${id}`;
      await this.saveToken(sql, id, token, now);
      await usersChanged(this.store); await this.store.changes.changed('external_identities');
      return { principal_id: principal, identity_id: id };
    });
    this.store.audit(signedIn.principal_id, 'github.authorized', signedIn.identity_id);
    // Derived grants follow the sign-in from the copies, which now hold the identity: at once from a warm member cache.
    const principal = signedIn.principal_id;
    let warm = true;
    if (derivedGrantsExempt(this.store, principal)) await this.dropDerived(principal);
    else {
      const { users, caches } = await memberCacheState(this.store, principal);
      // Read after the caches: a check that started meanwhile still makes this sign-in wait for it.
      warm = warmIn(caches, users) && !needingSyncIn(caches, users, now, {}).length && !this.refreshing.has(principal);
      if (warm) for (let attempt = 0; attempt < 5; attempt++) if (await this.commitPrincipalReconcile(principal, { login, verifiedAt: now, fromUserCheck: true }) === 'done') break;
    }
    const result = { ...signedIn, setup_state: row.setup_state as string | null, warm };

    if (result.warm) {
      return { principal_id: result.principal_id, identity_id: result.identity_id, setup_state: result.setup_state, verification: Promise.resolve() };
    }
    return {
      principal_id: result.principal_id,
      identity_id: result.identity_id,
      setup_state: result.setup_state,
      verification: this.finishSignInSync(result.principal_id, login, now).catch(() => {}),
    };
  }

  // Runs only when an installation's member cache is cold/dirty at sign-in, or an earlier check was still in flight.
  private finishSignInSync(principal: string, login: string, verifiedAt: number): Promise<void> {
    const previous = this.refreshing.get(principal);
    const promise = (async () => {
      if (previous) await previous.catch(() => {});
      if (derivedGrantsExempt(this.store, principal)) { await this.dropDerived(principal); return; }
      const pending = await installationsNeedingMemberSync(this.store, Date.now());
      if (pending.length && this.rateLimitedUntil <= Date.now()) {
        const progress = { checked: 0, total: pending.length };
        this.progress.set(principal, progress);
        await this.syncMemberCache({
          refs: pending.map(s => String(s.ref)),
          onProgress: (checked, total) => { progress.checked = checked; progress.total = total; },
        });
      }
      for (let attempt = 0; attempt < 5; attempt++) {
        if (await this.commitPrincipalReconcile(principal, { login, verifiedAt, fromUserCheck: true }) === 'done') return;
      }
    })().finally(() => {
      this.markFinished(principal);
      if (this.refreshing.get(principal) === promise) { this.refreshing.delete(principal); this.progress.delete(principal); }
    });
    this.refreshing.set(principal, promise);
    return promise;
  }

  private token(identity: Row): Promise<string> {
    const existing = this.tokens.get(identity.id); if (existing) return existing;
    const promise = (async () => {
      const secret = this.store.secrets.open(identity.credentials, `identity:${identity.id}`);
      if (identity.expires_at !== null && identity.expires_at <= Date.now() + 60_000) {
        if (!secret.refresh_token || identity.refresh_expires_at && identity.refresh_expires_at <= Date.now()) return fail(401, 'github_reauthorization_required');
        const fresh = await this.exchange({ grant_type: 'refresh_token', refresh_token: String(secret.refresh_token) });
        // Unlinking during the network request must not restore a revoked identity.
        await this.store.pg.transaction(async sql => {
          await this.assertConfiguration(sql);
          if (!(await sql`SELECT 1 FROM external_identities WHERE id = ${identity.id} AND status = 'active' AND credentials = ${identity.credentials} FOR UPDATE`).length)
            return fail(409, 'authorization_changed');
          await this.saveToken(sql, identity.id, fresh);
          await this.store.changes.changed('external_identities');
        });
        return String(fresh.access_token);
      }
      return String(secret.access_token);
    })().finally(() => this.tokens.delete(identity.id)); this.tokens.set(identity.id, promise); return promise;
  }

  /** Reconciles one principal's derived grants synchronously from the local member cache when warm (#1158). */
  async syncPrincipalFromCache(principal: string): Promise<void> {
    if (derivedGrantsExempt(this.store, principal)) { await this.dropDerived(principal); return; }
    if (!await memberCacheWarm(this.store, principal)) return;
    if (!this.store.directory.identities(principal).some(i => i.provider === 'github' && i.status === 'active' && i.has_credentials)) return;
    await this.commitPrincipalReconcile(principal, { fromUserCheck: false });
  }

  /** Triggers asynchronous single-flight member-cache synchronization for dirty or cold installations (#1158). */
  scheduleMemberSync(refs?: Iterable<string>): void {
    if (this.closed) return;
    const list = refs ? [...new Set(refs)].filter(Boolean) : undefined;
    if (list && !list.length) return;
    const task = this.syncMemberCache({ refs: list, shouldStop: () => this.closed }).catch(error => {
      if (this.closed || (error as { code?: string })?.code === 'ERR_INVALID_STATE') return;
      console.error('[github-member-cache] sync failed:', error);
    }).finally(() => this.scheduledSyncs.delete(task));
    this.scheduledSyncs.add(task);
  }

  /** Marks a newly activated or modified repository's member cache dirty and schedules a single-flight refresh (#1158). */
  scheduleRepositoryMemberSync(repositoryId: string): void {
    if (this.closed) return;
    // Tracked with the syncs, so waiting for them (settle) also waits for the mark that starts one.
    const task: Promise<void> = markRepositoryMemberCacheDirty(this.store, repositoryId).then(refs => { if (refs.length) this.scheduleMemberSync(refs); })
      .catch(error => { if (!this.closed) console.error('[github-member-cache] marking the repository failed:', error); })
      .finally(() => this.scheduledSyncs.delete(task));
    this.scheduledSyncs.add(task);
  }

  close(): void {
    this.closed = true;
  }

  async drain(): Promise<void> {
    while (this.scheduledSyncs.size || this.syncingInstallations.size || this.refreshing.size) {
      await Promise.allSettled([...this.scheduledSyncs, ...this.syncingInstallations.values(), ...this.refreshing.values()]);
    }
  }

  /**
   * Synchronizes local installation-owner and repository-collaborator caches (single-flight per installation), then
   * recomputes `scoped_grants` for every bound GitHub principal and revokes any stale or pre-upgrade outsider grants (#1158).
   */
  async syncMemberCache(options: {
    refs?: Iterable<string>;
    checkAll?: boolean;
    bypassBackoff?: boolean;
    staggerMs?: number;
    concurrency?: number;
    shouldStop?: () => boolean;
    onProgress?: (checked: number, total: number) => void;
  } = {}): Promise<void> {
    const now = Date.now();
    if (this.closed || options.shouldStop?.()) return;
    if (this.rateLimitedUntil > now) {
      await this.reconcileAllGrants();
      return;
    }
    const filter = options.refs ? new Set([...options.refs].filter(Boolean)) : undefined;
    const targets = await installationsNeedingMemberSync(this.store, now, {
      refs: filter,
      checkAll: options.checkAll,
      bypassBackoff: options.bypassBackoff,
    });
    const mode: 'dirty' | 'all' = options.checkAll ? 'all' : 'dirty';
    const total = targets.length;
    let checked = 0;
    options.onProgress?.(0, total);

    if (total > 0) {
      const concurrency = Math.max(1, Math.min(options.concurrency ?? 2, total));
      const stagger = options.staggerMs ?? 0;
      let nextIndex = 0, nextSlot = Date.now();
      const worker = async () => {
        while (nextIndex < targets.length) {
          const snapshot = targets[nextIndex++]!;
          if (stagger > 0) {
            const at = Math.max(Date.now(), nextSlot);
            nextSlot = at + stagger;
            if (at > Date.now()) await new Promise(resolve => setTimeout(resolve, at - Date.now()));
          }
          if (options.shouldStop?.() || this.rateLimitedUntil > Date.now()) break;
          await this.runSingleFlightInstallationSync(String(snapshot.ref), mode, !!options.bypassBackoff);
          checked++;
          options.onProgress?.(checked, total);
          if (this.rateLimitedUntil > Date.now()) break;
        }
      };
      await Promise.all(Array.from({ length: concurrency }, worker));
    }
    if (this.closed || options.shouldStop?.()) return;
    await this.reconcileAllGrants();
  }

  private runSingleFlightInstallationSync(ref: string, mode: 'dirty' | 'all', bypassBackoff: boolean): Promise<void> {
    const existing = this.syncingInstallations.get(ref);
    if (existing) {
      const queued = this.queuedInstallationSync.get(ref);
      this.queuedInstallationSync.set(ref, {
        mode: queued?.mode === 'all' || mode === 'all' ? 'all' : 'dirty',
        bypassBackoff: Boolean(queued?.bypassBackoff || bypassBackoff),
      });
      return existing;
    }
    const run = (async () => {
      let nextMode: 'dirty' | 'all' | undefined = mode;
      let nextBypass = bypassBackoff;
      for (let pass = 0; pass < 3 && nextMode && this.rateLimitedUntil <= Date.now(); pass++) {
        const currentMode = nextMode, currentBypass = nextBypass;
        nextMode = undefined; nextBypass = false;
        const [snapshot] = await this.store.pg.sql`SELECT * FROM github_installations WHERE ref = ${ref}`;
        if (!snapshot || !syncable(snapshot)) break;
        const permissions = new GitHubPermissions(this.store, this.config.apiUrl, this.limited);
        await permissions.syncInstallation(snapshot, { checkAll: currentMode === 'all', bypassBackoff: currentBypass });
        const queued = this.queuedInstallationSync.get(ref);
        this.queuedInstallationSync.delete(ref);
        if (queued) {
          nextMode = queued.mode;
          nextBypass = queued.bypassBackoff;
        } else if (this.rateLimitedUntil <= Date.now()) {
          const dirty = await this.store.pg.sql`SELECT 1 FROM github_installation_member_cache WHERE installation_ref = ${ref} AND dirty > 0
            UNION ALL SELECT 1 FROM github_repository_member_cache WHERE installation_ref = ${ref} AND dirty > 0 LIMIT 1`;
          if (dirty.length) nextMode = 'dirty';
        }
      }
    })().finally(() => {
      this.syncingInstallations.delete(ref);
      this.queuedInstallationSync.delete(ref);
    });
    this.syncingInstallations.set(ref, run);
    return run;
  }

  /** Reconciles `github_derived` grants for all GitHub identities and cleans up any leftover / pre-upgrade outsider grants. */
  async reconcileAllGrants(): Promise<void> {
    const principals = new Set<string>([
      ...this.store.directory.allIdentities().filter(i => i.provider === 'github').map(i => i.principal_id),
      ...this.store.directory.allGrants().filter(g => g.source === 'github_derived' && g.revoked_at === null).map(g => g.principal_id),
    ]);
    // Remove cached members of confirmed deleted or suspended installations so stale snapshots never linger.
    await this.store.pg.transaction(async sql => {
      let deleted = 0;
      for (const table of memberCacheTables) deleted += (await sql`DELETE FROM ${sql(table)} WHERE installation_ref IN (
        SELECT ref FROM github_installations WHERE status IN ('deleted', 'suspended'))`).count;
    });
    for (const principal of principals) {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (await this.commitPrincipalReconcile(principal, { fromUserCheck: false }) === 'done') break;
      }
    }
  }

  refresh(principal: string, reactivate = false, options?: { confined?: boolean }): Promise<void> {
    const previous = this.refreshing.get(principal);
    const promise = (async () => {
      if (previous) await previous.catch(() => {});
      if (reactivate) await this.reactivate(principal);
      for (let attempt = 0; attempt < 5; attempt++) if (await this.verifyPermissions(principal, false, options) === 'done') return;
    })().finally(() => {
      this.markFinished(principal);
      if (this.refreshing.get(principal) === promise) { this.refreshing.delete(principal); this.progress.delete(principal); }
    });
    this.refreshing.set(principal, promise); return promise;
  }

  /** While a cold-start or manual permission check runs: how many installations it has checked so far. */
  verification(principal: string): { checked: number; total: number } | null {
    return this.refreshing.has(principal) ? { ...(this.progress.get(principal) ?? { checked: 0, total: 0 }) } : null;
  }

  /**
   * Joins a check already in flight, else starts one. Used when a principal's identity or derived grants were left
   * pending verification (for example after a login configuration update, a cold start, or an invalidated grant).
   */
  renew(principal: string, options?: { confined?: boolean }): Promise<void> {
    // The check is registered before its first await, so concurrent callers join it instead of starting their own. A
    // confined check (an organization's Feishu app) verifies a super administrator too: the platform role does not reach there.
    const exempt = options?.confined ? derivedGrantsExempt(this.store, principal) : verificationExempt(this.store, principal);
    return this.refreshing.get(principal) ?? this.refresh(principal, !exempt, options);
  }
  /** The principal's active GitHub identity with its sealed credentials, as PostgreSQL has it now. */
  private async activeIdentity(principal: string): Promise<Row | undefined> {
    const [row] = await this.store.pg.sql`SELECT * FROM external_identities WHERE principal_id = ${principal} AND provider = 'github' AND status = 'active'
      ORDER BY verified_at DESC LIMIT 1`;
    return row;
  }
  /** An identity left pending with its credential is checked again as active. */
  private async reactivate(principal: string): Promise<void> {
    await this.store.pg.sql`UPDATE external_identities SET status = 'active' WHERE principal_id = ${principal} AND provider = 'github'
      AND status = 'pending_verification' AND credentials IS NOT NULL`;
    await this.store.changes.changed('external_identities');
  }
  /**
   * A permission check that failed for the identity as a whole (not one installation): a rate limit is only noted; any
   * other failure leaves the identity and its derived grants pending verification. False when the identity changed.
   */
  private async checkFailed(principal: string, identityId: string, code: string, current: (sql: TransactionSql) => Promise<boolean>): Promise<boolean> {
    return this.store.pg.transaction(async sql => {
      if (!await current(sql)) return false;
      if (code === 'github_rate_limited') {
        await sql`UPDATE external_identities SET verification_issues = ${issues(sql, [{ installation: null, code }])} WHERE id = ${identityId}`;
      } else {
        const held = await authorityHeld(sql, [principal]), failed = new Date();
        await sql`UPDATE external_identities SET status = 'pending_verification', verification_issues = ${issues(sql, [{ installation: null, code }])} WHERE id = ${identityId}`;
        await sql`UPDATE scoped_grants SET expires_at = ${failed} WHERE principal_id = ${principal} AND source = 'github_derived' AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ${failed})`;
        await raiseIfLost(this.store, sql, held);
      }
      await this.store.changes.changed('external_identities', 'scoped_grants');
      return true;
    });
  }

  /**
   * Daily writes and Feishu turns read valid cached grants directly without hitting GitHub (#1158). Only when the
   * principal's identity/grants are pending verification or the member cache is still cold does it reconcile once.
   */
  async renewIfLapsed(principal: string, options?: { confined?: boolean }): Promise<boolean> {
    if (!await this.lapsed(principal, options)) return false;
    await this.renew(principal, options); return true;
  }

  /** Whether `renewIfLapsed` needs to reconcile now (or join an in-flight check). False in normal warm-cache operation (#1158). */
  async lapsed(principal: string, options?: { confined?: boolean }): Promise<boolean> {
    if (options?.confined ? derivedGrantsExempt(this.store, principal) : verificationExempt(this.store, principal)) return false;
    const identity = this.store.directory.identities(principal).find(i => i.provider === 'github' && ['active', 'pending_verification'].includes(i.status) &&
      i.has_credentials), now = Date.now();
    if (!identity) return false;
    if (this.refreshing.has(principal)) return true;
    // An expired derived grant: one waiting for verification (expires at 0), or any once the last check is half an hour old.
    const hasExpiredGrant = this.store.directory.grants(principal).some(g => g.source === 'github_derived' && g.revoked_at === null && g.expires_at !== null &&
      g.expires_at <= now && (g.expires_at === 0 || identity.verified_at <= now - 30 * 60_000));
    if (identity.status === 'active' && !hasExpiredGrant) {
      // A settled proof lapses only through a cold member cache that some installation still has to fill.
      const { users, caches } = await memberCacheState(this.store, principal);
      if (warmIn(caches, users) || !needingSyncIn(caches, users, now, {}).length) return false;
    }
    if (this.rateLimitedUntil > now) return false;
    if (identity.status !== 'active' && now - (this.finished.get(principal) ?? 0) < retryPause) return false;
    return true;
  }

  private markFinished(principal: string, now = Date.now()): void {
    for (const [k, at] of this.finished) {
      if (now - at >= retryPause) this.finished.delete(k);
    }
    this.finished.delete(principal);
    this.finished.set(principal, now);
    while (this.finished.size > 4096) {
      const oldest = this.finished.keys().next().value;
      if (oldest === undefined) break;
      this.finished.delete(oldest);
    }
  }

  private async verifyPermissions(principal: string, checkAll: boolean, options?: { confined?: boolean }): Promise<'done' | 'retry'> {
    if (derivedGrantsExempt(this.store, principal)) { await this.dropDerived(principal); return 'done'; }
    if (!options?.confined && verificationExempt(this.store, principal)) return 'done';
    const identity = await this.activeIdentity(principal);
    if (!identity?.credentials) return 'done';
    const startRevision = revision(this.store, principal);
    if (!startRevision) return 'done';
    try {
      const token = await this.token(identity), current = await this.api(token, '/user');
      if (numericId(current.id) !== identity.external_actor || typeof current.login !== 'string' || !current.login) return fail(403, 'github_identity_mismatch');
      const now = Date.now();
      const targets = await installationsNeedingMemberSync(this.store, now, { checkAll, bypassBackoff: checkAll });
      if (targets.length && this.rateLimitedUntil <= now) {
        const progress = { checked: 0, total: targets.length };
        this.progress.set(principal, progress);
        await this.syncMemberCache({
          refs: targets.map(s => String(s.ref)),
          checkAll,
          bypassBackoff: checkAll,
          onProgress: (checked, total) => { progress.checked = checked; progress.total = total; },
        });
      }
      return await this.commitPrincipalReconcile(principal, {
        login: String(current.login),
        verifiedAt: Date.now(),
        fromUserCheck: true,
        expectedRevision: startRevision,
        expectedIdentityId: String(identity.id),
      });
    } catch (error) {
      const committed = await this.checkFailed(principal, String(identity.id), errorCode(error), async sql =>
        await currentRevision(sql, principal) === startRevision && (await sql`SELECT 1 FROM external_identities WHERE id = ${identity.id} AND status = 'active' FOR UPDATE`).length > 0);
      return committed ? 'done' : 'retry';
    }
  }

  private async commitPrincipalReconcile(principal: string, options: {
    login?: string;
    verifiedAt?: number;
    fromUserCheck: boolean;
    expectedRevision?: number;
    expectedIdentityId?: string;
  }): Promise<'done' | 'retry'> {
    try {
      await this.store.pg.transaction(async sql => {
        if (options.fromUserCheck) await this.assertConfiguration(sql);
        if (options.expectedRevision !== undefined && await currentRevision(sql, principal) !== options.expectedRevision) fail(409, 'authorization_changed');
        if (options.expectedIdentityId && !(await sql`SELECT 1 FROM external_identities WHERE id = ${options.expectedIdentityId} AND status = 'active' FOR UPDATE`).length)
          fail(409, 'authorization_changed');
        await this.reconcilePrincipal(sql, principal, options);
      });
      return 'done';
    } catch (error) {
      if (error instanceof HttpError && error.code === 'authorization_changed') return 'retry';
      throw error;
    }
  }

  /**
   * Recomputes a principal's GitHub-derived grants from the local member cache, in the caller's PostgreSQL transaction,
   * and raises the principal's revision there if it lost authority it held before.
   */
  private async reconcilePrincipal(sql: TransactionSql, principal: string, options: { login?: string; verifiedAt?: number; fromUserCheck: boolean }): Promise<void> {
    const held = await authorityHeld(sql, [principal]);
    await this.store.changes.changed('scoped_grants', 'external_identities');
    await this.deriveGrants(sql, principal, options);
    await raiseIfLost(this.store, sql, held);
  }
  private async deriveGrants(sql: TransactionSql, principal: string, options: { login?: string; verifiedAt?: number; fromUserCheck: boolean }): Promise<void> {
    const now = Date.now();
    if (derivedGrantsExempt(this.store, principal)) {
      await sql`UPDATE scoped_grants SET revoked_at = ${new Date(now)} WHERE principal_id = ${principal} AND source = 'github_derived' AND revoked_at IS NULL`;
      if (options.login) await sql`UPDATE external_identities SET display_name = ${options.login}, verification_issues = NULL
        WHERE principal_id = ${principal} AND provider = 'github' AND status <> 'revoked'`;
      return;
    }

    // Locked: a revocation committing meanwhile is read here, never overwritten by the status written below.
    const [identity] = await sql`SELECT * FROM external_identities WHERE principal_id = ${principal} AND provider = 'github' AND host = 'github.com'
      ORDER BY (status = 'revoked'), verified_at DESC LIMIT 1 FOR UPDATE`;
    // No identity, or a revoked one: the derived grants go. One without its credential (a changed login configuration) waits.
    if (!identity || identity.status === 'revoked') {
      await sql`UPDATE scoped_grants SET revoked_at = ${new Date(now)} WHERE principal_id = ${principal} AND source = 'github_derived' AND revoked_at IS NULL`;
      return;
    }
    if (!identity.credentials) {
      await sql`UPDATE scoped_grants SET expires_at = to_timestamp(0) WHERE principal_id = ${principal} AND source = 'github_derived' AND revoked_at IS NULL`;
      return;
    }

    const prevIssues = Array.isArray(identity.verification_issues) ? identity.verification_issues as { installation: string | null; code: string }[] : [];
    const identityLevelPending = !options.fromUserCheck && identity.status === 'pending_verification' &&
      (!prevIssues.length || prevIssues.some(item => item.installation === null));

    const userId = String(identity.external_actor);
    let detectedLogin: string | undefined;
    const desired: { id: string; tenant: string; project: string | null; role: string; capabilities: string[]; installation: Row; evidence: string; checkedAt: number }[] = [];
    const uncertainInstallations = new Map<string, string>();
    const preservedInstallations = new Set<string>();
    const uncertainRepos = new Map<string, string>();
    const preservedRepos = new Set<string>();
    const diagnosticIssues: { installation: string | null; code: string }[] = [];
    let rateLimitedSeen = false;

    const addIssue = (installation: string | null, code: string) => {
      if (!diagnosticIssues.some(item => item.installation === installation && item.code === code)) {
        diagnosticIssues.push({ installation, code });
      }
    };

    // Read in this transaction: the caches and installations the grants are derived from, as of this transaction.
    const caches = await loadMemberCaches(this.store, [userId]);
    const snapshots = caches.installations;
    for (const snapshot of snapshots) {
      const ref = String(snapshot.ref);
      if (snapshot.status === 'deleted' || snapshot.status === 'suspended') continue;
      const pending = snapshot.status !== 'active' ? `installation_${snapshot.status}` : snapshot.scope_pending ? 'installation_scope_pending'
        : snapshot.completeness !== 'complete' ? 'installation_incomplete' : null;
      if (pending) {
        uncertainInstallations.set(ref, pending);
        addIssue(ref, pending);
        continue;
      }

      const instCache = caches.caches.get(ref);
      const instHardError = instCache?.last_error && !isTransientGitHubError(String(instCache.last_error)) ? String(instCache.last_error) : null;
      const instConfirmed = cacheCurrent(instCache, snapshot) && !instHardError;

      if (!instConfirmed || !instCache) {
        // If only installation_revision advanced (before member-cache sync caught up), keep existing grant expiry untouched
        // so listEffectiveScopes reports `installation_pending`.
        const revisionMovedOnly = Boolean(
          instCache && instCache.synced_at !== null && !instHardError &&
          instCache.target_id === snapshot.target_id && instCache.repository_selection === snapshot.repository_selection &&
          String(instCache.installation_revision) !== String(snapshot.revision),
        );
        const code = instHardError || (instCache?.last_error ? String(instCache.last_error) : revisionMovedOnly ? 'installation_pending' : 'member_cache_pending');
        uncertainInstallations.set(ref, code);
        addIssue(ref, code);
        if (revisionMovedOnly || instCache?.last_error && isTransientGitHubError(String(instCache.last_error))) {
          preservedInstallations.add(ref);
        }
        if (instCache?.last_error === 'github_rate_limited') rateLimitedSeen = true;
        continue;
      }

      if (instCache.last_error && isTransientGitHubError(String(instCache.last_error))) {
        addIssue(ref, String(instCache.last_error));
        if (instCache.last_error === 'github_rate_limited') rateLimitedSeen = true;
      }
      if (instCache.owners_uncertain) {
        addIssue(ref, String(instCache.owners_uncertain));
      }

      const ownerRow = caches.owners.get(ownerKey(ref, userId));
      const isOwner = !!ownerRow;
      if (ownerRow?.login && !detectedLogin) detectedLogin = String(ownerRow.login);

      const knownRepos = caches.repositories.get(ref) ?? [];
      const repoCaches = caches.repoCaches.get(ref) ?? new Map<string, Row>();
      const tenant = tenantId(String(snapshot.target_id));
      const ownerEvidence = snapshot.target_type === 'User' ? 'personal_owner' : 'organization_owner';

      if (isOwner) {
        if (snapshot.repository_selection === 'all' && snapshot.target_type === 'Organization') {
          desired.push({ id: `github:${principal}:${ref}:tenant`, tenant, project: null, role: 'org_admin', capabilities: projectCapabilities, installation: snapshot, evidence: ownerEvidence, checkedAt: Number(instCache.checked_at ?? 0) });
        }
        for (const repo of knownRepos) {
          const repoId = String(repo.repository_id), rc = repoCaches.get(repoId);
          if (rc && Number(rc.in_installation) === 0) continue;
          desired.push({ id: `github:${principal}:${ref}:${repoId}`, tenant, project: repoId, role: 'project_admin', capabilities: projectCapabilities, installation: snapshot, evidence: ownerEvidence, checkedAt: Math.max(Number(instCache.checked_at ?? 0), Number(rc?.checked_at ?? 0)) });
        }
        continue;
      }

      const singleUser = [{ id: userId, login: String(identity.display_name) }];
      for (const repo of knownRepos) {
        const repoId = String(repo.repository_id), rc = repoCaches.get(repoId);
        const neededTier = repo.started ? 'full' : 'admin';
        const repoHardError = rc?.last_error && !isTransientGitHubError(String(rc.last_error)) ? String(rc.last_error) : null;
        const userRolePending = Boolean(rc && rc.synced_at !== null && !repoHardError && repositoryNeedsBoundUserRole(caches, ref, repoId, rc, singleUser));
        const repoReady = Boolean(rc && rc.synced_at !== null && (rc.tier === 'full' || neededTier === 'admin') && !repoHardError && !userRolePending);
        if (!repoReady) {
          const code = repoHardError ? `repository_permission:${repoHardError}` : (rc?.last_error ? String(rc.last_error) : 'repository_member_cache_pending');
          uncertainRepos.set(`${ref}:${repoId}`, code);
          addIssue(ref, code);
          if (rc?.last_error && isTransientGitHubError(String(rc.last_error))) {
            preservedRepos.add(`${ref}:${repoId}`);
            if (rc.last_error === 'github_rate_limited') rateLimitedSeen = true;
          }
          continue;
        }
        if (rc?.last_error && isTransientGitHubError(String(rc.last_error))) {
          addIssue(ref, String(rc.last_error));
          if (rc.last_error === 'github_rate_limited') rateLimitedSeen = true;
        }
        if (rc && Number(rc.in_installation) === 0) continue;
        const collab = caches.collaborators.get(collaboratorKey(ref, repoId, userId));
        if (!collab) continue;
        const role = String(collab.role);
        if (role === 'ambiguous_public_read') {
          uncertainRepos.set(`${ref}:${repoId}`, 'membership_unreadable');
          addIssue(ref, 'membership_unreadable');
          continue;
        }
        if (role === 'none' || !repo.started && role !== 'admin') continue;
        if (collab.login && !detectedLogin) detectedLogin = String(collab.login);
        const grant = role === 'admin' ? { role: 'project_admin', capabilities: projectCapabilities, evidence: 'repository_admin' }
          : role === 'write' || role === 'maintain' ? { role: 'project_member', capabilities: memberCapabilities, evidence: 'repository_write' }
          : role === 'read' || role === 'triage' ? { role: 'project_reader', capabilities: readerCapabilities, evidence: 'repository_read' } : null;
        if (grant) desired.push({ id: `github:${principal}:${ref}:${repoId}`, tenant, project: repoId, ...grant, installation: snapshot, checkedAt: Number(rc?.checked_at ?? 0) });
      }
    }

    const desiredIds = new Set(desired.map(item => item.id));
    const snapshotSet = new Set(snapshots.map(s => String(s.ref)));

    for (const grant of await sql`SELECT id, installation_ref, project_id, evidence, expires_at FROM scoped_grants WHERE principal_id = ${principal}
      AND source = 'github_derived' AND revoked_at IS NULL`) {
      if (desiredIds.has(String(grant.id))) continue;
      const ref = String(grant.installation_ref || '');
      const missingSnapshot = ref && !snapshotSet.has(ref);
      const repoKey = grant.project_id ? `${ref}:${grant.project_id}` : null;
      const ownersUnreadableKeep = !uncertainInstallations.has(ref) &&
        diagnosticIssues.some(item => item.installation === ref && item.code === 'membership_unreadable') &&
        grant.evidence === 'organization_owner';
      const expires = ms(grant.expires_at);
      if (missingSnapshot || uncertainInstallations.has(ref) || (repoKey !== null && uncertainRepos.has(repoKey)) || ownersUnreadableKeep) {
        const preserved = preservedInstallations.has(ref) || (repoKey !== null && preservedRepos.has(repoKey)) || missingSnapshot;
        if (!preserved && (expires === null || expires > now)) await sql`UPDATE scoped_grants SET expires_at = ${new Date(now)} WHERE id = ${grant.id}`;
      } else {
        await sql`UPDATE scoped_grants SET revoked_at = ${new Date(now)} WHERE id = ${grant.id}`;
      }
    }

    // Only write new active grants when the identity itself is verified; an identity waiting on re-verification keeps
    // existing rows until `/user` is checked again, while confirmed revocations above still take effect immediately.
    if (!identityLevelPending) {
      const transientSeen = rateLimitedSeen || diagnosticIssues.some(item => isTransientGitHubError(item.code));
      for (const item of desired) {
        const [existing] = await sql`SELECT verified_at, expires_at, revoked_at FROM scoped_grants WHERE id = ${item.id}`;
        const expires = ms(existing?.expires_at);
        const keepPendingExpiry = !options.fromUserCheck && existing && existing.revoked_at === null &&
          expires !== null && expires <= now && (expires === 0 || item.checkedAt < expires);
        const nextExpiresAt = keepPendingExpiry ? expires : null;
        const nextGrantVerifiedAt = existing && existing.revoked_at === null && transientSeen
          ? ms(existing.verified_at) ?? 0
          : (options.fromUserCheck ? (options.verifiedAt ?? now) : (item.checkedAt || now));
        await sql`INSERT INTO scoped_grants (id, principal_id, tenant_id, project_id, scope, role, capabilities, source, policy, evidence, verified_at,
            expires_at, installation_ref, installation_revision)
          VALUES (${item.id}, ${principal}, ${item.tenant}, ${item.project}, ${item.project ? 'project' : 'tenant'}, ${item.role}, ${sql.json(item.capabilities)},
            'github_derived', 'current_github', ${item.evidence}, ${new Date(nextGrantVerifiedAt)}, ${at(nextExpiresAt)}, ${String(item.installation.ref)},
            ${Number(item.installation.revision)})
          ON CONFLICT (id) DO UPDATE SET verified_at = excluded.verified_at, tenant_id = excluded.tenant_id, project_id = excluded.project_id,
            scope = excluded.scope, role = excluded.role, capabilities = excluded.capabilities, expires_at = excluded.expires_at, revoked_at = NULL,
            evidence = excluded.evidence, installation_revision = excluded.installation_revision`;
      }
      const hasPendingDerivedGrant = (await sql`SELECT 1 FROM scoped_grants WHERE principal_id = ${principal} AND source = 'github_derived'
        AND revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ${new Date(now)} LIMIT 1`).length > 0;
      const hasHardBlockingIssue = diagnosticIssues.some(item => !isTransientGitHubError(item.code) && item.code !== 'membership_unreadable');
      const nextStatus = (hasHardBlockingIssue || hasPendingDerivedGrant) && !desired.length ? 'pending_verification' : 'active';
      const nextVerifiedAt = options.fromUserCheck ? (rateLimitedSeen ? identity.verified_at : new Date(options.verifiedAt ?? now)) : identity.verified_at;
      await sql`UPDATE external_identities SET display_name = ${options.login ?? detectedLogin ?? String(identity.display_name)}, status = ${nextStatus},
        verified_at = ${nextVerifiedAt}, verification_issues = ${issues(sql, diagnosticIssues)} WHERE id = ${identity.id}`;
    }
  }

  private async dropDerived(principal: string): Promise<void> {
    if (!this.store.directory.grants(principal).some(g => g.source === 'github_derived' && g.revoked_at === null)) return;
    await changeAuthority(this.store, [principal], async sql => {
      await sql`UPDATE scoped_grants SET revoked_at = now() WHERE principal_id = ${principal} AND source = 'github_derived' AND revoked_at IS NULL`;
      await this.store.changes.changed('scoped_grants');
    });
  }

  async reverify(principal: string): Promise<string | undefined> {
    const status = () => this.store.directory.identities(principal).filter(i => i.provider === 'github' && i.status !== 'revoked').sort((a, b) => b.verified_at - a.verified_at)[0]?.status;
    // Never sent to GitHub: the check only drops leftover derived grants.
    if (derivedGrantsExempt(this.store, principal)) { await this.dropDerived(principal); return status(); }
    await this.reactivate(principal);
    const identity = await this.activeIdentity(principal);
    if (!identity?.credentials) return status();

    // Check the person's own OAuth `/user` credential first, then single-flight refresh the installation/repository member caches (#1158).
    let login = String(identity.display_name);
    try {
      const token = await this.token(identity);
      const current = await this.api(token, '/user');
      if (numericId(current.id) !== identity.external_actor || typeof current.login !== 'string' || !current.login) {
        return fail(403, 'github_identity_mismatch');
      }
      login = current.login;
    } catch (error) {
      const http = error instanceof HttpError ? error : new HttpError(502, 'github_verification_unavailable');
      await this.checkFailed(principal, String(identity.id), http.code, async sql =>
        (await sql`SELECT 1 FROM external_identities WHERE id = ${identity.id} AND credentials IS NOT NULL AND status <> 'revoked' FOR UPDATE`).length > 0);
      if (http.code === 'github_reauthorization_required' || http.code === 'github_verification_unavailable' ||
        http.code === 'github_oauth_unavailable' || http.code === 'github_oauth_failed') throw http;
      return status();
    }

    await this.syncMemberCache({ checkAll: true, bypassBackoff: true });
    for (let attempt = 0; attempt < 5; attempt++) {
      if (await this.commitPrincipalReconcile(principal, { login, verifiedAt: Date.now(), fromUserCheck: true }) === 'done') break;
    }
    return status();
  }

  async verifyInstallation(sessionRef: string, ref: InstallationRef): Promise<VerifiedInstallationAccess | null> {
    if (ref.github_host !== 'github.com') return null;
    installationRef(ref);
    if (sessionRef.includes('.')) {
      try { sessionRef = String(this.store.secrets.open(sessionRef, 'installation-identity-session').session_ref); }
      catch { return null; }
    }
    const actor = resolveActor(this.store, sessionRef);
    const identity = await this.activeIdentity(actor.principal_id);
    if (!identity?.credentials) return null;
    try {
      const token = await this.token(identity), user = await this.api(token, '/user');
      const userId = String(identity.external_actor);
      if (numericId(user.id) !== userId || typeof user.login !== 'string') return null;

      const access = await new GitHubPermissions(this.store, this.config.apiUrl, this.limited).readInstallationAccess(ref, userId, user.login);
      const targetId = access.target_id;
      const owner = access.owner;
      const repositoryIds = access.repository_ids;
      const canManage = access.owner || access.admin_ids.length > 0;

      if (actor.tenant_id && actor.tenant_id !== tenantId(targetId) || !owner && !repositoryIds.length) return null;
      // The proof must still belong to this session's identity and organization. A revision raised meanwhile for some
      // other loss does not void it (#521); a revoked binding or ended session does.
      const current = resolveActor(this.store, sessionRef);
      if (current.principal_id !== actor.principal_id || current.tenant_id !== actor.tenant_id ||
        this.store.directory.identity(String(identity.id))?.status !== 'active') return null;
      return {
        github_user_id: userId,
        target_id: targetId,
        repository_ids: owner ? null : repositoryIds,
        can_manage: canManage,
        authorization_revision: String(current.authorization_revision),
      };
    } catch { return null; }
  }
}

export { markInstallationMemberCacheDirty, markRepositoryMemberCacheDirty };
