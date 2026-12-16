import { installationSyncs } from '../installations/mirror.js';
import type { Row, Store } from '../storage/database.js';
import type { Actor } from './auth.js';
import { fail, fields, HttpError, randomId, text, type Json } from '../core/security.js';
import { appJwt } from '../github/client.js';
import { anonymousBucket, appBucket, type Bucket } from '../github/rate-limits.js';
import { storeGithubGateway } from '../github/gateway.js';
import { accountRow, createAccount, deleteAccount, recordAccountActor, scopedAccountCount, updateAccount, updateEndpointSecret } from './accounts.js';
import { numericId } from '../installations/archive.js';
import { accountInstallUrl } from '../onboarding/installation-target.js';
import { githubAppInstallUrl } from '../github/app-install-url.js';
import type { Onboarding } from '../onboarding/service.js';
import type { InstallationSync } from './installations.js';
import type { InstallationSetup } from '../installations/setup.js';
import { accountViews, credential } from './management.js';
import { oldShape } from '../db/old-sql.js';
import {
  migrateOrganizationProjects,
  organizationManagedProjects,
  organizationMigrationTargets,
  type AccountSwitchRuntime,
} from './account-switch.js';
import {
  deleteAccountRecord,
  manageableTrustedOrganizations,
  MAX_ORG_GITHUB_APPS,
  orgGithubAppCount,
  requireTrustedOrgAppAccess,
} from './account-scope.js';

export interface OrgGithubAppsOptions {
  onboarding: Onboarding;
  sync?: InstallationSync;
  installationSetup?: InstallationSetup;
  githubUrl?: string;
  fetcher?: typeof fetch;
  runtime?: AccountSwitchRuntime;
  identitySessionRef?: () => string | null;
  onSynced?: (accountId: string) => void;
}

function publicOriginFromOnboarding(onboarding: Onboarding): string | null {
  const origin = onboarding.saved('public')?.origin;
  return typeof origin === 'string' && origin.startsWith('https://') ? origin : null;
}

/** The organization's view of its Apps: accountViews with each one's install link, webhook URLs and last sync. */
async function orgAccountViews(store: Store, rows: Row[], publicOrigin: string | null): Promise<Json[]> {
  if (!rows.length) return [];
  const [views, syncs] = await Promise.all([accountViews(store, rows),
    installationSyncs(store.pg.sql, rows.length === 1 ? String(rows[0]!.id) : undefined)]);
  return rows.map((row, index) => orgAccountView(row, views[index]!, syncs.find(sync => sync.account_id === row.id), publicOrigin));
}
const orgAccountViewOf = async (store: Store, row: Row, publicOrigin: string | null) => (await orgAccountViews(store, [row], publicOrigin))[0]!;
function orgAccountView(row: Row, base: Json, sync: Row | undefined, publicOrigin: string | null): Json {
  const slug = typeof base.app_slug === 'string' && base.app_slug ? base.app_slug : null;
  const scopeOwnerId = row.scope_owner_id ? String(row.scope_owner_id) : null;
  const installUrl = slug
    ? (scopeOwnerId && /^\d+$/.test(scopeOwnerId)
      ? accountInstallUrl(slug, Number(scopeOwnerId))
      : githubAppInstallUrl(slug))
    : null;
  const endpoints = Array.isArray(base.endpoints)
    ? (base.endpoints as Json[]).map(ep => ({
      ...ep,
      webhook_url: publicOrigin && typeof ep.webhook_path === 'string' ? publicOrigin + ep.webhook_path : null,
    }))
    : [];
  return {
    ...base,
    endpoints,
    install_url: installUrl,
    sync: sync
      ? {
        synced_at: sync.synced_at ? String(sync.synced_at) : null,
        error: sync.error ? String(sync.error) : null,
        repositories: sync.repositories == null ? null : Number(sync.repositories),
      }
      : null,
  };
}

/** Verifies an existing GitHub App's credentials against `GET /app` and enforces `app.owner.id === expectedOwnerId`. */
async function verifyOrgAppOwnership(
  store: Store,
  appId: string,
  privateKey: string,
  expectedOwnerId: string,
  githubUrl: string,
  fetcher: typeof fetch,
  bucket: Bucket = anonymousBucket(),
): Promise<{ slug: string; name: string; owner_login: string | null }> {
  let jwt: string;
  try {
    jwt = appJwt(appId, privateKey);
  } catch {
    return fail(400, 'invalid_rsa_private_key');
  }
  let app: any;
  try {
    const { response } = await storeGithubGateway(store).request({
      apiUrl: githubUrl,
      method: 'GET',
      path: '/app',
      token: jwt,
      bucket,
      timeoutMs: 15_000,
      fetcher,
    });
    if (!response.ok) throw new Error('github_http_' + response.status);
    app = await response.json();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return fail(502, 'github_app_check_failed');
  }
  if (!app || String(app.id) !== appId || typeof app.slug !== 'string' || !app.slug.trim()) {
    return fail(502, 'github_app_check_failed');
  }
  const actualOwnerId = numericId(app.owner?.id);
  if (!actualOwnerId || actualOwnerId !== expectedOwnerId) {
    throw Object.assign(new HttpError(403, 'app_owner_mismatch'), {
      detail: '该 GitHub App 的归属组织与当前受信任组织不一致，拒绝接入。',
    });
  }
  return {
    slug: app.slug.trim(),
    name: typeof app.name === 'string' && app.name.trim() ? app.name.trim() : app.slug.trim(),
    owner_login: typeof app.owner?.login === 'string' && app.owner.login.trim() ? app.owner.login.trim() : null,
  };
}

async function loadOwnedOrgAccount(store: Store, user: Actor, id: string): Promise<Row> {
  const row = await accountRow(store, id);
  if (!row) return fail(404, 'account_not_found');
  if (!row.scope_owner_id || row.type !== 'github_app') return fail(403, 'org_github_app_forbidden');
  await requireTrustedOrgAppAccess(store, user, String(row.scope_owner_id), { requireTrusted: true });
  return row;
}

/**
 * Self-service API for trusted organization administrators to create, inspect, sync, rotate credentials,
 * batch-migrate managed projects within their organization, and delete organization-exclusive GitHub Apps.
 * Platform-shared accounts (`scope_owner_id IS NULL`) and other organizations' accounts are strictly inaccessible.
 */
export async function orgGithubAppsApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
  consoleOrigin: string,
  options: OrgGithubAppsOptions,
): Promise<Json | undefined> {
  const path = url.pathname;
  if (path !== '/api/org-github-apps' && !path.startsWith('/api/org-github-apps/')) return undefined;
  const publicOrigin = publicOriginFromOnboarding(options.onboarding);
  const githubUrl = options.githubUrl || options.onboarding.options.githubUrl || 'https://api.github.com';
  const fetcher = options.fetcher || options.onboarding.options.fetcher || fetch;

  if (path === '/api/org-github-apps' && method === 'GET') {
    const organizations = await manageableTrustedOrganizations(store, user);
    const ownerIds = organizations.map(o => o.owner_id);
    const rows = ownerIds.length ? oldShape(await store.pg.sql`SELECT id, name, type, app_id, credentials, created_at, scope_owner_id, created_by
      FROM accounts WHERE type='github_app' AND scope_owner_id = ANY(${ownerIds}::text[]) ORDER BY created_at, id COLLATE "C"`) as Row[] : [];
    const views = await orgAccountViews(store, rows, publicOrigin);
    const orgProjectsByOwner: Record<string, Json[]> = {};
    const orgTargetsByOwner: Record<string, Json[]> = {};
    // A handful of reads per organization; a person manages few organizations.
    await Promise.all(organizations.map(async org => {
      const projects = await organizationManagedProjects(store, user, org.owner_id);
      orgProjectsByOwner[org.owner_id] = projects;
      orgTargetsByOwner[org.owner_id] = await organizationMigrationTargets(store, org.owner_id, projects);
    }));
    return {
      can_manage: organizations.length > 0,
      public_origin_configured: Boolean(publicOrigin),
      public_origin: publicOrigin,
      limit_per_organization: MAX_ORG_GITHUB_APPS,
      organizations,
      accounts: views,
      org_projects: orgProjectsByOwner,
      org_migration_targets: orgTargetsByOwner,
    };
  }

  if (path === '/api/org-github-apps/manifest' && method === 'POST') {
    return options.onboarding.prepareOrgManifest(user, input, consoleOrigin);
  }

  // Optional manual registration of an existing organization-owned GitHub App after live `/app` owner verification.
  if (path === '/api/org-github-apps' && method === 'POST') {
    fields(input, ['owner_id', 'name', 'app_id', 'private_key', 'webhook_secret']);
    const ownerId = text(input.owner_id, 64);
    await requireTrustedOrgAppAccess(store, user, ownerId, { requireTrusted: true });
    if (await orgGithubAppCount(store, ownerId) >= MAX_ORG_GITHUB_APPS) {
      return fail(409, 'org_github_app_limit_reached');
    }
    const appId = text(input.app_id, 64);
    if (!/^[1-9]\d*$/.test(appId)) return fail(400, 'invalid_app_id');
    const privateKey = credential('github_app', input.private_key);
    const webhookSecret = text(input.webhook_secret, 32768);
    const requestedName = input.name === undefined ? '' : text(input.name, 100);
    const verified = await verifyOrgAppOwnership(store, appId, privateKey, ownerId, githubUrl, fetcher);
    const id = randomId(), endpoint = randomId();
    // The organization's Apps are counted against its limit in the transaction that adds this one.
    await createAccount(store, { id, name: requestedName || verified.name, type: 'github_app', app_id: appId,
      credentials: store.secrets.seal({ private_key: privateKey }, `account:${id}`), scope_owner_id: ownerId, created_by: user.id },
    [{ id: endpoint, secret: store.secrets.seal({ value: webhookSecret }, `endpoint:${endpoint}`) }], async sql => {
      await requireTrustedOrgAppAccess(store, user, ownerId, { requireTrusted: true });
      if (await scopedAccountCount(sql, ownerId) >= MAX_ORG_GITHUB_APPS) fail(409, 'org_github_app_limit_reached');
    });
    try {
      await recordAccountActor(store, id, `${verified.slug}[bot]`);
      store.audit(user.id, 'org_github_app.created', id);
    } catch (error) {
      // Nothing refers to the new App yet: take it back, so a failed registration leaves no account behind.
      await deleteAccount(store, id, () => {}).catch(() => {});
      throw error;
    }
    return { account: await orgAccountViewOf(store, (await accountRow(store, id))!, publicOrigin) };
  }

  const orgMigrate = /^\/api\/org-github-apps\/organizations\/([1-9]\d*)\/migrate-projects$/.exec(path);
  if (orgMigrate) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    return migrateOrganizationProjects(store, user, orgMigrate[1]!, input, options.runtime);
  }

  const orgProjects = /^\/api\/org-github-apps\/organizations\/([1-9]\d*)\/projects$/.exec(path);
  if (orgProjects) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    const ownerId = orgProjects[1]!;
    await requireTrustedOrgAppAccess(store, user, ownerId, { requireTrusted: true });
    const projects = await organizationManagedProjects(store, user, ownerId);
    return {
      owner_id: ownerId,
      projects,
      migration_targets: await organizationMigrationTargets(store, ownerId, projects),
    };
  }

  const parts = path.split('/');
  const id = parts[3] || '';
  if (!id) return fail(404, 'not_found');

  const row = await loadOwnedOrgAccount(store, user, id);
  const ownerId = String(row.scope_owner_id);

  if (path === `/api/org-github-apps/${id}` && method === 'GET') {
    const projects = await organizationManagedProjects(store, user, ownerId, id);
    const totalProjects = store.directory.projects().filter(project => project.account_id === id).length;
    return {
      account: await orgAccountViewOf(store, row, publicOrigin),
      projects,
      total_project_count: totalProjects,
      migration_targets: await organizationMigrationTargets(store, ownerId, projects, id),
    };
  }

  if (path === `/api/org-github-apps/${id}` && method === 'PATCH') {
    fields(input, ['name', 'private_key']);
    const replaced = input.private_key !== undefined && !(typeof input.private_key === 'string' && !input.private_key.trim())
      ? credential('github_app', input.private_key) : undefined;
    const name = input.name === undefined ? undefined : text(input.name, 100);
    // The other sealed fields are merged from the value as it is when the row is locked.
    const updated = await updateAccount(store, id, current => ({ name,
      credentials: replaced === undefined ? undefined : store.secrets.seal({ ...store.secrets.open(current.credentials, `account:${id}`), private_key: replaced }, `account:${id}`) }));
    if (!updated) return fail(404, 'account_not_found');
    store.audit(user.id, 'org_github_app.updated', id);
    return { account: await orgAccountViewOf(store, (await accountRow(store, id))!, publicOrigin) };
  }

  if (path === `/api/org-github-apps/${id}` && method === 'DELETE') {
    fields(input, ['confirm']);
    if (input.confirm !== true) fail(400, 'confirmation_required');
    return deleteAccountRecord(store, user.id, id, 'org_github_app.deleted');
  }

  if (path === `/api/org-github-apps/${id}/credentials/revoke` && method === 'POST') {
    fields(input, []);
    if (!await updateAccount(store, id, () => ({ credentials: store.secrets.seal({}, `account:${id}`) }))) return fail(404, 'account_not_found');
    store.audit(user.id, 'org_github_app.credentials_revoked', id);
    return { revoked: true };
  }

  const endpointMatch = /^\/api\/org-github-apps\/([^/]+)\/endpoints\/([^/]+)$/.exec(path);
  if (endpointMatch && method === 'PATCH') {
    const endpointId = endpointMatch[2]!;
    fields(input, ['webhook_secret', 'revoke']);
    if (!(await store.pg.sql`SELECT 1 FROM endpoints WHERE id = ${endpointId} AND account_id = ${id}`).length) {
      return fail(404, 'endpoint_not_found');
    }
    if (input.revoke !== undefined && input.revoke !== true) fail(400, 'invalid_revoke');
    if (input.revoke === true && input.webhook_secret) fail(400, 'conflicting_credentials');
    const value = input.revoke === true
      ? ''
      : typeof input.webhook_secret === 'string' && !input.webhook_secret.trim()
        ? null
        : text(input.webhook_secret, 32768);
    if (value !== null && !await updateEndpointSecret(store, id, endpointId, store.secrets.seal({ value }, `endpoint:${endpointId}`))) return fail(404, 'endpoint_not_found');
    store.audit(user.id, 'org_github_app.endpoint_updated', endpointId);
    return { ok: true };
  }

  if (path === `/api/org-github-apps/${id}/sync` && method === 'POST') {
    fields(input, []);
    if (!options.sync) return fail(503, 'sync_not_configured');
    const result = await options.sync.sync(id);
    try { options.onSynced?.(id); } catch {}
    return {
      result,
      account: await orgAccountViewOf(store, (await accountRow(store, id))!, publicOrigin),
    };
  }

  if (path === `/api/org-github-apps/${id}/permissions` && method === 'GET') {
    if (!options.sync) return fail(503, 'sync_not_configured');
    return options.sync.permissions(id);
  }

  if (path === `/api/org-github-apps/${id}/install-link` && method === 'POST') {
    fields(input, []);
    let view = await orgAccountViewOf(store, row, publicOrigin);
    let slug = typeof view.app_slug === 'string' && view.app_slug ? view.app_slug : null;
    if (!slug) {
      const secrets = store.secrets.open(row.credentials, `account:${id}`);
      if (!secrets.private_key) return fail(409, 'github_credentials_missing');
      const verified = await verifyOrgAppOwnership(store, String(row.app_id), String(secrets.private_key), ownerId, githubUrl, fetcher, appBucket(id));
      await recordAccountActor(store, id, `${verified.slug}[bot]`);
      slug = verified.slug;
      view = await orgAccountViewOf(store, row, publicOrigin);
    }
    const targetUrl = new URL(accountInstallUrl(slug, Number(ownerId)));
    if (options.installationSetup) {
      const intent = await options.installationSetup.begin(id, ownerId);
      const sessionRef = options.identitySessionRef?.();
      if (sessionRef) await options.installationSetup.bindIdentity(intent.state, sessionRef);
      targetUrl.searchParams.set('state', intent.state);
    }
    return { url: targetUrl.href, account: view };
  }

  if (path === `/api/org-github-apps/${id}/migrate-projects` && method === 'POST') {
    return migrateOrganizationProjects(store, user, ownerId, input, options.runtime, id);
  }

  return fail(404, 'not_found');
}
