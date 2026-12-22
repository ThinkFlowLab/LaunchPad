import { holdModel } from '../models/repo.js';
import { createPrivateKey } from 'node:crypto';
import { mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Row, Store } from '../storage/database.js';
import { oldSql } from '../db/old-sql.js';
import { type Actor, superAdmin } from '../app/auth.js';
import { fail, fields, randomId, text, type Json } from '../core/security.js';
import { loginCallbackPath, publicOrigin, probeGet, registrationPath, sameOriginHostname, setupPath } from './public-url.js';
import { boardOriginView, consoleOriginCandidates } from '../public-board/state.js';
import { appJwt } from '../github/client.js';
import { anonymousBucket, appBucket } from '../github/rate-limits.js';
import { storeGithubGateway } from '../github/gateway.js';
import { allEvents, allPermissions } from '../app/access.js';
import { defaults } from '../rules/service.js';
import { installationAccount, accountInstallUrl } from './installation-target.js';
import { githubAppInstallUrl, withGithubAppInstallUrl } from '../github/app-install-url.js';
import { InstallationSetup } from '../installations/setup.js';
import { tunnelToken } from './tunnel-token.js';
import { appSettingsUrl, githubOrigin, installationSettingsUrl, rememberAppSettings } from '../app/github-links.js';
import type { GitHubLogin } from '../identity/github-login.js';
import { adoptDefaultModel } from '../service-roles/roles.js';
import type { PlatformSettingKey, SettingValue } from '../app/platform-settings.js';
import { numericId } from '../installations/archive.js';
import { trustedOrganization } from '../app/trusted-organizations.js';
import {
  MAX_ORG_GITHUB_APPS,
  orgGithubAppCount,
  principalHasOrgAdminAuthority,
  requireTrustedOrgAppAccess,
  resolveScopeOwnerLogin,
  resolveScopeOwnerType,
} from '../app/account-scope.js';
import { createAccount, firstEndpoint, recordAccountActor, scopedAccountCount, updateAccount } from '../app/accounts.js';
import { oldRows } from '../tasks/repo/shape.js';

type OnboardingKey = 'public' | 'app' | 'model' | 'tunnel' | 'installation_skipped' | 'complete';
interface Options { tunnelFile?: string; tunnelMetrics?: string; githubUrl?: string; fetcher?: typeof fetch; probe?: typeof probeGet; githubLogin?: GitHubLogin }
/** A GitHub App account in its old row shape (sealed credentials as text), or undefined. */
async function githubApp(store: Store, id: string): Promise<Row | undefined> {
  return await oldSql(store.pg).get("SELECT * FROM accounts WHERE id=? AND type='github_app'", id) as Row | undefined;
}

export class Onboarding {
  readonly challenges = new Map<string, { proof: string; until: number }>();
  constructor(readonly store: Store, readonly options: Options = {}) {}
  // The wizard's settings are platform settings in PostgreSQL (onboarding.*), read from the in-process snapshot.
  saved(key: OnboardingKey): any {
    const parsed = this.store.settings.get(('onboarding.' + key) as PlatformSettingKey) ?? null;
    // Legacy /installations/new addresses are rewritten on read so a stored wizard record keeps working.
    return key === 'app' && parsed && typeof parsed === 'object' ? withGithubAppInstallUrl(parsed as any) : parsed;
  }
  async save(key: OnboardingKey, value: unknown): Promise<void> {
    const name = ('onboarding.' + key) as PlatformSettingKey;
    // The settings column holds no SQL NULL: a cleared value (the tunnel token) is no row, read back as null.
    if (value === null || value === undefined) await this.store.settings.remove(name);
    else await this.store.settings.set(name, value as SettingValue);
  }
  async readiness() {
    const app = this.saved('app');
    // The saved App metadata is historical. Completion depends on the current installation projection and model: one read.
    const [state] = await this.store.pg.sql`SELECT
        EXISTS(SELECT 1 FROM accounts WHERE id=${app ? String(app.account_id) : null} AND type='github_app' AND app_id=${app ? String(app.app_id) : null}) AS selected,
        (SELECT count(*) FROM github_installations WHERE account_id=${app ? String(app.account_id) : null} AND app_id=${app ? String(app.app_id) : null}
          AND status='active' AND completeness='complete' AND NOT scope_pending)::int AS installations,
        EXISTS(SELECT 1 FROM models WHERE id=${String(this.saved('model') || '')} AND repository_id IS NULL AND api_key IS NOT NULL) AS model`;
    const selected = !!app && !!state!.selected, installations = selected ? Number(state!.installations) : 0;
    const ready = { public_address: !!this.saved('public')?.origin, app: selected,
      installation: installations > 0 && !this.saved('installation_skipped'), installation_count: installations,
      model: !!state!.model };
    return { ...ready, can_complete: ready.public_address && ready.app && ready.installation && ready.model };
  }
  probe(nonce: string): Json {
    for (const [id, value] of this.challenges) if (value.until < Date.now()) this.challenges.delete(id);
    const value = this.challenges.get(nonce);
    if (!value) return fail(404, 'probe_expired');
    return { proof: value.proof };
  }
  // The console, OAuth, App callbacks and webhooks share this listener, so an origin that answers with this instance's
  // one-time proof reaches all of them. probeGet pins public DNS answers and never follows a redirect; another instance or
  // anything else on the route cannot produce the proof.
  private async probeOrigin(origin: string): Promise<void> {
    const nonce = randomId(), proof = randomId(); this.challenges.set(nonce, { proof, until: Date.now() + 60000 });
    try {
      const get = this.options.probe || probeGet, result = await get(origin + '/.well-known/bot-webhook-probe?nonce=' + nonce);
      let value: any; try { value = JSON.parse(result.body); } catch { return fail(400, 'webhook_probe_failed'); }
      if (result.status !== 200 || value?.proof !== proof) return fail(400, 'webhook_probe_failed');
    } catch (error) { if ((error as any)?.status) throw error; return fail(400, 'public_webhook_unreachable'); }
    finally { this.challenges.delete(nonce); }
  }
  async check(origin: string) {
    const boardView = boardOriginView(this.store);
    for (const boardCandidate of [boardView.saved_origin, boardView.deployment_origin]) {
      if (boardCandidate && sameOriginHostname(origin, boardCandidate)) {
        return fail(400, 'board_origin_must_differ_from_console');
      }
    }
    await this.probeOrigin(origin);
    await this.save('public', { origin, checked_at: new Date().toISOString() }); return this.saved('public');
  }
  async checkBoardOrigin(origin: string, consoleOrigins: readonly (string | undefined)[] = []) {
    const candidates = [this.saved('public')?.origin, ...consoleOriginCandidates(this.store), ...consoleOrigins];
    for (const candidate of candidates) {
      if (candidate && sameOriginHostname(origin, candidate)) {
        return fail(400, 'board_origin_must_differ_from_console');
      }
    }
    await this.probeOrigin(origin);
    return { origin, checked_at: new Date().toISOString() };
  }
  async tunnelStatus(): Promise<Json> {
    const result: Json = { available: !!this.options.tunnelFile, token_configured: !!this.saved('tunnel'), origin: 'http://webhook:8791', state: 'waiting_token', routes: [] };
    if (!result.token_configured || !this.options.tunnelMetrics) return result;
    result.state = 'not_running';
    try {
      const fetcher = this.options.fetcher || fetch, base = this.options.tunnelMetrics.replace(/\/$/, '');
      result.state = (await fetcher(base + '/ready', { signal: AbortSignal.timeout(3000) })).ok ? 'connected' : 'connecting';
      const config: any = await (await fetcher(base + '/config', { signal: AbortSignal.timeout(3000) })).json();
      result.routes = (config.config?.ingress || []).filter((r: any) => typeof r.hostname === 'string').map((r: any) => ({ hostname: r.hostname, service: r.service, webhook_route: r.service === 'http://webhook:8791' }));
    } catch { /* No token or disconnected tunnel is a visible state, never readiness. */ }
    return result;
  }
  async writeTunnel(value: string | null) {
    if (!this.options.tunnelFile) return fail(503, 'tunnel_service_not_configured');
    const file = this.options.tunnelFile;
    if (value === null) { await unlink(file).catch(() => {}); await this.save('tunnel', null); return; }
    const tmp = file + '.' + randomId(); await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(tmp, value, { mode: 0o600 }); await rename(tmp, file);
    await this.save('tunnel', this.store.secrets.seal({ value }, 'onboarding:tunnel'));
  }
  async installationTarget(target:unknown, identitySessionRef?: string | null):Promise<Json>{
    const name=installationAccount(target),app=this.saved('app');
    const account=app&&await githubApp(this.store,String(app.account_id));
    if(!account||!app.slug)return fail(409,'github_app_not_selected');
    const get=async(path:string,token?:string,bucket=anonymousBucket()):Promise<any>=>{
      let response:Response;
      try{({response}=await storeGithubGateway(this.store).request({
        apiUrl:this.options.githubUrl||'https://api.github.com',method:'GET',path,token,bucket,timeoutMs:10000,fetcher:this.options.fetcher,
      }));}
      catch{return fail(502,'installation_target_lookup_failed');}
      if(response.status===404)return null;
      if(!response.ok)return fail(response.status===403||response.status===429?503:502,'installation_target_lookup_failed');
      try{return await response.json();}catch{return fail(502,'installation_target_lookup_failed');}
    };
    const targetAccount=await get('/users/'+encodeURIComponent(name));
    if(!targetAccount)return fail(404,'installation_target_not_found');
    if(!['Organization','User'].includes(targetAccount.type))return fail(400,'installation_target_not_installable');
    if(!Number.isSafeInteger(targetAccount.id)||targetAccount.id<=0||typeof targetAccount.login!=='string'||installationAccount(targetAccount.login)!==targetAccount.login)return fail(502,'installation_target_lookup_failed');
    let jwt:string;
    try{const secrets=this.store.secrets.open(account.credentials,'account:'+account.id);jwt=appJwt(String(account.app_id),String(secrets.private_key||''));}
    catch{return fail(502,'github_app_check_failed');}
    const organization=targetAccount.type==='Organization';
    const installed=await get((organization?'/orgs/':'/users/')+encodeURIComponent(targetAccount.login)+'/installation',jwt,appBucket(account.id));
    if(installed&&(!Number.isSafeInteger(installed.id)||installed.id<=0||String(installed.account?.id)!==String(targetAccount.id)||String(installed.app_id)!==String(account.app_id)))return fail(502,'installation_target_lookup_failed');
    const setup = !installed ? new InstallationSetup(this.store) : null;
    const intent = setup ? await setup.begin(account.id, String(targetAccount.id)) : null;
    if (setup && intent && identitySessionRef) await setup.bindIdentity(intent.state, identitySessionRef);
    const installUrl = new URL(installed ? installationSettingsUrl({ html_url: app.settings_url }, targetAccount, installed.id) : accountInstallUrl(app.slug, targetAccount.id));
    if (intent) installUrl.searchParams.set('state', intent.state);
    const origin = githubOrigin(app.settings_url);
    return {account:{id:String(targetAccount.id),login:targetAccount.login,type:targetAccount.type,html_url:origin+'/'+encodeURIComponent(targetAccount.login)},installed:!!installed,
      install_url:installUrl.href};
  }
  // The App's owner decides where its settings page lives.
  private owner(app: any): Json {
    const login = app?.owner?.login, type = app?.owner?.type;
    if (typeof login !== 'string' || !login || !['User', 'Organization'].includes(type)) return {};
    return { owner: login, owner_type: type, settings_url: appSettingsUrl(app) };
  }
  async refreshApp(accountId: string): Promise<Json> {
    const selected = this.saved('app');
    if (!selected || selected.account_id !== accountId) return fail(409, 'github_app_changed');
    const account = await githubApp(this.store, accountId);
    if (!account || String(account.app_id) !== String(selected.app_id)) return fail(409, 'github_app_changed');
    let app: any, owner: Json;
    try {
      const secrets = this.store.secrets.open(account.credentials, 'account:' + accountId);
      const { response } = await storeGithubGateway(this.store).request({
        apiUrl: this.options.githubUrl || 'https://api.github.com',
        method: 'GET',
        path: '/app',
        token: appJwt(account.app_id, String(secrets.private_key || '')),
        bucket: appBucket(accountId),
        timeoutMs: 10000,
        fetcher: this.options.fetcher,
      });
      if (!response.ok) throw new Error();
      app = await response.json(); owner = this.owner(app);
      if (String(app.id) !== String(account.app_id) || typeof app.slug !== 'string' || !app.slug || !owner.settings_url) throw new Error();
    } catch { return fail(502, 'github_app_metadata_unavailable'); }
    // Re-read after the request so another tab's selection or installation changes cannot be overwritten.
    const current = this.saved('app');
    if (current?.account_id !== accountId || String(current.app_id) !== String(account.app_id)) return fail(409, 'github_app_changed');
    const value = { ...current, slug: app.slug, ...owner, install_url: githubAppInstallUrl(app.slug) };
    await recordAccountActor(this.store, accountId, `${app.slug}[bot]`);
    await rememberAppSettings(this.store, accountId, app);
    await this.save('app', value);
    return value;
  }
  /** consoleOrigin is where the administrator uses the console; it only receives the one-time manifest return. */
  async api(user: Actor, method: string, url: URL, input: Json, consoleOrigin: string, extraConsoleOrigins: readonly (string | undefined)[] = [], identitySessionRef?: () => string | null): Promise<Json | undefined> {
    if (!url.pathname.startsWith('/api/onboarding')) return undefined; superAdmin(user);
    if (method === 'GET' && url.pathname === '/api/onboarding') {
      const tunnel = await this.tunnelStatus(), readiness = await this.readiness();
      return { public_address: this.saved('public'), public_board_origin: boardOriginView(this.store), tunnel, app: this.saved('app'), model_id: this.saved('model'), defaults, readiness,
        installation_skipped: !!this.saved('installation_skipped'), complete: !!this.saved('complete') && readiness.can_complete, github_login: await this.options.githubLogin?.view(consoleOrigin) };
    }
    if (method === 'POST' && url.pathname === '/api/onboarding/app/refresh') {
      fields(input, ['account_id']); return { app: await this.refreshApp(text(input.account_id)) };
    }
    if (url.pathname === '/api/onboarding/github-login' && method === 'PUT') {
      if (!this.options.githubLogin) return fail(503, 'github_login_configuration_unavailable');
      return { github_login: await this.options.githubLogin.update(user, input, consoleOrigin) };
    }
    // The registered login-only OAuth Apps: add one, rename it or replace its secret, delete it.
    const oauthApp = /^\/api\/onboarding\/github-login\/oauth-apps(?:\/([a-f0-9]{1,64}))?$/.exec(url.pathname);
    if (oauthApp) {
      const login = this.options.githubLogin;
      if (!login) return fail(503, 'github_login_configuration_unavailable');
      const id = oauthApp[1];
      if (!id && method === 'POST') return login.addOAuthApp(user, input, consoleOrigin);
      if (id && method === 'PATCH') return login.updateOAuthApp(user, id, input, consoleOrigin);
      if (id && method === 'DELETE') return login.deleteOAuthApp(user, id, consoleOrigin);
    }
    if(method==='POST'&&url.pathname==='/api/onboarding/installation-target'){fields(input,['target']);return this.installationTarget(input.target, identitySessionRef?.());}
    if (method === 'POST' && url.pathname === '/api/onboarding/model') {
      fields(input, ['model_id']); const model = (await this.store.pg.sql`SELECT id FROM models WHERE id=${text(input.model_id)} AND repository_id IS NULL AND api_key IS NOT NULL`)[0];
      if (!model) fail(400, 'shared_model_required');
      // The setting and the management assistant's adoption of the model commit together, the model held meanwhile: a
      // deletion that came first leaves none to choose, one that comes later removes the setting (src/app/models.ts).
      await this.store.pg.transaction(async sql => {
        const held = await holdModel(sql, String(model!.id));
        if (!held || held.repository_id !== null || held.api_key === null) return fail(400, 'shared_model_required');
        await this.save('model', model!.id);
        await adoptDefaultModel(this.store, String(model!.id), user.id);
      });
      return { model_id: model!.id };
    }
    if (method === 'POST' && url.pathname === '/api/onboarding/use-app') {
      fields(input, ['account_id','update_webhook']); const account = await githubApp(this.store, text(input.account_id));
      if (!account) return fail(404, 'github_app_not_found');
      if (account.scope_owner_id) return fail(409, 'org_scoped_app_not_allowed');
      const secrets = this.store.secrets.open(account!.credentials, 'account:' + account!.id), jwt = appJwt(account!.app_id, String(secrets.private_key || ''));
      let app: any, installations: any,webhookUrl:string|undefined;
      try {
        const gateway = storeGithubGateway(this.store), bucket = appBucket(account!.id), apiUrl = this.options.githubUrl || 'https://api.github.com';
        const get = async (path: string) => { const { response: r } = await gateway.request({ apiUrl, method: 'GET', path, token: jwt, bucket, timeoutMs: 30000, fetcher: this.options.fetcher }); if (!r.ok) throw new Error(); return r.json(); };
        app = await get('/app'); installations = await get('/app/installations?per_page=100'); if (!app.slug || !Array.isArray(installations)) throw new Error();
        if(input.update_webhook===true){
          const address=this.saved('public'),endpoint=await firstEndpoint(this.store,String(account!.id));
          if(!address?.origin||!endpoint)fail(409,'public_address_not_verified');
          webhookUrl=address.origin+`/hooks/github/${account!.id}/${endpoint}`;
          const { response: r } = await gateway.request({ apiUrl, method: 'PATCH', path: '/app/hook/config', token: jwt, bucket, body: { url: webhookUrl, content_type: 'json' }, timeoutMs: 30000, fetcher: this.options.fetcher });
          if(!r.ok)throw new Error();const confirmed:any=await get('/app/hook/config');if(confirmed.url!==webhookUrl)throw new Error();
        }
      } catch { return fail(502, 'github_app_check_failed'); }
      const value = { account_id: account!.id, app_id: String(app.id), slug: app.slug, ...this.owner(app), installations: installations.length, ...(webhookUrl?{webhook_url:webhookUrl}:{}), install_url: githubAppInstallUrl(app.slug) };
      // Merged into the credentials as they are now: the key may have been replaced while GitHub was asked.
      if (typeof app.client_id === 'string' && !await updateAccount(this.store, String(account!.id), current => ({
        credentials: this.store.secrets.seal({ ...this.store.secrets.open(current.credentials, 'account:' + account!.id), oauth_client_id: app.client_id }, 'account:' + account!.id) })))
        return fail(404, 'github_app_not_found');
      await recordAccountActor(this.store, String(account!.id), `${app.slug}[bot]`);
      await rememberAppSettings(this.store, String(account!.id), app);
      await this.store.pg.transaction(async () => { await this.save('app', value); await this.save('installation_skipped', false); });
      return { app: value };
    }
    if (method === 'POST' && url.pathname === '/api/onboarding/address') {
      fields(input, ['origin']); const result = await this.check(publicOrigin(input.origin)); this.store.audit(user.id, 'onboarding.public_address', result.origin); return { public_address: result };
    }
    if (method === 'POST' && url.pathname === '/api/onboarding/board-origin') {
      fields(input, ['origin']);
      const normalized = publicOrigin(input.origin);
      const checked = await this.checkBoardOrigin(normalized, [
        this.options.githubLogin?.entry,
        this.options.githubLogin?.savedOrigin,
        ...extraConsoleOrigins,
        consoleOrigin,
      ]);
      await this.store.pg.transaction(async () => {
        await this.store.settings.set('public_board.origin', checked, user.id);
        this.store.audit(user.id, 'public_board.origin_updated', normalized);
      });
      return { public_board_origin: boardOriginView(this.store) };
    }
    if (method === 'DELETE' && url.pathname === '/api/onboarding/board-origin') {
      fields(input, []);
      await this.store.pg.transaction(async () => {
        await this.store.settings.remove('public_board.origin');
        this.store.audit(user.id, 'public_board.origin_cleared', 'public_board.origin');
      });
      return { public_board_origin: boardOriginView(this.store) };
    }
    if (method === 'POST' && url.pathname === '/api/onboarding/tunnel') {
      fields(input, ['token', 'revoke']);
      if (input.revoke === true) await this.writeTunnel(null);
      else if (typeof input.token === 'string' && input.token.trim()) {
        const token = tunnelToken(text(input.token, 128 * 1024));
        await this.writeTunnel(token);
      }
      this.store.audit(user.id, 'onboarding.tunnel_updated', 'tunnel'); return { tunnel: await this.tunnelStatus() };
    }
    if (method === 'POST' && url.pathname === '/api/onboarding/manifest') {
      fields(input, ['organization', 'name','public','for_login']); const org = text(input.organization, 100), name = text(input.name, 100), address = this.saved('public');
      if(input.public!==undefined&&typeof input.public!=='boolean')fail(400,'invalid_app_visibility');
      // for_login: the GitHub sign-in form asked for this App ('settings' or 'wizard', where it is drawn). Such an App joins
      // the platform-shared Apps without becoming the wizard's repository App, and GitHub returns to that form.
      const forLogin = input.for_login;
      if (forLogin !== undefined && forLogin !== 'settings' && forLogin !== 'wizard') fail(400, 'invalid_manifest_for_login');
      if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(org)) fail(400, 'invalid_organization');
      if (!address?.origin) fail(409, 'public_address_not_verified');
      const state = randomId(), account = randomId(), endpoint = randomId();
      const mode = forLogin ? 'login_app' : 'onboarding', returnPath = forLogin === 'settings' ? '/#/settings/github' : '/#/settings/onboarding/2';
      await this.store.pg.sql`INSERT INTO app_manifest_states(state,user_id,account_id,endpoint_id,expires_at,status,scope_owner_id,mode,return_path)
        VALUES(${state},${user.id},${account},${endpoint},${Date.now() + 15 * 60000},'pending',NULL,${mode},${returnPath})`;
      // Everything GitHub keeps in the App lives on the verified entry. redirect_url only returns this browser once, to the
      // console it started from.
      const manifest = { name, url: address.origin, redirect_url: consoleOrigin + registrationPath, setup_url: address.origin + setupPath,
        callback_urls: [address.origin + loginCallbackPath], public: input.public===true,
        hook_attributes: { url: address.origin + `/hooks/github/${account}/${endpoint}`, active: true },
        default_permissions: { ...allPermissions }, default_events: [...allEvents] };
      return { manifest, create_url: `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new?state=${state}`, expires_in: 900 };
    }
    if (method === 'POST' && url.pathname === '/api/onboarding/installation') { fields(input, ['skip']); if (typeof input.skip !== 'boolean') fail(400, 'invalid_skip'); await this.save('installation_skipped', input.skip); return { skipped: input.skip }; }
    if (method === 'POST' && url.pathname === '/api/onboarding/complete') {
      fields(input, []);
      const ready = await this.readiness();
      if (!ready.can_complete) return fail(409, 'onboarding_incomplete');
      await this.save('complete', true); this.store.audit(user.id, 'onboarding.completed', 'system'); return { complete: true };
    }
    return fail(404, 'not_found');
  }
  /**
   * Prepares a GitHub App manifest for a trusted organization's own exclusive GitHub App.
   * Defaults to private (`public: false`) and returns to `#/identity/github-apps/<account_id>` after conversion
   * without touching the global `onboarding.app` setting.
   */
  async prepareOrgManifest(user: Actor, input: Json, consoleOrigin: string): Promise<Json> {
    fields(input, ['owner_id', 'name', 'public', 'owner_type']);
    const ownerId = text(input.owner_id, 64);
    await requireTrustedOrgAppAccess(this.store, user, ownerId, { requireTrusted: true });
    if (await orgGithubAppCount(this.store, ownerId) >= MAX_ORG_GITHUB_APPS) {
      fail(409, 'org_github_app_limit_reached');
    }
    const name = text(input.name, 100);
    if (input.public !== undefined && typeof input.public !== 'boolean') fail(400, 'invalid_app_visibility');
    if (input.owner_type !== undefined && !['Organization', 'User'].includes(String(input.owner_type))) {
      fail(400, 'invalid_owner_type');
    }
    const address = this.saved('public');
    if (!address?.origin) fail(409, 'public_address_not_verified');
    const ownerLogin = await resolveScopeOwnerLogin(this.store, ownerId);
    const ownerType = (input.owner_type as 'Organization' | 'User' | undefined) ?? await resolveScopeOwnerType(this.store, ownerId);
    if (ownerType === 'Organization' && (!ownerLogin || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(ownerLogin))) {
      fail(400, 'invalid_organization');
    }
    const state = randomId(), account = randomId(), endpoint = randomId();
    const returnPath = `/#/settings/github/org-apps/${encodeURIComponent(account)}?created=1`;
    await this.store.pg.sql`INSERT INTO app_manifest_states(state,user_id,account_id,endpoint_id,expires_at,status,scope_owner_id,mode,return_path)
      VALUES(${state},${user.id},${account},${endpoint},${Date.now() + 15 * 60000},'pending',${ownerId},'org_app',${returnPath})`;
    const manifest = {
      name,
      url: address.origin,
      redirect_url: consoleOrigin + registrationPath,
      setup_url: address.origin + setupPath,
      callback_urls: [address.origin + loginCallbackPath],
      public: input.public === true,
      hook_attributes: { url: address.origin + `/hooks/github/${account}/${endpoint}`, active: true },
      default_permissions: { ...allPermissions },
      default_events: [...allEvents],
    };
    const createUrl = ownerType === 'User'
      ? `https://github.com/settings/apps/new?state=${state}`
      : `https://github.com/organizations/${encodeURIComponent(ownerLogin!)}/settings/apps/new?state=${state}`;
    return { manifest, create_url: createUrl, expires_in: 900, account_id: account, owner_id: ownerId, owner_login: ownerLogin, owner_type: ownerType };
  }
  async callback(code: string, state: string): Promise<{ redirect: string; account_id: string; scope_owner_id: string | null }> {
    if (!/^[a-f0-9]{48}$/.test(state) || !/^[a-zA-Z0-9_\-]{1,200}$/.test(code)) fail(400, 'invalid_manifest_callback');
    const sql = this.store.pg.sql;
    // One callback claims the state (pending and not expired → exchanging); a second one, or a replay, finds it taken.
    const [pending] = oldRows(await sql`UPDATE app_manifest_states SET status='exchanging'
      WHERE state=${state} AND status='pending' AND expires_at>${Date.now()} RETURNING *`);
    if (!pending) return fail(409, 'manifest_state_invalid_or_used');
    const failed = () => sql`UPDATE app_manifest_states SET status='failed' WHERE state=${state} AND status='exchanging'`;
    const refuse = async (status: number, code: string): Promise<never> => { await failed(); return fail(status, code); };
    const owner = this.store.directory.user(String(pending.user_id));
    if (!owner?.active) return refuse(409, 'manifest_state_invalid_or_used');
    const scopeOwnerId = pending.scope_owner_id ? String(pending.scope_owner_id) : null;
    const isOrgApp = pending.mode === 'org_app' || !!scopeOwnerId;
    const forLogin = !isOrgApp && pending.mode === 'login_app';
    if (!isOrgApp) {
      if (owner.role !== 'super_admin') return refuse(409, 'manifest_state_invalid_or_used');
    } else {
      if (!scopeOwnerId || !numericId(scopeOwnerId)) return refuse(409, 'manifest_state_invalid_or_used');
      if (!await trustedOrganization(this.store, scopeOwnerId)) return refuse(403, 'organization_not_trusted');
      if (!await principalHasOrgAdminAuthority(this.store, String(pending.user_id), scopeOwnerId)) return refuse(403, 'org_github_app_forbidden');
      if (await orgGithubAppCount(this.store, scopeOwnerId) >= MAX_ORG_GITHUB_APPS) return refuse(409, 'org_github_app_limit_reached');
    }
    let value: any;
    try {
      // GitHub's manifest-code conversion is deliberately unauthenticated: do not attach a PAT.
      const { response } = await storeGithubGateway(this.store).request({
        apiUrl: this.options.githubUrl || 'https://api.github.com',
        method: 'POST',
        path: '/app-manifests/' + code + '/conversions',
        bucket: anonymousBucket(),
        timeoutMs: 30000,
        fetcher: this.options.fetcher,
      });
      if (!response.ok) throw new Error(); value = await response.json();
      if (!value.id || !value.slug || !value.webhook_secret || createPrivateKey(value.pem).asymmetricKeyType !== 'rsa') throw new Error();
    } catch { return refuse(502, 'manifest_conversion_failed'); }
    if (isOrgApp) {
      const returnedOwnerId = numericId(value?.owner?.id);
      if (!returnedOwnerId || returnedOwnerId !== scopeOwnerId) return refuse(403, 'manifest_owner_mismatch');
    }
    const accountId = String(pending.account_id);
    try {
      // The account, its webhook entry, its actor, the wizard's App choice and the completed state commit together: a
      // failure leaves no account behind. An organization's App is counted against its limit in this transaction.
      await this.store.pg.transaction(async tx => {
        await createAccount(this.store, { id: accountId, name: value.name || value.slug, type: 'github_app', app_id: String(value.id), credentials: this.store.secrets.seal({ private_key: value.pem,
          ...(typeof value.client_id === 'string' && typeof value.client_secret === 'string' ? { oauth_client_id: value.client_id, oauth_client_secret: value.client_secret } : {}) }, 'account:' + accountId),
          scope_owner_id: isOrgApp ? scopeOwnerId : null, created_by: String(pending.user_id) },
          [{ id: String(pending.endpoint_id), secret: this.store.secrets.seal({ value: value.webhook_secret }, 'endpoint:' + pending.endpoint_id) }],
          isOrgApp && scopeOwnerId ? async sql => {
            if (!await trustedOrganization(this.store, scopeOwnerId)) fail(403, 'organization_not_trusted');
            if (!await principalHasOrgAdminAuthority(this.store, String(pending.user_id), scopeOwnerId)) fail(403, 'org_github_app_forbidden');
            if (await scopedAccountCount(sql, scopeOwnerId) >= MAX_ORG_GITHUB_APPS) fail(409, 'org_github_app_limit_reached');
          } : undefined);
        await recordAccountActor(this.store, accountId, `${value.slug}[bot]`);
        await rememberAppSettings(this.store, accountId, value);
        if (!isOrgApp && !forLogin) await this.save('app', { account_id: accountId, app_id: String(value.id), slug: value.slug, ...this.owner(value), install_url: githubAppInstallUrl(value.slug) });
        await tx`UPDATE app_manifest_states SET status='completed' WHERE state=${state} AND status='exchanging'`;
        this.store.audit(String(pending.user_id), isOrgApp ? 'org_github_app.created' : 'onboarding.app_created', accountId);
      });
    } catch (error) {
      await failed();
      throw error;
    }
    const returnPath = typeof pending.return_path === 'string' && pending.return_path.startsWith('/#/')
      ? pending.return_path
      : isOrgApp
        ? `/#/settings/github/org-apps/${encodeURIComponent(accountId)}?created=1`
        : '/#/settings/onboarding/2';
    // The sign-in form reads ?github_login_app once and starts with the new App chosen (static/onboarding/login-form.js).
    const redirect = forLogin ? `/?github_login_app=${encodeURIComponent(accountId)}${returnPath.slice(1)}` : returnPath;
    return { redirect, account_id: accountId, scope_owner_id: isOrgApp ? scopeOwnerId : null };
  }
}
