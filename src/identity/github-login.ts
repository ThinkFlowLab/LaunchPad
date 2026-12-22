import type { Row, Store } from '../storage/database.js';
import type { Queryable, TransactionSql } from '../db/database.js';
import { superAdmin, type Actor } from '../app/auth.js';
import { fail, fields, randomId, text, type Json } from '../core/security.js';
import { changeAuthority } from './authorization.js';
import { resolvePrincipalDisplayName } from './users.js';
import { GitHubIdentity, type GitHubOAuthConfig } from './github.js';
import { loginCallbackPath, verifiedOrigin } from '../onboarding/public-url.js';
import { accountActorSummaries } from '../github/mentions.js';
import { accountAppSettingsUrl } from '../app/github-links.js';

const key = 'identity.github_login';
// The login-only OAuth Apps a super administrator registered, sealed together. The login configuration names the one in
// use by its Client ID and keeps its own copy of the credentials, so the sign-in path and its fence read that one setting
// alone; every write to either setting takes the configuration's lock.
const appsKey = 'identity.github_login_oauth_apps';
const maxOAuthApps = 50;
const clientIdPattern = /^[a-zA-Z0-9._-]{1,200}$/;
export type GitHubLoginApplicationType = 'oauth_app' | 'github_app';
// admin_origin is the origin a configuration was saved for. The live callback follows the single public entry; the saved copy
// only serves a deployment without one (loopback testing) and keeps a console address saved before the single entry writable.
interface Configuration {
  enabled: boolean;
  client_id: string;
  client_secret: string;
  admin_origin: string;
  account_id: string | null;
  application_type?: GitHubLoginApplicationType;
  secret_revoked?: boolean;
  // The OAuth App credentials were copied from the deployment's environment by a save that chose no listed App; such a
  // copy never joins the list of registered OAuth Apps.
  from_environment?: boolean;
}
interface OAuthAppRecord {
  id: string;
  name: string;
  client_id: string;
  client_secret: string;
  created_at: string;
  created_by: string | null;
  updated_at: string;
  updated_by: string | null;
}
/** A registered OAuth App as the console sees it: never its secret, only whether one is saved. */
export interface LoginOAuthApp extends Json {
  id: string;
  name: string;
  client_id: string;
  secret_configured: boolean;
  /** The login configuration names it (enabled or not); an enabled login's App cannot be deleted. */
  selected: boolean;
  created_at: string;
  created_by_name: string | null;
  updated_at: string;
  updated_by_name: string | null;
}
export interface AvailableLoginApp extends Json {
  id: string;
  name: string;
  app_id: string;
  app_slug: string | null;
  settings_url: string | null;
  credentials_configured: boolean;
  oauth_client_id: string;
  oauth_secret_configured: boolean;
}
interface Options {
  environment?: () => GitHubOAuthConfig | undefined; identity?: GitHubIdentity;
  /** BOT_PUBLIC_ORIGIN, used until the wizard verifies a public address. */
  defaultOrigin?: string; apiUrl?: string; webUrl?: string;
}
const originOf = (uri: string | undefined) => { try { return uri ? new URL(uri).origin : undefined; } catch { return undefined; } };
export function loginOrigin(value: unknown): string {
  let url: URL;
  try { url = new URL(text(value, 2048)); } catch { return fail(400, 'invalid_admin_origin'); }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return fail(400, 'invalid_admin_origin');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) return fail(400, 'github_login_https_required');
  return url.origin;
}
const usableOrigin = (value: string) => { try { return loginOrigin(value); } catch { return undefined; } };

function resolveApplicationType(config: Configuration): GitHubLoginApplicationType {
  return config.application_type || (config.account_id || /^Iv/.test(config.client_id) ? 'github_app' : 'oauth_app');
}

function readStoredConfiguration(store: Store): { value: string; config: Configuration } | undefined {
  const value = store.settings.get(key);
  return typeof value === 'string' ? { value, config: store.secrets.open(value, key) as unknown as Configuration } : undefined;
}

function openOAuthApps(store: Store, value: unknown): OAuthAppRecord[] {
  if (typeof value !== 'string') return [];
  const apps = store.secrets.open(value, appsKey).apps;
  return Array.isArray(apps) ? apps as OAuthAppRecord[] : [];
}
const readOAuthApps = (store: Store) => openOAuthApps(store, store.settings.get(appsKey));
const saveOAuthApps = (store: Store, apps: OAuthAppRecord[], actor: string | null) =>
  store.settings.set(appsKey, store.secrets.seal({ apps }, appsKey), actor);
const newOAuthAppId = () => randomId().slice(0, 24);

/** The Client ID of the OAuth App a configuration in OAuth App mode signs in with, else ''. */
function configuredOAuthClientId(config: Configuration | undefined): string {
  return config && resolveApplicationType(config) === 'oauth_app' ? config.client_id : '';
}
/** A configuration saved before the list existed names an OAuth App the list lacks: its Client ID, else ''. */
function unregisteredOAuthClientId(config: Configuration | undefined, apps: OAuthAppRecord[]): string {
  if (config?.from_environment) return '';
  const id = configuredOAuthClientId(config);
  return id && clientIdPattern.test(id) && !/^Iv/.test(id) && !apps.some(app => app.client_id === id) ? id : '';
}

/**
 * Inside a transaction: takes the login lock and reads the saved configuration and OAuth App list from the database. An
 * OAuth App a configuration saved before the list existed names joins the list here, with the configuration's secret; the
 * configuration itself stays as it was, so its sign-ins in flight and its GitHub sessions go on.
 */
async function lockLoginState(store: Store, sql: TransactionSql): Promise<{ config?: Configuration; apps: OAuthAppRecord[] }> {
  await sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
  const rows = await sql`SELECT key, value, updated_at, updated_by FROM settings WHERE key = ANY(${[key, appsKey]}::text[]) FOR UPDATE`;
  const saved = rows.find(row => row.key === key);
  const config = typeof saved?.value === 'string' ? store.secrets.open(saved.value, key) as unknown as Configuration : undefined;
  const apps = openOAuthApps(store, rows.find(row => row.key === appsKey)?.value);
  const legacy = unregisteredOAuthClientId(config, apps);
  if (legacy) {
    // Registered as of the configuration's last save, by whoever saved it.
    const at = saved!.updated_at instanceof Date ? saved!.updated_at.toISOString() : new Date().toISOString(), by = saved!.updated_by ?? null;
    apps.push({ id: newOAuthAppId(), name: legacy, client_id: legacy, client_secret: config!.client_secret || '', created_at: at, created_by: by, updated_at: at, updated_by: by });
    await saveOAuthApps(store, apps, by);
  }
  return { config, apps };
}

function oauthAppName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 100 || /[\u0000-\u001f\u007f]/.test(value)) return fail(400, 'invalid_github_login_oauth_app_name');
  return value.trim();
}
/** A pasted secret, '' when none was given. */
function suppliedSecret(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > 32768) return fail(400, 'invalid_github_client_secret');
  return value.trim();
}
/** An OAuth App is login-only: never a GitHub App's Client ID (Iv..., or one a registered GitHub App recorded). */
function assertOAuthAppClientId(id: string, githubApps: Map<string, string>): void {
  if (!clientIdPattern.test(id)) return fail(400, 'invalid_github_client_id');
  if (/^Iv/.test(id) || githubApps.has(id)) return fail(400, 'github_login_oauth_app_required');
}
function oauthAppView(store: Store, app: OAuthAppRecord, selected: boolean): LoginOAuthApp {
  return {
    id: app.id, name: app.name, client_id: app.client_id, secret_configured: Boolean(app.client_secret), selected,
    created_at: app.created_at, created_by_name: resolvePrincipalDisplayName(store, app.created_by),
    updated_at: app.updated_at, updated_by_name: resolvePrincipalDisplayName(store, app.updated_by),
  };
}

/**
 * Saves a login configuration and invalidates the GitHub logins made under the one before: their pending callbacks go,
 * their derived grants wait for verification again, and when the credentials changed their tokens and sessions go too.
 * Sign-in steps in flight commit first; any that start later see the new configuration and fail (GitHubLogin.fence).
 */
async function saveConfiguration(store: Store, config: Configuration, actor: string | null, credentialsChanged: boolean): Promise<void> {
  await store.pg.transaction(async sql => {
    if (config.account_id && !(await sql`SELECT 1 FROM accounts WHERE id=${config.account_id} FOR SHARE`).length)
      fail(409, 'github_login_configuration_changed');
    await sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
    const identities = await sql`SELECT DISTINCT principal_id FROM external_identities WHERE provider='github' AND status<>'revoked' ORDER BY principal_id`;
    await changeAuthority(store, identities.map(row => String(row.principal_id)), async tx => {
      await store.settings.set(key, store.secrets.seal(config, key), actor);
      await invalidateGithubLogins(store, tx, credentialsChanged);
    });
  });
}

async function invalidateGithubLogins(store: Store, sql: TransactionSql, credentialsChanged: boolean): Promise<void> {
  // Neither outstanding nor in-flight callbacks may commit under a newly configured login application.
  await sql`DELETE FROM github_oauth_states`;
  // Read under the lock, so an identity a sign-in just committed is among them.
  const identities = await sql`SELECT id, principal_id FROM external_identities WHERE provider = 'github' AND status <> 'revoked' FOR UPDATE`;
  const ids = identities.map(identity => String(identity.id)), principals = identities.map(identity => String(identity.principal_id));
  if (credentialsChanged && ids.length) {
    await sql`UPDATE external_identities SET credentials = NULL, status = 'pending_verification' WHERE id = ANY(${ids}::text[])`;
    await sql`DELETE FROM sessions WHERE identity_id = ANY(${ids}::text[])`;
  }
  if (principals.length) await sql`UPDATE scoped_grants SET expires_at = to_timestamp(0) WHERE principal_id = ANY(${principals}::text[])
    AND source = 'github_derived' AND revoked_at IS NULL`;
  await store.changes.changed('external_identities', 'sessions', 'scoped_grants');
}

/** Platform-shared GitHub App account currently active for console GitHub login, if any. */
export function activeGithubLoginAccountId(store: Store): string | null {
  const stored = readStoredConfiguration(store);
  if (!stored || !stored.config.enabled) return null;
  if (resolveApplicationType(stored.config) !== 'github_app') return null;
  return stored.config.account_id ? String(stored.config.account_id) : null;
}

/** Whether `accountId` is currently enabled as the platform GitHub login application. */
export function isAccountUsedForGithubLogin(store: Store, accountId: string): boolean {
  return activeGithubLoginAccountId(store) === String(accountId);
}

// Called by account deletion after locking the account. Use the same lock order as saveConfiguration.
export async function detachGithubLoginAccount(store: Store, accountId: string): Promise<void> {
  const sql = store.pg.sql;
  await sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
  const [row] = await sql`SELECT value FROM settings WHERE key=${key} FOR UPDATE`;
  if (typeof row?.value !== 'string') return;
  const config = store.secrets.open(row.value, key) as unknown as Configuration;
  if (config.account_id !== String(accountId)) return;
  if (config.enabled) return fail(409, 'account_used_for_github_login');
  const next: Configuration = { ...config, account_id: null };
  // A disabled configuration has no sign-in to fence, so nothing else is invalidated.
  await store.settings.set(key, store.secrets.seal(next, key));
}

/**
 * Fail-closed cleanup when a platform-shared GitHub App's credentials are revoked:
 * if that App is linked to GitHub login, disables login, drops its sealed OAuth secret,
 * and ends active GitHub login sessions while keeping local admin sessions intact.
 */
export async function revokeGithubLoginForAccount(store: Store, userId: string, accountId: string): Promise<boolean> {
  const stored = readStoredConfiguration(store);
  if (!stored) return false;
  const config = stored.config;
  if (resolveApplicationType(config) !== 'github_app' || config.account_id !== String(accountId)) return false;
  const wasEnabled = Boolean(config.enabled);
  const next: Configuration = { ...config, enabled: false, client_secret: '', secret_revoked: true };
  await saveConfiguration(store, next, userId, true);
  if (wasEnabled) store.auditCommitted(userId, 'github_login.disabled', String(accountId));
  return wasEnabled;
}

/**
 * Decides whether a `github_app_authorization.revoked` webhook arriving on `accountId` applies to the
 * active GitHub login provider. Organization-scoped Apps, unrelated Apps, and independent OAuth App
 * configurations are isolated so revoking an old or unrelated App never disrupts another login session.
 */
export async function shouldRevokeGithubLoginOnAppWebhook(store: Store, accountId: string): Promise<boolean> {
  const [account] = await store.pg.sql`SELECT id, type, scope_owner_id, credentials FROM accounts WHERE id = ${accountId}`;
  if (!account || account.scope_owner_id) return false;
  const stored = readStoredConfiguration(store);
  // No wizard configuration saved (deployment environment variable or test harness): preserve platform-shared App revocation.
  if (!stored) return true;
  if (account.type !== 'github_app') return false;
  const config = stored.config;
  if (!config.enabled || resolveApplicationType(config) !== 'github_app') return false;
  if (config.account_id) return String(config.account_id) === String(accountId);
  // Legacy unlinked GitHub App login (no account_id): match oauth_client_id when recorded.
  try {
    const accountClientId = store.secrets.open(String(account.credentials), `account:${account.id}`).oauth_client_id;
    if (typeof accountClientId === 'string' && accountClientId.trim() && config.client_id) {
      return accountClientId.trim() === config.client_id;
    }
  } catch { /* fall through */ }
  return true;
}

/** The platform-shared GitHub Apps a login can use, with their actors read in one query. */
async function availableLoginApps(store: Store): Promise<AvailableLoginApp[]> {
  const rows = await store.pg.sql`SELECT * FROM accounts WHERE type = 'github_app' AND scope_owner_id IS NULL ORDER BY created_at, id` as Row[];
  const actors = await accountActorSummaries(store, rows);
  return Promise.all(rows.map(async row => {
    const secrets = store.secrets.open(row.credentials, `account:${row.id}`);
    const actor = actors.get(String(row.id))!;
    const oauthClientId = typeof secrets.oauth_client_id === 'string' ? secrets.oauth_client_id.trim() : '';
    const oauthSecretConfigured = typeof secrets.oauth_client_secret === 'string' && Boolean(secrets.oauth_client_secret.trim());
    return {
      id: String(row.id),
      name: String(row.name || ''),
      app_id: String(row.app_id || ''),
      app_slug: actor.app_slug || null,
      settings_url: await accountAppSettingsUrl(store, row, actor) || null,
      credentials_configured: Boolean(secrets.private_key),
      oauth_client_id: oauthClientId,
      oauth_secret_configured: oauthSecretConfigured,
    };
  }));
}

/** Wizard configuration overrides deployment defaults without writing files or exposing secrets. */
export class GitHubLogin {
  private environmentRead = false;
  private environmentConfig?: GitHubOAuthConfig;
  private cached?: { revision: string; identity: GitHubIdentity };
  constructor(readonly store: Store, readonly options: Options = {}) {}
  private stored(): { value: string; config: Configuration } | undefined {
    return readStoredConfiguration(this.store);
  }
  /**
   * Fails a sign-in step once the configuration it started under (the sealed value, or null for the deployment's) is no
   * longer the saved one. Inside a transaction the step holds a shared lock until it commits; saving a configuration
   * takes it exclusively, so a step either commits before the save or sees it.
   */
  private async fence(expected: string | null, sql?: Queryable): Promise<void> {
    if (sql) await sql`SELECT pg_advisory_xact_lock_shared(hashtext(${key}))`;
    const [row] = await (sql ?? this.store.pg.sql)`SELECT value FROM settings WHERE key = ${key}`;
    if ((row?.value ?? null) !== expected) fail(409, 'github_login_configuration_changed');
  }
  private environment(): GitHubOAuthConfig | undefined {
    if (this.options.identity) return this.options.identity.config;
    if (!this.environmentRead) { this.environmentConfig = this.options.environment?.(); this.environmentRead = true; }
    return this.environmentConfig;
  }
  private applicationType(config: Configuration): GitHubLoginApplicationType {
    return resolveApplicationType(config);
  }
  private configuration(origin = ''): { config: Configuration; source: string } {
    const stored = this.stored(), environment = stored ? undefined : this.environment();
    return {
      config: stored?.config || {
        enabled: !!environment,
        client_id: environment?.clientId || '',
        client_secret: environment?.clientSecret || '',
        account_id: null,
        application_type: environment?.applicationType || (/^Iv/.test(environment?.clientId || '') ? 'github_app' : 'oauth_app'),
        admin_origin: this.entry || originOf(environment?.redirectUri) || origin,
      },
      source: stored ? 'wizard' : environment ? 'deployment' : 'empty',
    };
  }
  /** The single public entry: the address the wizard verified, else the deployment's BOT_PUBLIC_ORIGIN. */
  get entry(): string | undefined { return verifiedOrigin(this.store) || this.options.defaultOrigin || undefined; }
  /** The origin saved with the wizard configuration; before the single entry it could be a separate console address. */
  get savedOrigin(): string | undefined { return this.stored()?.config.admin_origin || undefined; }
  /** Where GitHub returns users after they authorize, and where links to the console point. */
  get origin(): string | undefined {
    return this.entry || this.savedOrigin || (this.stored() ? undefined : originOf(this.environment()?.redirectUri));
  }
  get identity(): GitHubIdentity | undefined {
    const stored = this.stored();
    if (!stored) {
      if (this.options.identity) return this.options.identity;
      const config = this.environment(); if (!config) return undefined;
      const origin = this.entry || originOf(config.redirectUri), revision = 'environment\n' + origin;
      if (this.cached?.revision !== revision) this.cached = {
        revision,
        identity: new GitHubIdentity(this.store, {
          ...config,
          applicationType: config.applicationType || (/^Iv/.test(config.clientId) ? 'github_app' : 'oauth_app'),
          redirectUri: (origin || '') + loginCallbackPath,
        }, sql => this.fence(null, sql)),
      };
      return this.cached.identity;
    }
    if (!stored.config.enabled) return undefined;
    // A newly verified public address moves the callback with it; the saved configuration itself is unchanged.
    const origin = this.entry || stored.config.admin_origin, revision = stored.value + '\n' + origin;
    if (this.cached?.revision !== revision) {
      const c = stored.config;
      this.cached = {
        revision,
        identity: new GitHubIdentity(this.store, {
          clientId: c.client_id,
          clientSecret: c.client_secret,
          applicationType: this.applicationType(c),
          redirectUri: origin + loginCallbackPath,
          apiUrl: this.options.apiUrl || this.options.identity?.config.apiUrl,
          webUrl: this.options.webUrl || this.options.identity?.config.webUrl,
        }, sql => this.fence(stored.value, sql)),
      };
    }
    return this.cached.identity;
  }
  /** requestOrigin is where the administrator reached the console; it only counts when there is no public entry. */
  async view(requestOrigin: string): Promise<Json> {
    const { config, source } = this.configuration(requestOrigin), saved = this.savedOrigin;
    const origin = this.entry || saved || config.admin_origin || requestOrigin;
    const appType = this.applicationType(config);
    const availableApps = await availableLoginApps(this.store);
    const linkedAccount = appType === 'github_app' && config.account_id
      ? availableApps.find(app => app.id === config.account_id) || null
      : null;
    // Only a wizard-saved GitHub App login without a valid registered platform-shared App is legacy/unlinked.
    const legacyUnlinked = source === 'wizard' && appType === 'github_app' && !linkedAccount;
    const oauthApps = await this.oauthApps(), oauthClientId = source === 'wizard' ? configuredOAuthClientId(config) : '';
    const selectedOAuthApp = oauthClientId ? oauthApps.find(app => app.client_id === oauthClientId) : undefined;
    return {
      enabled: config.enabled,
      client_id: config.client_id,
      secret_configured: !!config.client_secret,
      origin,
      origin_source: verifiedOrigin(this.store) ? 'public_address' : this.options.defaultOrigin ? 'deployment' : 'local',
      callback_url: origin ? origin + loginCallbackPath : '',
      // A configuration saved for another address (such as a former separate console domain) still has that callback at GitHub.
      ...(saved && saved !== origin ? { previous_callback_url: saved + loginCallbackPath } : {}),
      account_id: linkedAccount ? linkedAccount.id : null,
      account: linkedAccount,
      available_apps: availableApps,
      oauth_app_id: selectedOAuthApp?.id ?? null,
      oauth_apps: oauthApps.map(app => oauthAppView(this.store, app, app === selectedOAuthApp)),
      application_type: appType,
      legacy_unlinked: legacyUnlinked,
      migration_required: config.enabled && legacyUnlinked,
      source,
    };
  }
  async update(user: Actor, input: Json, requestOrigin: string): Promise<Json> {
    superAdmin(user);
    fields(input, ['enabled', 'application_type', 'account_id', 'oauth_app_id', 'client_id', 'client_secret', 'revoke_secret']);
    if (typeof input.enabled !== 'boolean' || input.revoke_secret !== undefined && typeof input.revoke_secret !== 'boolean') {
      return fail(400, 'invalid_github_login_configuration');
    }
    if (input.application_type !== undefined && input.application_type !== 'oauth_app' && input.application_type !== 'github_app') {
      return fail(400, 'invalid_github_login_configuration');
    }
    if (input.oauth_app_id !== undefined && input.oauth_app_id !== null && typeof input.oauth_app_id !== 'string') {
      return fail(400, 'invalid_github_login_configuration');
    }
    const secretInput = suppliedSecret(input.client_secret);
    if (input.revoke_secret && secretInput) return fail(400, 'conflicting_credentials');

    const { config: old, source } = this.configuration(requestOrigin);
    const oldType = this.applicationType(old);

    const hasAccountIdInput = input.account_id !== undefined && input.account_id !== null && input.account_id !== '';
    const oauthAppId = typeof input.oauth_app_id === 'string' ? input.oauth_app_id.trim() : '';
    let nextType: GitHubLoginApplicationType;
    if (input.application_type !== undefined) {
      nextType = input.application_type;
    } else if (hasAccountIdInput) {
      nextType = 'github_app';
    } else if (oauthAppId || input.client_id !== undefined) {
      nextType = 'oauth_app';
    } else if (source === 'wizard' || source === 'deployment') {
      nextType = oldType;
    } else {
      nextType = 'oauth_app';
    }

    if (nextType === 'oauth_app' && hasAccountIdInput || nextType === 'github_app' && oauthAppId) {
      return fail(400, 'invalid_github_login_configuration');
    }

    // Collect known oauth_client_ids of registered GitHub Apps to enforce clear separation and prevent mis-pairing.
    const clientIdOwner = await this.githubAppClientIds();
    if (nextType === 'oauth_app') return this.saveOAuthLogin(user, input, old, oldType, source, secretInput, clientIdOwner, requestOrigin);

    // GitHub App mode: the login uses a registered platform-shared App's OAuth credentials, or ones supplied for it here.
    let id = '';
    let secret = '';
    let accountId: string | null = null;
    let secretRevoked = false;
    let requestedAccountId: string | null = null;
    if (input.account_id === undefined) {
      requestedAccountId = oldType === 'github_app' && old.account_id ? String(old.account_id) : null;
    } else if (input.account_id === null || input.account_id === '') {
      requestedAccountId = null;
    } else if (typeof input.account_id === 'string') {
      requestedAccountId = input.account_id.trim() || null;
    } else {
      return fail(400, 'invalid_github_login_configuration');
    }
    if (input.enabled && !requestedAccountId) return fail(400, 'github_login_account_required');

    const account = requestedAccountId
      ? (await this.store.pg.sql`SELECT * FROM accounts WHERE id = ${requestedAccountId} AND type = 'github_app'`)[0]
      : undefined;
    if (requestedAccountId && !account) {
      if (input.enabled) return fail(404, 'github_app_not_found');
      // Allowing explicit disable on a legacy config whose account no longer exists.
      requestedAccountId = null;
    }
    if (account?.scope_owner_id) return fail(409, 'org_scoped_app_not_allowed');

    const accountSecrets: Json = account ? this.store.secrets.open(String(account.credentials), `account:${account.id}`) : {};
    if (input.enabled && account && !accountSecrets.private_key) return fail(409, 'github_credentials_missing');

    accountId = account ? String(account.id) : null;
    const accountClientId = typeof accountSecrets.oauth_client_id === 'string' ? accountSecrets.oauth_client_id.trim() : '';
    const accountClientSecret = typeof accountSecrets.oauth_client_secret === 'string' ? accountSecrets.oauth_client_secret.trim() : '';
    const sameApp = Boolean(accountId && oldType === 'github_app' && old.account_id === accountId);

    let suppliedClientId: string | undefined;
    if (input.client_id !== undefined) {
      if (typeof input.client_id !== 'string') return fail(400, 'invalid_github_client_id');
      suppliedClientId = input.client_id.trim();
    }
    if (accountClientId) {
      if (suppliedClientId && suppliedClientId !== accountClientId) return fail(400, 'github_login_client_id_mismatch');
      id = accountClientId;
    } else {
      id = suppliedClientId !== undefined ? suppliedClientId : (sameApp ? old.client_id : '');
    }
    if (id && !/^[a-zA-Z0-9._-]{1,200}$/.test(id)) return fail(400, 'invalid_github_client_id');
    if (input.enabled && id) {
      if (/^Ov/.test(id)) return fail(400, 'github_login_github_app_client_id_invalid');
      const matchedOwner = clientIdOwner.get(id);
      if (matchedOwner && matchedOwner !== accountId) return fail(400, 'github_login_client_id_mismatch');
    }

    if (input.revoke_secret) {
      secret = '';
      secretRevoked = true;
    } else if (secretInput) {
      secret = secretInput;
      secretRevoked = false;
    } else if (sameApp && id && id === old.client_id && old.client_secret) {
      secret = old.client_secret;
      secretRevoked = false;
    } else if (accountClientSecret && id && id === accountClientId && !(sameApp && old.secret_revoked)) {
      secret = accountClientSecret;
      secretRevoked = false;
    } else {
      secret = '';
      secretRevoked = Boolean(sameApp && old.secret_revoked);
    }

    if (input.enabled && (!id || !secret)) return fail(400, !id ? 'github_client_id_required' : 'github_login_secret_required');

    // GitHub login needs an HTTPS (or loopback) callback; saving a disabled configuration never fails on the address.
    const callback = this.entry || requestOrigin;
    const config: Configuration = {
      enabled: input.enabled,
      client_id: id,
      client_secret: secret,
      account_id: accountId,
      application_type: 'github_app',
      admin_origin: input.enabled ? loginOrigin(callback) : usableOrigin(callback) || this.savedOrigin || '',
      ...(secretRevoked ? { secret_revoked: true } : {}),
    };

    const credentialsChanged =
      old.client_id !== id
      || oldType !== 'github_app'
      || (old.account_id || null) !== (config.account_id || null)
      || !config.enabled;
    await saveConfiguration(this.store, config, user.id, credentialsChanged);
    this.store.auditCommitted(user.id, config.enabled ? 'github_login.configured' : 'github_login.disabled', config.account_id || 'system');
    return this.view(requestOrigin);
  }
  /**
   * OAuth App mode: the login signs in with a registered OAuth App, chosen by `oauth_app_id`. A Client ID instead (the form
   * before the list) picks the registered App with that ID, or registers it under its ID as the name; a pasted secret
   * becomes that App's secret. The list and the configuration change in one transaction, so switching away never loses
   * an App's credentials. A save naming neither keeps the login's current App; one the deployment's environment supplies
   * stays out of the list, since the deployment, not the console, owns it.
   */
  private async saveOAuthLogin(user: Actor, input: Json, old: Configuration, oldType: GitHubLoginApplicationType, source: string,
    secretInput: string, githubApps: Map<string, string>, requestOrigin: string): Promise<Json> {
    const oauthAppId = typeof input.oauth_app_id === 'string' ? input.oauth_app_id.trim() : '';
    if (input.client_id !== undefined && typeof input.client_id !== 'string') return fail(400, 'invalid_github_client_id');
    const clientIdInput = typeof input.client_id === 'string' ? input.client_id.trim() : undefined;
    const callback = this.entry || requestOrigin;
    const enabled = input.enabled as boolean;
    await this.store.pg.transaction(async sql => {
      const { apps } = await lockLoginState(this.store, sql);
      let app: OAuthAppRecord | undefined, id: string;
      if (oauthAppId) {
        app = apps.find(item => item.id === oauthAppId);
        if (!app) return fail(404, 'github_login_oauth_app_not_found');
        if (clientIdInput && clientIdInput !== app.client_id) return fail(400, 'github_login_client_id_mismatch');
        id = app.client_id;
      } else {
        id = clientIdInput ?? (oldType === 'oauth_app' ? old.client_id : '');
        app = id ? apps.find(item => item.client_id === id) : undefined;
      }
      const fromEnvironment = !oauthAppId && clientIdInput === undefined && Boolean(id) && !app
        && (source === 'deployment' || Boolean(old.from_environment));
      // A registered App was checked when it joined the list; one this save would register, or an enabled login, is checked now.
      if (id && (enabled || !app && !fromEnvironment)) assertOAuthAppClientId(id, githubApps);
      const secret = input.revoke_secret ? ''
        : secretInput || app?.client_secret || (oldType === 'oauth_app' && id && id === old.client_id ? old.client_secret : '');
      if (enabled && (!id || !secret)) return fail(400, !id ? 'github_client_id_required' : 'github_login_secret_required');
      // GitHub login needs an HTTPS (or loopback) callback; saving a disabled configuration never fails on the address.
      const config: Configuration = {
        enabled, client_id: id, client_secret: secret, account_id: null, application_type: 'oauth_app',
        admin_origin: enabled ? loginOrigin(callback) : usableOrigin(callback) || this.savedOrigin || '',
        ...(input.revoke_secret ? { secret_revoked: true } : {}),
        ...(fromEnvironment ? { from_environment: true } : {}),
      };
      // The list keeps every OAuth App a login chose, with the secret it was last saved with (none once revoked).
      const now = new Date().toISOString();
      if (id && !app && !fromEnvironment) {
        if (apps.length >= maxOAuthApps) return fail(409, 'github_login_oauth_app_limit');
        await saveOAuthApps(this.store, [...apps, { id: newOAuthAppId(), name: id, client_id: id, client_secret: secret,
          created_at: now, created_by: user.id, updated_at: now, updated_by: user.id }], user.id);
      } else if (app && app.client_secret !== secret) {
        Object.assign(app, { client_secret: secret, updated_at: now, updated_by: user.id });
        await saveOAuthApps(this.store, apps, user.id);
      }
      // Choosing the App already in use again keeps its GitHub sessions, as saving the same Client ID always has.
      await saveConfiguration(this.store, config, user.id, old.client_id !== id || oldType !== 'oauth_app' || !enabled);
    });
    this.store.auditCommitted(user.id, enabled ? 'github_login.configured' : 'github_login.disabled', 'system');
    return this.view(requestOrigin);
  }
  /** The registered OAuth Apps; an App the saved configuration names joins the list the first time it is read. */
  private async oauthApps(): Promise<OAuthAppRecord[]> {
    const apps = readOAuthApps(this.store);
    if (!unregisteredOAuthClientId(this.stored()?.config, apps)) return apps;
    // A failure only defers it: the list reads without the App, and the next read tries again.
    try { await this.store.pg.transaction(sql => lockLoginState(this.store, sql)); }
    catch (error) { console.error(`[github-login] registering the saved login OAuth App failed: ${error instanceof Error ? error.message : String(error)}`); }
    return readOAuthApps(this.store);
  }
  /** The OAuth Client IDs registered GitHub Apps recorded, with the account of each. */
  private async githubAppClientIds(): Promise<Map<string, string>> {
    const owners = new Map<string, string>();
    for (const row of await this.store.pg.sql`SELECT id, credentials FROM accounts WHERE type = 'github_app'`) {
      const oauthId = this.store.secrets.open(String(row.credentials), `account:${row.id}`).oauth_client_id;
      if (typeof oauthId === 'string' && oauthId.trim()) owners.set(oauthId.trim(), String(row.id));
    }
    return owners;
  }
  /**
   * Registers a login-only OAuth App the administrator created on GitHub; GitHub has no API that creates one. It does
   * not change the login: choosing it is a separate save.
   */
  async addOAuthApp(user: Actor, input: Json, requestOrigin: string): Promise<Json> {
    superAdmin(user);
    fields(input, ['name', 'client_id', 'client_secret']);
    const name = oauthAppName(input.name), secret = suppliedSecret(input.client_secret);
    if (typeof input.client_id !== 'string') return fail(400, 'invalid_github_client_id');
    const clientId = input.client_id.trim();
    if (!clientId) return fail(400, 'github_client_id_required');
    assertOAuthAppClientId(clientId, await this.githubAppClientIds());
    if (!secret) return fail(400, 'github_login_secret_required');
    const now = new Date().toISOString(), id = newOAuthAppId();
    await this.store.pg.transaction(async sql => {
      const { apps } = await lockLoginState(this.store, sql);
      if (apps.some(app => app.client_id === clientId)) return fail(409, 'github_login_oauth_app_exists');
      if (apps.length >= maxOAuthApps) return fail(409, 'github_login_oauth_app_limit');
      await saveOAuthApps(this.store, [...apps, { id, name, client_id: clientId, client_secret: secret,
        created_at: now, created_by: user.id, updated_at: now, updated_by: user.id }], user.id);
    });
    this.store.auditCommitted(user.id, 'github_login.oauth_app_added', id);
    return { oauth_app_id: id, github_login: await this.view(requestOrigin) };
  }
  /** Renames a registered OAuth App or replaces its secret; a new secret of the App the login uses reaches the login too. */
  async updateOAuthApp(user: Actor, id: string, input: Json, requestOrigin: string): Promise<Json> {
    superAdmin(user);
    fields(input, ['name', 'client_secret']);
    const name = input.name === undefined ? undefined : oauthAppName(input.name), secret = suppliedSecret(input.client_secret);
    if (name === undefined && !secret) return fail(400, 'invalid_github_login_oauth_app');
    await this.store.pg.transaction(async sql => {
      const { config, apps } = await lockLoginState(this.store, sql);
      const app = apps.find(item => item.id === id);
      if (!app) return fail(404, 'github_login_oauth_app_not_found');
      Object.assign(app, { ...(name === undefined ? {} : { name }), ...(secret ? { client_secret: secret } : {}),
        updated_at: new Date().toISOString(), updated_by: user.id });
      await saveOAuthApps(this.store, apps, user.id);
      if (secret && config && configuredOAuthClientId(config) === app.client_id && config.client_secret !== secret) {
        // The Client ID stays, so GitHub sessions stay; sign-ins in flight under the old secret fail the fence.
        const { secret_revoked: _revoked, from_environment: _copied, ...rest } = config;
        await saveConfiguration(this.store, { ...rest, account_id: null, client_secret: secret }, user.id, !config.enabled);
      }
    });
    this.store.auditCommitted(user.id, 'github_login.oauth_app_updated', id);
    return { github_login: await this.view(requestOrigin) };
  }
  /** Deletes a registered OAuth App. The App an enabled login uses cannot go: switch the login or disable it first. */
  async deleteOAuthApp(user: Actor, id: string, requestOrigin: string): Promise<Json> {
    superAdmin(user);
    await this.store.pg.transaction(async sql => {
      const { config, apps } = await lockLoginState(this.store, sql);
      const app = apps.find(item => item.id === id);
      if (!app) return fail(404, 'github_login_oauth_app_not_found');
      const named = Boolean(config && configuredOAuthClientId(config) === app.client_id);
      if (named && config!.enabled) return fail(409, 'github_login_oauth_app_in_use');
      await saveOAuthApps(this.store, apps.filter(item => item.id !== id), user.id);
      // A disabled login that named it forgets its credentials as well; it has no sign-in to fence (detachGithubLoginAccount).
      if (named) await this.store.settings.set(key, this.store.secrets.seal({ ...config!, client_id: '', client_secret: '' }, key), user.id);
    });
    this.store.auditCommitted(user.id, 'github_login.oauth_app_deleted', id);
    return { github_login: await this.view(requestOrigin) };
  }
}
