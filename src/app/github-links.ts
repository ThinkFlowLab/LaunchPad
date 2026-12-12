import type { Row, Store } from '../storage/database.js';
import { accountActorSummary, type ActorSummary } from '../github/mentions.js';
import { onboardingObject } from '../onboarding/settings.js';
import { ownerNames } from './account-scope.js';

interface GithubApp {
  slug?: unknown;
  html_url?: unknown;
  owner?: { login?: unknown; type?: unknown } | null;
}

export function githubOrigin(value: unknown): string {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' ? url.origin : 'https://github.com';
  } catch {
    return 'https://github.com';
  }
}

export function appSettingsUrl(app: GithubApp): string {
  const slug = encodeURIComponent(String(app.slug || '')), origin = githubOrigin(app.html_url);
  return app.owner?.type === 'Organization'
    ? `${origin}/organizations/${encodeURIComponent(String(app.owner.login))}/settings/apps/${slug}`
    : `${origin}/settings/apps/${slug}`;
}

export function installationSettingsUrl(app: { html_url?: unknown }, target: { type?: unknown; login?: unknown }, installationId: unknown): string {
  const id = String(installationId || '');
  if (!/^[1-9]\d*$/.test(id)) return '';
  const origin = githubOrigin(app.html_url), login = encodeURIComponent(String(target.login || ''));
  if (target.type === 'Organization' && login) return `${origin}/organizations/${login}/settings/installations/${id}`;
  if (target.type === 'User') return `${origin}/settings/installations/${id}`;
  return '';
}

/** Remembers where an App account's settings live on GitHub (a PostgreSQL platform setting per account). */
export async function rememberAppSettings(store: Store, accountId: string, app: GithubApp): Promise<void> {
  const slug = typeof app.slug === 'string' && app.slug.trim() ? app.slug.trim() : '';
  const login = typeof app.owner?.login === 'string' && app.owner.login.trim() ? app.owner.login.trim() : '';
  const type = app.owner?.type;
  if (!slug || !login || !['Organization', 'User'].includes(String(type))) return;
  const value = { slug, html_url: String(app.html_url || ''), owner: { login, type: String(type) } };
  const saved = store.settings.get(`github_app.settings:${accountId}`);
  // Most syncs find the same App again; the snapshot spares them a write.
  if (JSON.stringify(saved) === JSON.stringify(value)) return;
  await store.settings.set(`github_app.settings:${accountId}`, value);
}

const savedObject = (value: unknown): any => value && typeof value === 'object' && !Array.isArray(value) ? value : null;

/**
 * The settings page of a GitHub App account on GitHub, or ''. `actor` is the account's actor summary when the caller
 * already read it for a list of accounts (accountActorSummaries); otherwise it is read here.
 */
export async function accountAppSettingsUrl(store: Store, row: Row, actor?: ActorSummary): Promise<string> {
  if (String(row.type || '') !== 'github_app') return '';
  const id = String(row.id || ''), slug = (actor ?? await accountActorSummary(store, id, 'github_app')).app_slug;
  if (!slug) return '';
  const cached = savedObject(store.settings.get(`github_app.settings:${id}`));
  if (cached?.slug === slug && cached.owner?.login && ['Organization', 'User'].includes(cached.owner?.type))
    return appSettingsUrl(cached);
  const onboarding = onboardingObject(store, 'app') as any;
  if (String(onboarding?.account_id || '') === id && onboarding.slug === slug && onboarding.owner && ['Organization', 'User'].includes(onboarding.owner_type)) {
    return appSettingsUrl({ slug, html_url: onboarding.settings_url, owner: { login: onboarding.owner, type: onboarding.owner_type } });
  }
  const scopeOwnerId = row.scope_owner_id ? String(row.scope_owner_id) : null;
  if (!scopeOwnerId) return '';
  const [[installation], names] = await Promise.all([
    store.pg.sql`SELECT github_host FROM github_installations WHERE account_id = ${id} ORDER BY updated_at DESC LIMIT 1`,
    ownerNames(store, [scopeOwnerId]),
  ]);
  const owner = names.get(scopeOwnerId);
  return appSettingsUrl({
    slug,
    html_url: `https://${String(installation?.github_host || 'github.com')}`,
    owner: { login: owner?.login ?? null, type: owner?.type ?? 'Organization' },
  });
}

export async function accountAppPermissionsUrl(store: Store, row: Row, actor?: ActorSummary): Promise<string> {
  const url = await accountAppSettingsUrl(store, row, actor);
  return url ? url + '/permissions' : '';
}
