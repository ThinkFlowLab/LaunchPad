import type { Store, Row } from '../storage/database.js';
import type { TransactionSql } from '../db/database.js';
import { HttpError, fail, type Json } from '../core/security.js';
import { appEvents, appJwt, appPermissions, missingEvents, missingPermissions } from '../github/client.js';
import { appBucket, installationBucket, observeAll, rateLimitOwner, rateLimitView, userBucket, type Bucket } from '../github/rate-limits.js';
import { GithubPacerBlockedError, GithubPacerDeferredError } from '../github/pacer.js';
import { GithubGatewayNetworkError, storeGithubGateway } from '../github/gateway.js';
import { dropUninstalledIntegrations } from '../projects/integrations.js';
import { accountRow, accountRows, lockAccount, recordAccountActor } from '../app/accounts.js';
import { appGaps } from '../app/access.js';
import { appSettingsUrl, rememberAppSettings } from '../app/github-links.js';
import { installationRef, accountRef, syncChannel } from './archive.js';
import { registerTenants } from '../identity/records.js';
import { renameRepositories } from '../projects/registry.js';
import { claimInstallationSync, commitInstallationProjection, finishInstallationSync, lockSyncClaim, renewSyncLeases, validateInstallation, type SyncClaim } from './projection.js';

// Installation scope: which repositories each account can see on GitHub. Seeing a repository never registers or
// enables it; an administrator starts it in the console, and can disable it again.
interface Installed { repository_id: string; installation_id: string | null; full_name: string; owner_id: string; owner_login: string; private: boolean; permissions: Json | null; events: string[] | null }
export type PermissionGap = ReturnType<typeof missingPermissions>;
// GitHub's answer, read just now, on whether an account still reaches a repository. 'gone': no access at all;
// 'limited': still reachable, with less than the bot needs; 'full': reachable with everything it needs.
export interface Access { state: 'gone' | 'limited' | 'full'; reason: string; missing: PermissionGap }
const gone = (reason: string): Access => ({ state: 'gone', reason, missing: [] });
const reachable = (missing: PermissionGap): Access => ({ state: missing.length ? 'limited' : 'full', reason: missing.length ? 'permissions_insufficient' : 'accessible', missing });
export const PERMISSIONS_FRESH_MS = 10 * 60_000;

const granted = (value: unknown): Json | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null;
// What the account was granted against what the bot needs; null while the grant has not been read. An App compares the
// installation's permissions with appPermissions. A bot account works through its own role, so anything below write is short.
// `value` is the grant, or its JSON text as an old SQLite column held it.
export function permissionGap(accountType: string, value: string | Json | null): PermissionGap | null {
  let grant: unknown; try { grant = typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; }
  if (!grant || typeof grant !== 'object') return null;
  if (accountType === 'github_app') return missingPermissions(grant);
  const role = grant as Record<string, unknown>;
  if (role.admin === true || role.maintain === true || role.push === true) return [];
  return [{ permission: 'repository_role', required: 'write', current: role.triage === true ? 'triage' : role.pull === true ? 'read' : null }];
}
function installed(repo: Json, installationId: string | null, permissions?: unknown, events?: unknown): Installed | null {
  const owner = repo.owner as Json | undefined;
  if (!/^[1-9]\d*$/.test(String(repo.id || '')) || !/^[\w.-]+\/[\w.-]+$/.test(String(repo.full_name || '')) || !/^[1-9]\d*$/.test(String(owner?.id || ''))) return null;
  return { repository_id: String(repo.id), installation_id: installationId, full_name: String(repo.full_name), owner_id: String(owner!.id),
    owner_login: String(owner!.login || ''), private: repo.private === true, permissions: granted(permissions),
    events: Array.isArray(events) ? events.map(String) : null };
}
// A listing without permissions (an event that does not carry them) keeps the grant read before. Hiding belongs to the
// repository (`repository_visibility`), so a listing never shows a hidden repository again.
async function upsert(store: Store, sql: TransactionSql, accountId: string, rows: Installed[], now: string): Promise<void> {
  // Owners become tenants here, in the transaction that lists their repositories (W1 §4.2).
  await registerTenants(store, sql, rows.map(r => ({ id: r.owner_id, name: r.owner_login || r.full_name.split('/')[0]! })));
  for (let start = 0; start < rows.length; start += 500) {
    const batch = rows.slice(start, start + 500).map(r => ({ account_id: accountId, repository_id: r.repository_id, installation_id: r.installation_id,
      full_name: r.full_name, owner_id: r.owner_id, owner_login: r.owner_login, private: r.private, installed: true, synced_at: now,
      permissions: r.permissions ? sql.json(r.permissions as never) : null, events: r.events ? sql.json(r.events as never) : null, permissions_at: r.permissions ? now : null }));
    await sql`INSERT INTO installed_repositories ${sql(batch as never, Object.keys(batch[0]!) as never)}
      ON CONFLICT (account_id, repository_id) DO UPDATE SET installation_id = excluded.installation_id, full_name = excluded.full_name,
        owner_id = excluded.owner_id, owner_login = excluded.owner_login, private = excluded.private, installed = true, synced_at = excluded.synced_at,
        permissions = coalesce(excluded.permissions, installed_repositories.permissions), events = coalesce(excluded.events, installed_repositories.events),
        permissions_at = CASE WHEN excluded.permissions IS NULL THEN installed_repositories.permissions_at ELSE excluded.permissions_at END`;
  }
}

/**
 * The repositories a bot account sees, from an installation event (a GitHub App's own events are archived instead, see
 * archiveInstallationEvent). Applied in PostgreSQL before the delivery's own transaction; returns whether a full sync
 * should follow.
 */
export async function recordInstallationEvent(store: Store, accountId: string, event: string, payload: Json): Promise<boolean> {
  if (event !== 'installation' && event !== 'installation_repositories') return false;
  const installation = payload.installation as Json | undefined, account = installation?.account as Json | undefined;
  const installationOwnerId = account?.id ? String(account.id) : null;
  const installationId = installation?.id ? String(installation.id) : null, now = new Date().toISOString();
  // The account's owner scope is read under its lock, so the listing follows the scope it has when the rows are written.
  return store.pg.transaction(async sql => {
    const locked = await lockAccount(sql, accountId);
    if (!locked) return true;
    const scopeOwnerId = locked.scope_owner_id ? String(locked.scope_owner_id) : null;
    if (scopeOwnerId && installationOwnerId !== scopeOwnerId) return false;
    // Repository items in these events carry no owner; it is the installation account. The installation object carries
    // what it currently grants, which applies to every repository it covers.
    const rows = (list: unknown) => (Array.isArray(list) ? list : [])
      .map(r => installed({ ...(r as Json), owner: account }, installationId, installation?.permissions, installation?.events))
      .filter((r): r is Installed => !!r && (!scopeOwnerId || r.owner_id === scopeOwnerId));
    const grant = granted(installation?.permissions);
    if (installationId && grant) await sql`UPDATE installed_repositories SET permissions = ${sql.json(grant as never)},
      events = coalesce(${Array.isArray(installation?.events) ? sql.json(installation.events as never) : null}::jsonb, events), permissions_at = ${now}
      WHERE account_id = ${accountId} AND installation_id = ${installationId}`;
    if (event === 'installation_repositories') {
      await upsert(store, sql, accountId, rows(payload.repositories_added), now);
      const removed = (Array.isArray(payload.repositories_removed) ? payload.repositories_removed : []).map(r => String((r as Json)?.id || ''));
      if (removed.length) await sql`UPDATE installed_repositories SET installed = false WHERE account_id = ${accountId} AND repository_id = ANY(${removed})`;
    } else if (['created', 'new_permissions_accepted', 'unsuspend'].includes(String(payload.action))) await upsert(store, sql, accountId, rows(payload.repositories), now);
    else if (['deleted', 'suspend'].includes(String(payload.action)) && installationId)
      await sql`UPDATE installed_repositories SET installed = false WHERE account_id = ${accountId} AND installation_id = ${installationId}`;
    await store.changes.changed('installed_repositories');
    return true;
  });
}

export class InstallationSync {
  private readonly running = new Map<string, Promise<Json>>();
  private readonly leases = new Map<string, SyncClaim>();
  private timer?: ReturnType<typeof setInterval>;
  private wake?: ReturnType<typeof setTimeout>;
  private unlisten?: () => Promise<void>;
  // The rate-limit window each credential in use counts against, so every response here updates it too.
  private readonly windows = new Map<string, Bucket>();
  onSynced?: (accountId: string) => void;
  constructor(readonly store: Store, readonly apiUrl = 'https://api.github.com') {}
  // A queued sync notifies `account_sync`, so the syncer claims it at once. A slow poll covers notifications lost while
  // the listening connection was down, and a timer wakes it when the earliest retry falls due.
  start(): void {
    if (this.timer) return;
    const drain = () => void this.drain().catch(error => console.error('[installations] sync queue check failed:', error));
    this.timer = setInterval(drain, 30_000); this.timer.unref();
    void this.store.notifications.listen(syncChannel, accountId => this.schedule(accountId), drain)
      .then(unlisten => { if (this.timer) this.unlisten = unlisten; else void unlisten(); }, error => console.error('[installations] sync queue listen failed:', error));
  }
  async close(): Promise<void> {
    clearInterval(this.timer); this.timer = undefined; clearTimeout(this.wake);
    await this.unlisten?.(); this.unlisten = undefined;
    await Promise.allSettled(this.running.values());
  }
  async drain(): Promise<void> {
    const due = await this.store.pg.sql`SELECT j.account_id FROM account_syncs j JOIN accounts a ON a.id = j.account_id
      WHERE (j.state IN ('pending', 'retry') AND j.next_attempt <= now()) OR (j.state = 'running' AND j.lease_until <= now())`;
    for (const job of due) this.schedule(String(job.account_id));
    // Setup round trips last 30 minutes; one left over for a day is removed here.
    await this.store.pg.sql`DELETE FROM installation_setup_states WHERE expires_at < now() - interval '1 day'`;
    const [next] = await this.store.pg.sql`SELECT extract(epoch FROM min(next_attempt) - now()) * 1000 AS ms FROM account_syncs
      WHERE state IN ('pending', 'retry') AND next_attempt > now()`;
    clearTimeout(this.wake);
    if (this.timer && next?.ms != null && Number(next.ms) < 30_000) {
      this.wake = setTimeout(() => void this.drain().catch(() => {}), Math.max(0, Number(next.ms)) + 10); this.wake.unref();
    }
  }
  private keep(token: string, bucket: Bucket): string { if (this.windows.size > 500) this.windows.clear(); if (token) this.windows.set(token, bucket); return token; }
  private appToken(account: Row, secrets: Json): string { return this.keep(appJwt(String(account.app_id), String(secrets.private_key)), appBucket(account.id)); }
  // A Token account's window is its GitHub user's, named by the login so the console can say whose it is. GET /user counts
  // against that window, so it is sent only while no login is stored; tasks read the user each hour and keep it current.
  private async userToken(account: Row, secrets: Json): Promise<string> {
    const stored = await rateLimitOwner(this.store, String(account.id));
    const token = this.keep(String(secrets.token), userBucket(account.id, stored));
    if (stored) {
      await recordAccountActor(this.store, String(account.id), String(stored));
      return token;
    }
    const user = await this.request('/user', token).catch(() => null);
    if (user?.login) {
      await recordAccountActor(this.store, String(account.id), String(user.login), user.id ? String(user.id) : '');
      return this.keep(token, userBucket(account.id, String(user.login)));
    }
    return token;
  }
  private installationToken(account: Row, installation: Json, access: Json): string {
    return this.keep(String(access.token || ''), installationBucket(account.id, String(installation.id), (installation.account as Json | undefined)?.login ? String((installation.account as Json).login) : null));
  }
  schedule(accountId: string): void { void this.store.pg.outside(() => this.sync(accountId)).catch(() => {}); }
  async syncAll(): Promise<Json[]> {
    const results: Json[] = [];
    for (const account of await accountRows(this.store))
      results.push(await this.sync(account.id).catch(error => ({ account_id: account.id, error: (error as Error).message })));
    return results;
  }
  sync(accountId: string): Promise<Json> {
    const current = this.running.get(accountId); if (current) return current;
    const run = (async () => {
      const claim = await claimInstallationSync(this.store, accountId);
      if (!claim) return { account_id: accountId, status: 'sync_running' };
      this.leases.set(accountId, claim);
      let result: Json;
      try { result = await this.run(accountId, claim); }
      catch (error) { await finishInstallationSync(this.store, claim, error); throw error; }
      finally { this.leases.delete(accountId); }
      await finishInstallationSync(this.store, claim);
      // A retry or a superseded run is queued again; let the queue check pick it up and arm the retry timer.
      if (this.timer) void this.drain().catch(() => {});
      return result;
    })().finally(() => { this.running.delete(accountId); });
    this.running.set(accountId, run); return run;
  }
  private async send(path: string, token: string, method = 'GET', body?: Json): Promise<Response> {
    await renewSyncLeases(this.store, [...this.leases.values()]);
    const window = this.windows.get(token);
    try {
      const { response } = await storeGithubGateway(this.store).request({
        apiUrl: this.apiUrl,
        method,
        path,
        token,
        bucket: window,
        body,
        timeoutMs: 30000,
        // Preserve explicit admin probes (`/rate_limit` & manual sync) without skipping quota recording.
        checkBlocked: false,
        observeRateLimit: !!window,
        recordRefusal: !!window,
      });
      return response;
    } catch (error) {
      if (error instanceof GithubPacerDeferredError || error instanceof GithubPacerBlockedError) throw new Error('github_rate_limited');
      if (error instanceof GithubGatewayNetworkError) throw new Error('github_unavailable');
      throw error;
    }
  }
  // GET /rate_limit reports every window of a credential without counting against them; a failure keeps the last report.
  private async window(token: string): Promise<void> {
    const bucket = this.windows.get(token); if (!bucket) return;
    const value = await this.request('/rate_limit', token).catch(() => null); if (value) await observeAll(this.store, bucket, value);
  }
  // Reads an account's windows now: the App's own and each installation's, with a metadata token revoked afterwards, or
  // the bot account's. Installations are read one after another; suspended ones have no window to read.
  async probe(accountId: string): Promise<Json> {
    const account = await accountRow(this.store, accountId); if (!account) return fail(404, 'account_not_found');
    const secrets = this.store.secrets.open(account.credentials, `account:${account.id}`);
    try {
      if (account.type === 'github_app') {
        if (!secrets.private_key) throw new Error('github_credentials_missing');
        const scopeOwnerId = account.scope_owner_id ? String(account.scope_owner_id) : null;
        const jwt = this.appToken(account, secrets); await this.window(jwt);
        for (const installation of await this.pages('/app/installations', jwt)) {
          if (installation.suspended_at) continue;
          if (scopeOwnerId && String((installation.account as Json | undefined)?.id ?? '') !== scopeOwnerId) continue;
          const token = this.installationToken(account, installation, await this.request(`/app/installations/${installation.id}/access_tokens`, jwt, 'POST', { permissions: { metadata: 'read' } }));
          await this.window(token); await storeGithubGateway(this.store).revokeToken(this.apiUrl, token, { bucket: this.windows.get(token) }).catch(() => false);
        }
      } else {
        if (!secrets.token) throw new Error('github_credentials_missing');
        await this.window(await this.userToken(account, secrets));
      }
    } catch (error) {
      const code = (error as Error).message;
      return fail(code === 'github_credentials_missing' ? 409 : 502, /^[a-z_0-9]+$/.test(code) ? code : 'github_unavailable');
    }
    return rateLimitView(this.store);
  }
  private async request(path: string, token: string, method = 'GET', body?: Json): Promise<any> {
    const response = await this.send(path, token, method, body);
    if (!response.ok) throw new Error('github_http_' + response.status);
    return response.json();
  }
  private async pages(path: string, token: string, key?: string): Promise<Json[]> {
    const rows: Json[] = []; let total: number | undefined;
    for (let page = 1; page <= 100; page++) {
      const value = await this.request(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, token), list = key ? value?.[key] : value;
      if (!Array.isArray(list)) throw new Error('github_invalid_page');
      if (key && value.total_count !== undefined) {
        if (!Number.isSafeInteger(value.total_count) || value.total_count < 0 || total !== undefined && total !== value.total_count) throw new Error('github_incomplete_page');
        total = value.total_count;
      }
      rows.push(...list); if (list.length < 100) {
        if (total !== undefined && rows.length !== total) throw new Error('github_incomplete_page');
        return rows;
      }
    }
    throw new Error('github_pagination_limit');
  }
  // Global settings check only the App definition. Installation grants are reported on repository rows and after a sync.
  async permissions(accountId: string): Promise<Json> {
    const account = await accountRow(this.store, accountId); if (!account) return fail(404, 'account_not_found');
    if (account.type !== 'github_app') return fail(409, 'github_app_required');
    const secrets = this.store.secrets.open(account.credentials, `account:${account.id}`); if (!secrets.private_key) return fail(409, 'github_credentials_missing');
    const jwt = this.appToken(account, secrets);
    let app: any;
    try { app = await this.request('/app', jwt); }
    catch (error) { return fail(502, /^[a-z_0-9]+$/.test((error as Error).message) ? (error as Error).message : 'github_unavailable'); }
    if (typeof app?.slug === 'string' && app.slug.trim()) await recordAccountActor(this.store, accountId, `${app.slug.trim()}[bot]`);
    await rememberAppSettings(this.store, accountId, app);
    const owner = app.owner as Json | undefined, settings = appSettingsUrl(app) + '/permissions';
    const appMissing = missingPermissions(app.permissions), appEventsMissing = missingEvents(app.events), gaps = appGaps(app.permissions, app.events);
    // What only some features need beyond the baseline; reported alongside, without failing the baseline check.
    const featureGaps = gaps.filter(gap => gap.kind === 'permission' ? !appMissing.some(item => item.permission === gap.name) : !appEventsMissing.includes(gap.name));
    return { required: appPermissions, required_events: appEvents, app: { slug: String(app.slug || ''), owner: String(owner?.login || ''), missing: appMissing, missing_events: appEventsMissing,
      gaps, feature_gaps: featureGaps, settings_url: settings }, ok: !appMissing.length && !appEventsMissing.length };
  }
  // Asked before a project is deleted, because the list's flags may be stale. 'gone' covers a deleted repository, one no
  // longer in the installation (even when it is public and anyone can still read it), a suspended or missing installation,
  // and a read answered with 404 or 403. Anything uncertain (GitHub unreachable, missing credentials, a rate limit or an
  // unexpected answer) throws instead of answering.
  async access(accountId: string, repositoryId: string): Promise<Access> {
    const account = await accountRow(this.store, accountId); if (!account) return fail(404, 'account_not_found');
    const secrets = this.store.secrets.open(account.credentials, `account:${account.id}`);
    try { return account.type === 'github_app' ? await this.appAccess(account, secrets, repositoryId) : await this.botAccess(account, secrets, repositoryId); }
    catch (error) {
      if (error instanceof HttpError) throw error;
      const code = (error as Error).message;
      return fail(code === 'github_credentials_missing' ? 409 : 502, /^[a-z_0-9]+$/.test(code) ? code : 'github_unavailable');
    }
  }
  private async read(repositoryId: string, token: string): Promise<'ok' | 'repository_not_found' | 'repository_forbidden'> {
    const response = await this.send('/repositories/' + repositoryId, token);
    if (response.ok) { if (String((await response.json())?.id) !== repositoryId) throw new Error('github_invalid_response'); return 'ok'; }
    if (response.status === 404) return 'repository_not_found';
    // GitHub also answers a rate limit with 403; that says nothing about access.
    const limited = response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after');
    if (response.status === 403 && !limited) return 'repository_forbidden';
    throw new Error(response.status === 403 || response.status === 429 ? 'github_rate_limited' : 'github_http_' + response.status);
  }
  private async appAccess(account: Row, secrets: Json, repositoryId: string): Promise<Access> {
    if (!secrets.private_key) throw new Error('github_credentials_missing');
    const scopeOwnerId = account.scope_owner_id ? String(account.scope_owner_id) : null;
    const jwt = this.appToken(account, secrets), installations = await this.pages('/app/installations', jwt);
    // An App is installed at most once per GitHub account: the owner's installation, or the one the repository was last listed in.
    const seen = await this.store.pg.sql`SELECT installation_id,owner_id FROM installed_repositories WHERE account_id=${account.id} AND repository_id=${repositoryId}`;
    const owners = new Set([this.store.directory.project(repositoryId)?.owner_id, ...seen.map(r => r.owner_id)].filter(Boolean).map(String));
    if (scopeOwnerId && owners.size > 0 && !owners.has(scopeOwnerId)) return gone('installation_missing');
    const ids = new Set(seen.map(r => String(r.installation_id || '')).filter(Boolean));
    const candidates = installations.filter(i => {
      const targetOwner = String((i.account as Json | undefined)?.id ?? '');
      if (scopeOwnerId && targetOwner !== scopeOwnerId) return false;
      return ids.has(String(i.id)) || owners.has(targetOwner);
    });
    if (!candidates.length) return gone('installation_missing');
    for (const installation of candidates.filter(i => !i.suspended_at)) {
      const access = await this.request(`/app/installations/${installation.id}/access_tokens`, jwt, 'POST', { permissions: { metadata: 'read' } });
      const token = this.installationToken(account, installation, access); if (!token) throw new Error('github_token_missing');
      // Membership comes from the installation's own listing: an installation token can still read a public repository it does not cover.
      if (!(await this.pages('/installation/repositories', token, 'repositories')).some(r => String(r.id) === repositoryId)) continue;
      const read = await this.read(repositoryId, token);
      return read === 'ok' ? reachable(missingPermissions(installation.permissions)) : gone(read);
    }
    return gone(candidates.every(i => i.suspended_at) ? 'installation_suspended' : 'repository_not_in_installation');
  }
  private async botAccess(account: Row, secrets: Json, repositoryId: string): Promise<Access> {
    if (!secrets.token) throw new Error('github_credentials_missing');
    const token = this.keep(String(secrets.token), userBucket(account.id)), read = await this.read(repositoryId, token); if (read !== 'ok') return gone(read);
    // A public repository stays readable to anyone; only the account's own listing says whether it still has access.
    const row = (await this.pages('/user/repos', token)).find(r => String(r.id) === repositoryId);
    return row ? reachable(permissionGap('bot_account', granted(row.permissions)) || []) : gone('repository_not_in_installation');
  }
  // Re-reads permissions and events without relisting repositories; suspended installations lose their active grants.
  async refreshPermissions(): Promise<Json[]> {
    const errors: Json[] = [];
    for (const account of await accountRows(this.store)) {
      try {
        // App permission reads and repository snapshots share the same generation fence.
        if (account.type === 'github_app') { await this.sync(account.id); continue; }
        const secrets = this.store.secrets.open(account.credentials, `account:${account.id}`), now = new Date().toISOString();
        if (!secrets.token) throw new Error('github_credentials_missing');
        const repos = (await this.pages('/user/repos', this.keep(String(secrets.token), userBucket(account.id)))).filter(repo => granted(repo.permissions));
        if (repos.length) await this.store.pg.transaction(async sql => {
          await sql`UPDATE installed_repositories SET permissions = r.permissions, permissions_at = ${now}
            FROM jsonb_to_recordset(${sql.json(repos.map(repo => ({ id: String(repo.id), permissions: repo.permissions })) as never)}) AS r(id text, permissions jsonb)
            WHERE installed_repositories.account_id = ${account.id} AND installed_repositories.repository_id = r.id`;
          await this.store.changes.changed('installed_repositories');
        });
      } catch (error) { errors.push({ account_id: account.id, error: /^[a-z_0-9]+$/.test((error as Error).message) ? (error as Error).message : 'github_unavailable' }); }
    }
    return errors;
  }
  private async run(accountId: string, claim: SyncClaim): Promise<Json> {
    const account = await accountRow(this.store, accountId); if (!account) throw new Error('account_not_found');
    const expected = new Map((await this.store.pg.sql`SELECT ref, revision FROM github_installations WHERE github_host = 'github.com' AND app_id = ${String(account.app_id)}`)
      .map(row => [String(row.ref), Number(row.revision)]));
    const secrets = this.store.secrets.open(account.credentials, `account:${account.id}`), rows: Installed[] = [], installations: Json[] = [], snapshots: Json[] = [];
    const scopeOwnerId = account.scope_owner_id ? String(account.scope_owner_id) : null;
    try {
      if (account.type === 'github_app') {
        if (!secrets.private_key) throw new Error('github_credentials_missing');
        const jwt = this.appToken(account, secrets); await this.window(jwt);
        for (let installation of await this.pages('/app/installations', jwt)) {
          validateInstallation(installation, String(account.app_id));
          if (scopeOwnerId && String((installation.account as Json | undefined)?.id ?? '') !== scopeOwnerId) continue;
          const [previous] = await this.store.pg.sql`SELECT status FROM github_installations WHERE ref = ${installationRef(accountRef(account, String(installation.id)))}`;
          if (previous?.status === 'suspended' && !installation.suspended_at) {
            const reread = await this.request(`/app/installations/${installation.id}`, jwt);
            validateInstallation(reread, String(account.app_id));
            if (String(reread.id) !== String(installation.id)) throw new Error('github_invalid_installation');
            installation = reread;
          }
          snapshots.push(installation);
          if (installation.suspended_at || previous?.status === 'deleted') continue;
          installations.push({ id: String(installation.id), account: String((installation.account as Json | undefined)?.login || ''),
            missing: missingPermissions(installation.permissions), missing_events: missingEvents(installation.events), gaps: appGaps(installation.permissions, installation.events) });
          // A metadata-only token is enough to list the installation's repositories; its window is the installation's.
          const token = this.installationToken(account, installation, await this.request(`/app/installations/${installation.id}/access_tokens`, jwt, 'POST', { permissions: { metadata: 'read' } }));
          if (!token) throw new Error('github_token_missing');
          try {
            for (const repo of await this.pages('/installation/repositories', token, 'repositories')) {
              const row = installed(repo, String(installation.id), installation.permissions, installation.events);
              if (!row || row.owner_id !== String((installation.account as Json).id) || rows.some(r => r.repository_id === row.repository_id)) throw new Error('github_invalid_repository');
              if (scopeOwnerId && row.owner_id !== scopeOwnerId) continue;
              rows.push(row);
            }
            await this.window(token);
          } finally { await storeGithubGateway(this.store).revokeToken(this.apiUrl, token, { bucket: this.windows.get(token) }).catch(() => false); this.windows.delete(token); }
        }
      } else {
        if (!secrets.token) throw new Error('github_credentials_missing');
        const token = await this.userToken(account, secrets);
        for (const repo of await this.pages('/user/repos', token)) {
          const row = installed(repo, null, repo.permissions);
          if (row && (!scopeOwnerId || row.owner_id === scopeOwnerId)) rows.push(row);
        }
        await this.window(token);
      }
    } catch (error) {
      const code = /^[a-z_0-9]+$/.test((error as Error).message) ? (error as Error).message : 'sync_failed';
      await this.store.pg.transaction(async sql => {
        await lockSyncClaim(sql, claim);
        await sql`UPDATE account_syncs SET sync_error = ${code} WHERE account_id = ${accountId}`;
      });
      throw new Error(code);
    }
    const now = new Date().toISOString();
    await this.store.pg.transaction(async sql => {
      // Distinct credential configurations can point at the same App; account-level jobs alone cannot fence those races.
      // The App's installations are locked before the queue row, in the order an archived webhook locks them.
      if (account.type === 'github_app' && (await sql`SELECT ref, revision FROM github_installations WHERE github_host = 'github.com'
        AND app_id = ${String(account.app_id)} ORDER BY ref FOR UPDATE`).some(row => expected.get(String(row.ref)) !== Number(row.revision)))
        throw new Error('github_installation_sync_superseded');
      await lockSyncClaim(sql, claim);
      await sql`UPDATE installed_repositories SET installed = false WHERE account_id = ${accountId}`;
      await upsert(this.store, sql, accountId, rows, now);
      // A full listing is authoritative: anything not seen is no longer installed. Enabled repositories stay as they are.
      if (account.type === 'github_app') await commitInstallationProjection(this.store, account, snapshots, rows, now);
      await sql`UPDATE account_syncs SET synced_at = ${now}, sync_error = NULL, repositories = ${rows.length} WHERE account_id = ${accountId}`;
      await this.store.changes.changed('installed_repositories');
      await dropUninstalledIntegrations(sql);
    });
    // Stable repository ids survive renames and transfers: registered projects follow the listing's names.
    if (account.type === 'github_app') await renameRepositories(this.store, accountId, rows.map(row => ({ id: row.repository_id, full_name: row.full_name, owner_id: row.owner_id })));
    // App definition failures must not discard a successfully synchronized repository list.
    const app = account.type === 'github_app' ? await this.permissions(accountId).then(report => report.app).catch(() => ({ error: 'app_check_failed' })) : null;
    if (account.type === 'github_app') { try { this.onSynced?.(accountId); } catch {} }
    return { account_id: accountId, repositories: rows.length, synced_at: now, installations, app };
  }
}
