import { createHash, randomBytes } from 'node:crypto';
import type { Store } from '../storage/database.js';
import { digest, fail, HttpError, randomId, type Json } from '../core/security.js';
import { numericId } from '../installations/archive.js';
import { resolveActor } from '../identity/authorization.js';
import { activeGithubLoginAccountId } from '../identity/github-login.js';
import { listGitHubNativeRepoAccesses, resolvePersonalIdentityByPrincipal } from '../identity/personal-identity.js';
import { accountAppSettingsUrl } from '../app/github-links.js';
import { loginCallbackPath, verifiedOrigin } from '../onboarding/public-url.js';
import { oauthBucket } from '../github/rate-limits.js';
import { GithubGatewayNetworkError, storeGithubGateway } from '../github/gateway.js';
import { GithubPacerBlockedError, GithubPacerDeferredError } from '../github/pacer.js';
import { listPersonalGitHubPermissions, type PersonalGitHubPermissionEntry } from './permissions.js';

export type PersonalDelegationAuthKind = 'login_app_reuse' | 'working_app_oauth';
export type PersonalDelegationStatus = 'active' | 'expired' | 'revoked';

export type WorkingAppCoverageState =
  | 'ready'
  | 'login_app_available'
  | 'oauth_required'
  | 'oauth_unconfigured'
  | 'unsupported_token_account';

export interface WorkingAppDelegationGroup {
  account_id: string;
  account_name: string;
  account_type: string;
  app_id: string | null;
  scope_owner_id: string | null;
  is_login_app: boolean;
  state: WorkingAppCoverageState;
  delegation: {
    id: string;
    auth_kind: PersonalDelegationAuthKind;
    github_user_id: string;
    github_login: string;
    status: PersonalDelegationStatus;
    expires_at: string | null;
    updated_at: string;
  } | null;
  oauth_configured: boolean;
  settings_url: string | null;
  expected_callback_url: string | null;
  auth_start_url: string | null;
  repositories: {
    repository_id: string;
    full_name: string;
    github_role: string;
    is_org_owner: boolean;
  }[];
  permissions: PersonalGitHubPermissionEntry[];
}

export interface DelegationOAuthOptions {
  apiUrl?: string;
  webUrl?: string;
  fetcher?: typeof fetch;
  consoleOrigin?: string;
}

const positiveExpiry = (seconds: unknown, now = Date.now()): Date | null => {
  if (typeof seconds !== 'number' && (typeof seconds !== 'string' || !seconds.trim())) return null;
  const n = Number(seconds);
  return Number.isFinite(n) && n > 0 ? new Date(now + n * 1000) : null;
};

function sanitizeReturnTo(raw: unknown): string {
  if (typeof raw !== 'string') return '/#/me/delegates';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 300) return '/#/me/delegates';
  // Only permit same-origin hash paths under `/#/` to prevent open redirects.
  if (!trimmed.startsWith('/#/')) return '/#/me/delegates';
  if (/[\r\n\0\\]/.test(trimmed)) return '/#/me/delegates';
  return trimmed;
}

function resolveCallbackOrigin(store: Store, consoleOrigin?: string): string | null {
  const verified = verifiedOrigin(store);
  if (verified) return verified;
  if (consoleOrigin) {
    try {
      const u = new URL(consoleOrigin);
      if (u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) {
        return u.origin;
      }
    } catch { /* ignore */ }
  }
  return null;
}

function readAccountOAuthCredentials(store: Store, accountRow: Record<string, any>): { clientId: string; clientSecret: string } | null {
  try {
    const opened = store.secrets.open(String(accountRow.credentials || ''), `account:${accountRow.id}`);
    const clientId = typeof opened?.oauth_client_id === 'string' ? opened.oauth_client_id.trim() : '';
    const clientSecret = typeof opened?.oauth_client_secret === 'string' ? opened.oauth_client_secret.trim() : '';
    if (clientId && clientSecret) return { clientId, clientSecret };
  } catch { /* missing or malformed */ }
  return null;
}

/**
 * Lists all working GitHub Apps covering repositories accessible to `principalId` (optionally filtered to `repositoryIds`),
 * grouped by working App with readiness status and direct one-click auth/setup guidance.
 */
export async function getDelegationCoverageForRepositories(
  store: Store,
  principalId: string,
  options: { repositoryIds?: readonly string[]; consoleOrigin?: string; returnTo?: string } = {},
): Promise<{
  github_bound: boolean;
  github_user_id: string | null;
  github_login: string | null;
  groups: WorkingAppDelegationGroup[];
  uncovered_repository_ids: string[];
}> {
  const profile = resolvePersonalIdentityByPrincipal(store, principalId);
  const gh = profile?.github ?? null;
  if (!gh) {
    return {
      github_bound: false,
      github_user_id: null,
      github_login: null,
      groups: [],
      uncovered_repository_ids: options.repositoryIds ? [...new Set(options.repositoryIds)] : [],
    };
  }

  const allAccess = await listGitHubNativeRepoAccesses(store, gh.github_user_id);
  const requestedSet = options.repositoryIds && options.repositoryIds.length
    ? new Set(options.repositoryIds.map(id => String(id).trim()).filter(Boolean))
    : null;
  const scopedRepos = requestedSet
    ? allAccess.filter(r => requestedSet.has(r.repository_id))
    : allAccess;
  const coveredRepoIds = new Set(scopedRepos.map(r => r.repository_id));
  const uncoveredRepoIds = requestedSet ? [...requestedSet].filter(id => !coveredRepoIds.has(id)) : [];

  const accountIds = [...new Set(scopedRepos.map(r => r.account_id))];
  const loginAccountId = activeGithubLoginAccountId(store);

  const [accounts, delegations, permissions] = await Promise.all([
    accountIds.length
      ? store.pg.sql`SELECT id, name, type, app_id, scope_owner_id, credentials FROM accounts WHERE id = ANY(${accountIds}::text[])`
      : Promise.resolve([]),
    store.pg.sql`
      SELECT id, principal_id, account_id, auth_kind, identity_id, github_user_id, github_login, app_id, status, expires_at, updated_at
      FROM personal_github_delegations
      WHERE principal_id = ${principalId}
    `,
    listPersonalGitHubPermissions(store, principalId),
  ]);

  const delegationByAccount = new Map(delegations.map(d => [String(d.account_id), d]));
  const accountById = new Map(accounts.map(a => [String(a.id), a]));
  const permsByAccount = new Map<string, PersonalGitHubPermissionEntry[]>();
  for (const p of permissions) {
    const list = permsByAccount.get(p.account_id) ?? [];
    list.push(p);
    permsByAccount.set(p.account_id, list);
  }

  const callbackOrigin = resolveCallbackOrigin(store, options.consoleOrigin);
  const expectedCallbackUrl = callbackOrigin ? `${callbackOrigin}${loginCallbackPath}` : null;
  const returnTo = sanitizeReturnTo(options.returnTo);

  const reposByAccount = new Map<string, typeof scopedRepos>();
  for (const r of scopedRepos) {
    const list = reposByAccount.get(r.account_id) ?? [];
    list.push(r);
    reposByAccount.set(r.account_id, list);
  }

  const groups: WorkingAppDelegationGroup[] = [];
  for (const [accountId, repos] of reposByAccount) {
    const acc = accountById.get(accountId);
    if (!acc) continue;
    const accType = String(acc.type);
    const isLoginApp = Boolean(loginAccountId && loginAccountId === accountId);
    const del = delegationByAccount.get(accountId) ?? null;
    const oauthCreds = accType === 'github_app' ? readAccountOAuthCredentials(store, acc) : null;
    const oauthConfigured = Boolean(oauthCreds) || (isLoginApp && gh.has_credentials);

    let state: WorkingAppCoverageState;
    if (accType !== 'github_app') {
      state = 'unsupported_token_account';
    } else if (del && String(del.status) === 'active' && String(del.github_user_id) === gh.github_user_id) {
      const loginStillValid = String(del.auth_kind) !== 'login_app_reuse' || (gh.status === 'active' && gh.has_credentials);
      state = loginStillValid ? 'ready' : 'oauth_required';
    } else if (isLoginApp && gh.status === 'active' && gh.has_credentials) {
      state = 'login_app_available';
    } else if (oauthConfigured) {
      state = 'oauth_required';
    } else {
      state = 'oauth_unconfigured';
    }

    const authStartUrl = state === 'oauth_required'
      ? `/auth/github/delegate/start?account_id=${encodeURIComponent(accountId)}&return_to=${encodeURIComponent(returnTo)}`
      : null;

    groups.push({
      account_id: accountId,
      account_name: String(acc.name || accountId),
      account_type: accType,
      app_id: acc.app_id == null ? null : String(acc.app_id),
      scope_owner_id: acc.scope_owner_id == null ? null : String(acc.scope_owner_id),
      is_login_app: isLoginApp,
      state,
      delegation: del ? {
        id: String(del.id),
        auth_kind: String(del.auth_kind) as PersonalDelegationAuthKind,
        github_user_id: String(del.github_user_id),
        github_login: String(del.github_login),
        status: String(del.status) as PersonalDelegationStatus,
        expires_at: del.expires_at ? (del.expires_at instanceof Date ? del.expires_at.toISOString() : String(del.expires_at)) : null,
        updated_at: del.updated_at instanceof Date ? del.updated_at.toISOString() : String(del.updated_at),
      } : null,
      oauth_configured: oauthConfigured,
      settings_url: accType === 'github_app' ? await accountAppSettingsUrl(store, acc).catch(() => null) : null,
      expected_callback_url: expectedCallbackUrl,
      auth_start_url: authStartUrl,
      repositories: repos.map(r => ({
        repository_id: r.repository_id,
        full_name: r.full_name,
        github_role: r.github_role,
        is_org_owner: r.is_org_owner,
      })),
      permissions: permsByAccount.get(accountId) ?? [],
    });
  }

  groups.sort((a, b) => Number(b.is_login_app) - Number(a.is_login_app) || a.account_name.localeCompare(b.account_name));
  return {
    github_bound: true,
    github_user_id: gh.github_user_id,
    github_login: gh.login,
    groups,
    uncovered_repository_ids: uncoveredRepoIds,
  };
}

/**
 * Explicitly enables personal delegation reusing the active platform login GitHub App's user-to-server token.
 * Must always be explicitly triggered by the user; revoking this delegation later never affects console login.
 */
export async function enableLoginAppDelegation(
  store: Store,
  principalId: string,
  requestedAccountId?: string | null,
): Promise<Record<string, unknown>> {
  const loginAccountId = activeGithubLoginAccountId(store);
  if (!loginAccountId) return fail(409, 'github_login_app_not_active');
  if (requestedAccountId && requestedAccountId !== loginAccountId) {
    return fail(400, 'account_not_login_app', 'account_id');
  }
  const profile = resolvePersonalIdentityByPrincipal(store, principalId);
  const gh = profile?.github;
  if (!gh || gh.status !== 'active' || !gh.has_credentials) {
    return fail(409, 'github_identity_not_active');
  }

  const [account] = await store.pg.sql`SELECT id, type, app_id FROM accounts WHERE id = ${loginAccountId}`;
  if (!account || String(account.type) !== 'github_app' || !account.app_id) {
    return fail(409, 'github_login_app_not_active');
  }

  // Verify the principal holds member access to at least one repository bound to this working App.
  const access = await listGitHubNativeRepoAccesses(store, gh.github_user_id);
  if (!access.some(r => r.account_id === loginAccountId)) {
    return fail(403, 'no_accessible_repository_for_working_app', 'account_id');
  }

  const now = new Date();
  const id = 'pgd_' + randomId().slice(0, 20);
  const [saved] = await store.pg.sql`
    INSERT INTO personal_github_delegations
      (id, principal_id, account_id, auth_kind, identity_id, github_user_id, github_login, app_id, credentials, status, created_at, updated_at, revoked_at)
    VALUES
      (${id}, ${principalId}, ${loginAccountId}, 'login_app_reuse', ${gh.identity_id},
       ${gh.github_user_id}, ${gh.login}, ${String(account.app_id)}, NULL, 'active', ${now}, ${now}, NULL)
    ON CONFLICT (principal_id, account_id) DO UPDATE SET
      auth_kind = 'login_app_reuse',
      identity_id = excluded.identity_id,
      github_user_id = excluded.github_user_id,
      github_login = excluded.github_login,
      app_id = excluded.app_id,
      credentials = NULL,
      status = 'active',
      updated_at = excluded.updated_at,
      revoked_at = NULL
    RETURNING id, principal_id, account_id, auth_kind, github_user_id, github_login, app_id, status, expires_at, updated_at
  `;
  store.audit(principalId, 'personal_github_delegation.enabled', `${loginAccountId}:login_app_reuse`);
  return {
    id: String(saved!.id),
    account_id: String(saved!.account_id),
    auth_kind: String(saved!.auth_kind),
    github_user_id: String(saved!.github_user_id),
    github_login: String(saved!.github_login),
    app_id: String(saved!.app_id),
    status: String(saved!.status),
    updated_at: saved!.updated_at instanceof Date ? saved!.updated_at.toISOString() : String(saved!.updated_at),
  };
}

/**
 * Starts a PKCE OAuth authorization flow against a specific working GitHub App (`accountId`),
 * reusing the unified `/auth/github/callback` endpoint (`github_oauth_states.mode = 'delegate'`).
 */
export async function beginWorkingAppDelegateOAuth(
  store: Store,
  params: {
    principalId: string;
    browser: string;
    sessionRef: string;
    accountId: string;
    returnTo?: string;
    consoleOrigin?: string;
    webUrl?: string;
  },
): Promise<{ url: string; state: string }> {
  const { principalId, browser, sessionRef, accountId } = params;
  if (!browser) return fail(400, 'oauth_browser_required');
  const actor = resolveActor(store, sessionRef);
  if (actor.principal_id !== principalId) return fail(403, 'oauth_session_mismatch');

  const profile = resolvePersonalIdentityByPrincipal(store, principalId);
  const gh = profile?.github;
  if (!gh || gh.status === 'revoked') {
    return fail(409, 'github_identity_required');
  }

  const [account] = await store.pg.sql`SELECT id, type, app_id, credentials FROM accounts WHERE id = ${accountId}`;
  if (!account) return fail(404, 'github_app_not_found', 'account_id');
  if (String(account.type) !== 'github_app' || !account.app_id) {
    return fail(400, 'personal_delegation_requires_github_app', 'account_id');
  }
  const oauthCreds = readAccountOAuthCredentials(store, account);
  if (!oauthCreds) return fail(409, 'working_app_oauth_not_configured', 'account_id');

  const access = await listGitHubNativeRepoAccesses(store, gh.github_user_id);
  if (!access.some(r => r.account_id === accountId)) {
    return fail(403, 'no_accessible_repository_for_working_app', 'account_id');
  }

  const callbackOrigin = resolveCallbackOrigin(store, params.consoleOrigin);
  if (!callbackOrigin) return fail(409, 'public_address_not_verified');
  const redirectUri = `${callbackOrigin}${loginCallbackPath}`;
  const returnTo = sanitizeReturnTo(params.returnTo);

  const state = randomId();
  const verifier = randomBytes(32).toString('base64url');
  await store.pg.transaction(async sql => {
    await sql`DELETE FROM github_oauth_states WHERE expires_at < now()`;
    await sql`
      INSERT INTO github_oauth_states
        (state_hash, browser_hash, session_hash, principal_id, verifier, mode, account_id, return_to, expires_at)
      VALUES
        (${digest(state)}, ${digest(browser)}, ${digest(sessionRef)}, ${principalId},
         ${store.secrets.seal({ verifier }, `oauth:${digest(state)}`)}, 'delegate', ${accountId}, ${returnTo},
         now() + interval '10 minutes')
    `;
  });

  const url = new URL('/login/oauth/authorize', params.webUrl || 'https://github.com');
  url.search = new URLSearchParams({
    client_id: oauthCreds.clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString();
  return { url: url.toString(), state };
}

/** Checks whether an incoming `/auth/github/callback` `state` belongs to a personal delegation OAuth flow (`mode = 'delegate'`). */
export async function isDelegateOAuthState(store: Store, state: string): Promise<boolean> {
  if (!state) return false;
  const [row] = await store.pg.sql`
    SELECT mode FROM github_oauth_states WHERE state_hash = ${digest(state)}
  `;
  return row ? String(row.mode) === 'delegate' : false;
}

async function exchangeWorkingAppOAuthToken(
  clientId: string,
  clientSecret: string,
  values: Record<string, string>,
  options: { webUrl?: string; fetcher?: typeof fetch } = {},
): Promise<Json> {
  const fetcher = options.fetcher ?? fetch;
  let response: Response;
  try {
    response = await fetcher(new URL('/login/oauth/access_token', options.webUrl || 'https://github.com'), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, ...values }),
    });
  } catch {
    return fail(502, 'github_oauth_unavailable');
  }
  let token: Json;
  try { token = await response.json() as Json; } catch { return fail(502, 'github_oauth_failed'); }
  if (!response.ok || typeof token.access_token !== 'string' || !token.access_token || token.error) {
    return fail(401, 'github_oauth_failed');
  }
  return token;
}

/**
 * Completes a working GitHub App OAuth delegation callback arriving on `/auth/github/callback`.
 * Strictly enforces PKCE + browser cookie + session match + immutable GitHub numeric `user.id` match against the
 * signed-in principal's bound GitHub identity, then seals the token in `personal_github_delegations`.
 */
export async function completeWorkingAppDelegateOAuth(
  store: Store,
  browser: string,
  state: string,
  code: string,
  sessionRef: string,
  options: DelegationOAuthOptions = {},
): Promise<{ delegation_id: string; account_id: string; return_to: string }> {
  const row = await store.pg.transaction(async sql => {
    const [found] = await sql`SELECT * FROM github_oauth_states WHERE state_hash = ${digest(state)} FOR UPDATE`;
    if (
      !found
      || String(found.mode) !== 'delegate'
      || found.browser_hash !== digest(browser)
      || found.expires_at.getTime() <= Date.now()
      || found.consumed_at
    ) {
      return fail(400, 'invalid_oauth_state');
    }
    if (found.session_hash !== digest(sessionRef) || resolveActor(store, sessionRef).principal_id !== String(found.principal_id)) {
      return fail(403, 'oauth_session_mismatch');
    }
    await sql`UPDATE github_oauth_states SET consumed_at = now() WHERE state_hash = ${digest(state)}`;
    return found;
  });

  if (!code || code.length > 2048) return fail(400, 'github_oauth_denied');
  const principalId = String(row.principal_id);
  const accountId = String(row.account_id || '');
  const returnTo = sanitizeReturnTo(row.return_to);
  if (!accountId) return fail(400, 'invalid_oauth_state');

  const profile = resolvePersonalIdentityByPrincipal(store, principalId);
  const gh = profile?.github;
  if (!gh) return fail(409, 'github_identity_required');

  const [account] = await store.pg.sql`SELECT id, type, app_id, credentials FROM accounts WHERE id = ${accountId}`;
  if (!account || String(account.type) !== 'github_app' || !account.app_id) {
    return fail(404, 'github_app_not_found');
  }
  const oauthCreds = readAccountOAuthCredentials(store, account);
  if (!oauthCreds) return fail(409, 'working_app_oauth_not_configured');

  const callbackOrigin = resolveCallbackOrigin(store, options.consoleOrigin);
  if (!callbackOrigin) return fail(409, 'public_address_not_verified');
  const redirectUri = `${callbackOrigin}${loginCallbackPath}`;
  const verifier = String(store.secrets.open(String(row.verifier), `oauth:${digest(state)}`).verifier);

  const token = await exchangeWorkingAppOAuthToken(oauthCreds.clientId, oauthCreds.clientSecret, {
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  }, options);

  // Verify immutable numeric GitHub user.id matches the principal's bound GitHub identity (anti-cross-account binding).
  let userResp: Response;
  try {
    const res = await storeGithubGateway(store).request({
      apiUrl: options.apiUrl || 'https://api.github.com',
      method: 'GET',
      path: '/user',
      token: String(token.access_token),
      bucket: oauthBucket(oauthCreds.clientId),
      timeoutMs: 15_000,
      fetcher: options.fetcher,
    });
    if (res.rateLimited) return fail(429, 'github_rate_limited');
    userResp = res.response;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof GithubPacerBlockedError || error instanceof GithubPacerDeferredError) return fail(429, 'github_rate_limited');
    if (error instanceof GithubGatewayNetworkError) return fail(502, 'github_verification_unavailable');
    return fail(502, 'github_verification_unavailable');
  }
  if (!userResp.ok) return fail(401, 'github_oauth_failed');
  let user: Json;
  try { user = await userResp.json() as Json; } catch { return fail(502, 'github_invalid_user'); }
  const userId = numericId(user.id);
  const login = typeof user.login === 'string' ? user.login : '';
  if (!userId || !login) return fail(502, 'github_invalid_user');
  if (userId !== gh.github_user_id) {
    return fail(409, 'github_delegate_identity_mismatch');
  }

  const now = Date.now();
  const delegationId = await store.pg.transaction(async sql => {
    const [existing] = await sql`
      SELECT id FROM personal_github_delegations
      WHERE principal_id = ${principalId} AND account_id = ${accountId}
      FOR UPDATE
    `;
    const id = existing ? String(existing.id) : ('pgd_' + randomId().slice(0, 20));
    const sealed = store.secrets.seal(token, `personal_delegation:${id}`);
    const exp = positiveExpiry(token.expires_in, now);
    const refExp = positiveExpiry(token.refresh_token_expires_in, now);
    if (existing) {
      await sql`
        UPDATE personal_github_delegations
        SET auth_kind = 'working_app_oauth',
            identity_id = NULL,
            github_user_id = ${userId},
            github_login = ${login},
            app_id = ${String(account.app_id)},
            credentials = ${sealed},
            status = 'active',
            expires_at = ${exp},
            refresh_expires_at = ${refExp},
            updated_at = ${new Date(now)},
            revoked_at = NULL
        WHERE id = ${id}
      `;
    } else {
      await sql`
        INSERT INTO personal_github_delegations
          (id, principal_id, account_id, auth_kind, identity_id, github_user_id, github_login, app_id, credentials, status, expires_at, refresh_expires_at, created_at, updated_at)
        VALUES
          (${id}, ${principalId}, ${accountId}, 'working_app_oauth', NULL, ${userId}, ${login},
           ${String(account.app_id)}, ${sealed}, 'active', ${exp}, ${refExp}, ${new Date(now)}, ${new Date(now)})
      `;
    }
    return id;
  });

  store.audit(principalId, 'personal_github_delegation.authorized', `${accountId}:${delegationId}`);
  return { delegation_id: delegationId, account_id: accountId, return_to: returnTo };
}

/**
 * Revokes a user's personal working-App delegation without touching their console login session (`external_identities`).
 */
export async function revokePersonalGitHubDelegation(
  store: Store,
  principalId: string,
  delegationId: string,
): Promise<{ revoked: true; id: string; account_id: string }> {
  const [updated] = await store.pg.sql`
    UPDATE personal_github_delegations
    SET status = 'revoked', credentials = NULL, revoked_at = now(), updated_at = now()
    WHERE id = ${delegationId} AND principal_id = ${principalId}
    RETURNING id, account_id
  `;
  if (!updated) return fail(404, 'personal_delegation_not_found');
  store.audit(principalId, 'personal_github_delegation.revoked', `${updated.account_id}:${updated.id}`);
  return { revoked: true, id: String(updated.id), account_id: String(updated.account_id) };
}

/**
 * Fail-closed webhook revocation: when GitHub delivers `github_app_authorization.revoked` on ANY working App `accountId`
 * for `githubUserId`, immediately revokes matching active `personal_github_delegations` inside the webhook transaction.
 */
export async function revokePersonalDelegationsOnAppWebhook(
  sql: any,
  accountId: string,
  githubUserId: string,
): Promise<number> {
  const uid = numericId(githubUserId);
  if (!accountId || !uid) return 0;
  const rows = await sql`
    UPDATE personal_github_delegations
    SET status = 'revoked', credentials = NULL, revoked_at = now(), updated_at = now()
    WHERE account_id = ${accountId} AND github_user_id = ${uid} AND status <> 'revoked'
    RETURNING id
  `;
  return rows.length;
}

const inflightRefreshes = new Map<string, Promise<string>>();

/**
 * Dynamically resolves a valid personal GitHub User-to-Server token (`ghu_`) for `(principalId, repositoryId)`
 * by matching the repository's CURRENT `repositories.account_id` (naturally handling multi-App repos and account switches).
 * Automatically refreshes expiring tokens via `refresh_token` under single-flight deduplication.
 * Never leaks raw tokens into errors or logs.
 */
export async function resolvePersonalDelegationToken(
  store: Store,
  principalId: string,
  repositoryId: string,
  options: DelegationOAuthOptions = {},
): Promise<{
  token: string;
  delegation_id: string;
  account_id: string;
  app_id: string;
  github_user_id: string;
  github_login: string;
  full_name: string;
}> {
  const [repo] = await store.pg.sql`SELECT id, full_name, account_id FROM repositories WHERE id = ${repositoryId}`;
  if (!repo) return fail(404, 'repository_not_found');
  const accountId = String(repo.account_id);
  const fullName = String(repo.full_name);

  const [del] = await store.pg.sql`
    SELECT * FROM personal_github_delegations
    WHERE principal_id = ${principalId} AND account_id = ${accountId}
  `;
  if (!del || String(del.status) !== 'active') {
    const err = new HttpError(403, del && String(del.status) === 'expired' ? 'personal_delegation_expired' : 'personal_delegation_missing', 'account_id');
    (err as any).account_id = accountId;
    (err as any).auth_start_url = `/auth/github/delegate/start?account_id=${encodeURIComponent(accountId)}`;
    throw err;
  }
  const currentGithub = resolvePersonalIdentityByPrincipal(store, principalId)?.github;
  if (!currentGithub || currentGithub.github_user_id !== String(del.github_user_id)) {
    return fail(403, 'personal_delegation_reauth_required', 'account_id');
  }

  const delegationId = String(del.id);
  const authKind = String(del.auth_kind) as PersonalDelegationAuthKind;

  if (authKind === 'login_app_reuse') {
    const identityId = del.identity_id ? String(del.identity_id) : '';
    const [ident] = identityId
      ? await store.pg.sql`SELECT * FROM external_identities WHERE id = ${identityId} AND principal_id = ${principalId}`
      : [];
    if (!ident || String(ident.status) !== 'active' || !ident.credentials) {
      return fail(403, 'personal_delegation_reauth_required', 'account_id');
    }
    const secret = store.secrets.open(String(ident.credentials), `identity:${identityId}`);
    const expiresAt = ident.expires_at ? new Date(ident.expires_at).getTime() : null;
    if (expiresAt !== null && expiresAt <= Date.now() + 60_000) {
      const refreshToken = typeof secret.refresh_token === 'string' ? secret.refresh_token : '';
      const refreshExpiresAt = ident.refresh_expires_at ? new Date(ident.refresh_expires_at).getTime() : null;
      if (!refreshToken || (refreshExpiresAt !== null && refreshExpiresAt <= Date.now())) {
        return fail(403, 'personal_delegation_reauth_required', 'account_id');
      }
      const [account] = await store.pg.sql`SELECT id, credentials FROM accounts WHERE id = ${accountId}`;
      const oauthCreds = account ? readAccountOAuthCredentials(store, account) : null;
      if (!oauthCreds) return fail(403, 'personal_delegation_reauth_required', 'account_id');
      const refreshKey = `ident:${identityId}`;
      const expectedCreds = ident.credentials;
      let pending = inflightRefreshes.get(refreshKey);
      if (!pending) {
        pending = (async () => {
          const fresh = await exchangeWorkingAppOAuthToken(oauthCreds.clientId, oauthCreds.clientSecret, {
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
          }, options);
          const now = Date.now();
          await store.pg.transaction(async sql => {
            const [cur] = await sql`SELECT 1 FROM external_identities WHERE id = ${identityId} AND status = 'active' AND credentials = ${expectedCreds} FOR UPDATE`;
            if (!cur) return fail(409, 'authorization_changed');
            await sql`
              UPDATE external_identities
              SET credentials = ${store.secrets.seal(fresh, `identity:${identityId}`)},
                  expires_at = ${positiveExpiry(fresh.expires_in, now)},
                  refresh_expires_at = ${positiveExpiry(fresh.refresh_token_expires_in, now)},
                  verified_at = ${new Date(now)}
              WHERE id = ${identityId}
            `;
            await store.changes.changed('external_identities');
          });
          return String(fresh.access_token);
        })().finally(() => inflightRefreshes.delete(refreshKey));
        inflightRefreshes.set(refreshKey, pending);
      }
      return {
        token: await pending,
        delegation_id: delegationId,
        account_id: accountId,
        app_id: String(del.app_id),
        github_user_id: String(del.github_user_id),
        github_login: String(del.github_login),
        full_name: fullName,
      };
    }
    return {
      token: String(secret.access_token || ''),
      delegation_id: delegationId,
      account_id: accountId,
      app_id: String(del.app_id),
      github_user_id: String(del.github_user_id),
      github_login: String(del.github_login),
      full_name: fullName,
    };
  }

  // auth_kind === 'working_app_oauth'
  if (!del.credentials) return fail(403, 'personal_delegation_reauth_required', 'account_id');
  const secret = store.secrets.open(String(del.credentials), `personal_delegation:${delegationId}`);
  const expiresAt = del.expires_at ? new Date(del.expires_at).getTime() : null;
  if (expiresAt !== null && expiresAt <= Date.now() + 60_000) {
    const refreshToken = typeof secret.refresh_token === 'string' ? secret.refresh_token : '';
    const refreshExpiresAt = del.refresh_expires_at ? new Date(del.refresh_expires_at).getTime() : null;
    if (!refreshToken || (refreshExpiresAt !== null && refreshExpiresAt <= Date.now())) {
      await store.pg.sql`UPDATE personal_github_delegations SET status = 'expired', updated_at = now() WHERE id = ${delegationId} AND status = 'active'`;
      return fail(403, 'personal_delegation_expired', 'account_id');
    }
    const [account] = await store.pg.sql`SELECT id, credentials FROM accounts WHERE id = ${accountId}`;
    const oauthCreds = account ? readAccountOAuthCredentials(store, account) : null;
    if (!oauthCreds) return fail(409, 'working_app_oauth_not_configured', 'account_id');
    const refreshKey = `del:${delegationId}`;
    let pending = inflightRefreshes.get(refreshKey);
    if (!pending) {
      pending = (async () => {
        const fresh = await exchangeWorkingAppOAuthToken(oauthCreds.clientId, oauthCreds.clientSecret, {
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        }, options);
        const now = Date.now();
        await store.pg.transaction(async sql => {
          const [cur] = await sql`
            SELECT 1 FROM personal_github_delegations
            WHERE id = ${delegationId} AND status = 'active' AND credentials = ${del.credentials}
            FOR UPDATE
          `;
          if (!cur) fail(409, 'authorization_changed');
          await sql`
            UPDATE personal_github_delegations
            SET credentials = ${store.secrets.seal(fresh, `personal_delegation:${delegationId}`)},
                expires_at = ${positiveExpiry(fresh.expires_in, now)},
                refresh_expires_at = ${positiveExpiry(fresh.refresh_token_expires_in, now)},
                updated_at = ${new Date(now)}
            WHERE id = ${delegationId}
          `;
        });
        return String(fresh.access_token);
      })().finally(() => inflightRefreshes.delete(refreshKey));
      inflightRefreshes.set(refreshKey, pending);
    }
    return {
      token: await pending,
      delegation_id: delegationId,
      account_id: accountId,
      app_id: String(del.app_id),
      github_user_id: String(del.github_user_id),
      github_login: String(del.github_login),
      full_name: fullName,
    };
  }

  return {
    token: String(secret.access_token || ''),
    delegation_id: delegationId,
    account_id: accountId,
    app_id: String(del.app_id),
    github_user_id: String(del.github_user_id),
    github_login: String(del.github_login),
    full_name: fullName,
  };
}
