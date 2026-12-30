import type { ActorContext } from '../identity/authorization.js';
import type { Row } from '../storage/database.js';
import { assertCurrent, authorize, confineActor, effectiveRepositories, resolvePrincipalActor } from '../identity/authorization.js';
import { githubProof } from '../identity/github.js';
import { raiseRevisions } from '../identity/records.js';
import { fail, fields, HttpError, randomId, text, type Json } from '../core/security.js';
import { ChannelService } from './service.js';
import { FEISHU_SCOPES, FeishuAdapter } from './feishu.js';
import { applicationConsole, applicationOrganizationLabel, applicationOrganizations, applicationOrganizationsView, applicationTenants, applicationVisible, canAddApplication, canManageApplication, normalizeOwnerTenants, platformManager } from './applications.js';
import { ChannelConsole } from './console.js';
import { clearChatTopicSummaries } from './ledger.js';
import { deleteConsolidationScope } from '../memory/consolidation-storage.js';
import { setReceivesPlatformAlerts } from './platform-alerts.js';
import { sshAccess } from '../projects/ssh-access.js';
import { secretAccess } from '../projects/secret-access.js';
import { channelAll, channelGet, channelRun, channelSourcesChanged, channelTransaction, lockChannelKey } from './repo.js';

const applicationForbidden = () => fail(403, 'channel_application_forbidden');

export class ChannelApi {
  constructor(readonly service: ChannelService) {}
  private async localChatAction(actor: ActorContext, id: string, action: string, method: string, url: URL, input: Json): Promise<Json> {
    const store = this.service.store;
    const chat = (await channelGet(store, 'SELECT * FROM channel_chats WHERE id=?', id));
    if (!chat) return fail(404, 'channel_chat_not_found');
    if (action === 'messages' && method === 'GET') {
      const query = Object.fromEntries(url.searchParams);
      fields(query, ['message_id', 'sender_id', 'reply_to', 'thread_id', 'from', 'to', 'keyword', 'cursor', 'limit']);
      return await this.service.ledger.query(id, { ...query, ...Object.fromEntries(['from', 'to', 'limit'].filter(k => query[k] !== undefined).map(k => [k, Number(query[k])])) });
    }
    if (action === 'sync' && method === 'POST') {
      fields(input, ['full']);
      if (input.full !== undefined && typeof input.full !== 'boolean') fail(400, 'channel_sync_invalid');
      await this.service.connectorNow(chat.connector_id);
      await this.service.ledger.resync(id, input.full === true);
      store.audit(actor.principal_id, 'channel.history.resync', id);
      return { state: 'queued', ...await this.service.ledger.diagnostics(id) };
    }
    if (action === 'retention') {
      if (method === 'PUT') {
        fields(input, ['days', 'expected_revision']);
        if (input.days !== null && typeof input.days !== 'number' || !Number.isSafeInteger(input.expected_revision)) fail(400, 'channel_retention_invalid');
        await this.service.ledger.retain(id, input.days as number | null, Number(input.expected_revision));
        store.audit(actor.principal_id, 'channel.retention.updated', id);
      } else if (method === 'DELETE') {
        fields(input, ['before', 'expected_revision']);
        await this.service.ledger.cleanup(id, Number(input.before), Number(input.expected_revision));
        store.audit(actor.principal_id, 'channel.history.cleaned', id);
      } else if (method !== 'GET') return fail(405, 'method_not_allowed');
      const currentRevision = Number((await channelGet(store, 'SELECT revision FROM channel_chats WHERE id=?', id))?.revision ?? chat.revision);
      return { ...await this.service.ledger.diagnostics(id), revision: currentRevision };
    }
    return fail(405, 'method_not_allowed');
  }
  async api(actor: ActorContext, method: string, url: URL, input: Json): Promise<Json> {
    const store = this.service.store, path = url.pathname;
    assertCurrent(actor);
    const console = new ChannelConsole(this.service);
    // Super-admin global Feishu conversation debug surface (/api/channels/admin/conversations*), isolated from regular user views.
    if (path === '/api/channels/admin/conversations' && method === 'GET') {
      return console.adminList(actor, Number(url.searchParams.get('offset') ?? 0), {
        connectorId: url.searchParams.get('connector_id') || undefined,
        type: url.searchParams.get('type') || undefined,
      });
    }
    if (path.startsWith('/api/channels/admin/conversations/')) {
      authorize(actor, 'platform.manage');
      const adminChat = /^\/api\/channels\/admin\/conversations\/([a-f0-9]{48})\/(timeline|conversation|tasks|events|messages|sync|retention|name|schedules|event-subscriptions|turns\/([a-f0-9]{48})|service-turns\/([a-f0-9]{48})\/stop)$/.exec(path);
      if (!adminChat) return fail(404, 'channel_endpoint_not_found');
      const chatId = adminChat[1]!, sub = adminChat[2]!;
      if (sub === 'timeline' && method === 'GET') return console.timeline(actor, chatId, url, { admin: true });
      if (sub === 'conversation' && method === 'GET') return console.conversation(actor, chatId, Number(url.searchParams.get('offset') ?? 0), { admin: true });
      if (sub === 'tasks' && method === 'GET') return console.tasks(actor, chatId, Number(url.searchParams.get('offset') ?? 0), { admin: true });
      if (sub === 'events' && method === 'GET') {
        const turnId = url.searchParams.get('turn_id') ?? '';
        if (!/^[a-f0-9]{48}$/.test(turnId)) fail(400, 'invalid_field', 'turn_id');
        return console.events(actor, chatId, turnId, Number(url.searchParams.get('after') ?? 0), { admin: true });
      }
      if (adminChat[3] && method === 'GET') return console.events(actor, chatId, adminChat[3], Number(url.searchParams.get('after') ?? 0), { admin: true });
      if (sub === 'name' && method === 'POST') { fields(input, []); return console.refreshName(actor, chatId, { admin: true }); }
      if (adminChat[4] && method === 'POST') { fields(input, ['tasks']); return this.service.stopServiceTurn(actor, chatId, adminChat[4], { tasks: input.tasks as 'keep' | 'cancel' | undefined }); }
      if (sub === 'schedules' && method === 'GET') return this.service.schedules.listForAdmin(actor, chatId);
      if (sub === 'event-subscriptions' && method === 'GET') return this.service.eventSubscriptions.listForAdmin(actor, chatId);
      if (sub === 'messages' || sub === 'sync' || sub === 'retention') {
        return this.localChatAction(actor, chatId, sub, method, url, input);
      }
      return fail(405, 'method_not_allowed');
    }
    // A super administrator's own switch for platform alert pushes (#506): always the caller's, never someone else's.
    if (path === '/api/channels/platform-alerts') {
      authorize(actor, 'platform.manage');
      if (method === 'PUT') {
        fields(input, ['receive']);
        if (typeof input.receive !== 'boolean') return fail(400, 'invalid_field', 'receive');
        await setReceivesPlatformAlerts(store, actor.principal_id, input.receive);
        store.audit(actor.principal_id, input.receive ? 'platform_alert.push.enabled' : 'platform_alert.push.disabled', actor.principal_id);
      } else if (method !== 'GET') return fail(405, 'method_not_allowed');
      return this.service.platformAlertSettings(actor);
    }
    const chatName = /^\/api\/channels\/chats\/([a-f0-9]{48})\/name$/.exec(path);
    if (chatName && method === 'POST') { fields(input, []); return console.refreshName(actor, chatName[1]!); }
    if (path === '/api/channels/conversations' && method === 'GET')
      return console.list(actor, Number(url.searchParams.get('offset') ?? 0), url.searchParams.get('connector_id') || undefined);
    const consoleChat = /^\/api\/channels\/chats\/([a-f0-9]{48})\/(timeline|tasks|turns\/([a-f0-9]{48}))$/.exec(path);
    if (consoleChat && method === 'GET') {
      if (consoleChat[2] === 'timeline') return console.timeline(actor, consoleChat[1]!, url);
      if (consoleChat[2] === 'tasks') return console.tasks(actor, consoleChat[1]!, Number(url.searchParams.get('offset') ?? 0));
      return console.events(actor, consoleChat[1]!, consoleChat[3]!, Number(url.searchParams.get('after') ?? 0));
    }
    if (path === '/api/channels/employees' && method === 'GET') return this.service.employees.list(actor);
    if (path === '/api/channels/service-bindings' && method === 'GET') return this.service.serviceBindings.list(actor);
    if (path === '/api/channels/service-bindings/candidates' && method === 'GET')
      return this.service.serviceBindings.candidates(actor, url.searchParams.get('after') ?? '', url.searchParams.get('chat') ?? undefined);
    const owner = /^\/api\/channels\/chats\/([a-f0-9]{48})\/service-binding\/owner$/.exec(path);
    if (owner && method === 'PUT') return await this.service.serviceBindings.transfer(actor, owner[1]!, input);
    const binding = /^\/api\/channels\/chats\/([a-f0-9]{48})\/service-binding$/.exec(path);
    if (binding && method === 'PUT') {
      const result = await this.service.serviceBindings.configure(actor, binding[1]!, input);
      if (input.enabled) await this.service.ledger.resync(binding[1]!);
      return result;
    }
    const employee = /^\/api\/channels\/chats\/([a-f0-9]{48})\/employee$/.exec(path);
    // Prompt-driven timers of a private chat or a bound group (#330). Notification destinations are no longer registered here:
    // a project's schedule panel offers the chats that may receive it directly.
    if (path === '/api/channels/schedules/preview' && method === 'POST') return this.service.schedules.preview(input);
    const schedules = /^\/api\/channels\/chats\/([a-f0-9]{48})\/schedules$/.exec(path);
    if (schedules && method === 'GET') return this.service.schedules.list(actor, schedules[1]!);
    if (schedules && method === 'POST') return this.service.schedules.create(actor, schedules[1]!, input);
    const schedule = /^\/api\/channels\/schedules\/([a-f0-9]{48})(\/run)?$/.exec(path);
    if (schedule && !schedule[2] && method === 'PATCH') return this.service.schedules.update(actor, schedule[1]!, input);
    if (schedule && !schedule[2] && method === 'DELETE') return this.service.schedules.remove(actor, schedule[1]!, input);
    if (schedule && schedule[2] && method === 'POST') return this.service.schedules.runNow(actor, schedule[1]!, input);
    // Conversation-scoped Feishu event subscriptions (#159) & canonical Event JSON Schema registry.
    if (path === '/api/channels/event-schemas' && method === 'GET') {
      const rawEvents = url.searchParams.get('events');
      const eventList = rawEvents ? rawEvents.split(',').map(s => s.trim()).filter(Boolean) : null;
      return this.service.eventSubscriptions.describeSchemas(eventList);
    }
    const eventSubs = /^\/api\/channels\/chats\/([a-f0-9]{48})\/event-subscriptions(\/preview)?$/.exec(path);
    if (eventSubs && !eventSubs[2] && method === 'GET') return this.service.eventSubscriptions.list(actor, eventSubs[1]!);
    if (eventSubs && !eventSubs[2] && method === 'POST') return this.service.eventSubscriptions.create(actor, eventSubs[1]!, input);
    if (eventSubs && eventSubs[2] && method === 'POST') return this.service.eventSubscriptions.previewDryRun(actor, eventSubs[1]!, input);
    const eventSub = /^\/api\/channels\/event-subscriptions\/([A-Za-z0-9._-]{1,64})(\/history)?$/.exec(path);
    if (eventSub && !eventSub[2] && method === 'PATCH') return this.service.eventSubscriptions.update(actor, eventSub[1]!, input);
    if (eventSub && !eventSub[2] && method === 'DELETE') return this.service.eventSubscriptions.remove(actor, eventSub[1]!, input);
    if (eventSub && eventSub[2] && method === 'GET') return this.service.eventSubscriptions.history(actor, eventSub[1]!, url.searchParams.get('limit') ?? 30);
    const conversation=/^\/api\/channels\/chats\/([a-f0-9]{48})\/conversation$/.exec(path);
    if(conversation&&method==='GET')return console.conversation(actor,conversation[1]!,Number(url.searchParams.get('offset')??0));
    // Stopping a running group answer (#435); its progress messages already sent stay. The receipt lists the project tasks that
    // turn dispatched; `tasks: 'cancel'` cancels them through the group's own binding (#56), the default only reports them.
    const turnStop=/^\/api\/channels\/chats\/([a-f0-9]{48})\/service-turns\/([a-f0-9]{48})\/stop$/.exec(path);
    if(turnStop&&method==='POST'){fields(input,['tasks']);return this.service.stopServiceTurn(actor,turnStop[1]!,turnStop[2]!,{tasks:input.tasks as 'keep'|'cancel'|undefined});}
    // Legacy employees can only be disabled; a group now binds a service role (#312).
    if (employee && method === 'PUT') {
      if (input.enabled !== false) return fail(410, 'channel_employee_retired');
      return this.service.employees.configure(actor, employee[1]!, input);
    }
    if (path === '/api/channels/chats' && method === 'GET') {
      authorize(actor, 'platform.manage');
      const connector = url.searchParams.get('connector_id');
      return { chats: await Promise.all((await channelAll(store, `SELECT * FROM channel_chats ${connector ? 'WHERE connector_id=?' : ''} ORDER BY last_received_at DESC`,
        ...(connector ? [connector] : []))).map(async chat => ({ ...chat, ...await this.service.ledger.diagnostics(chat.id) }))) };
    }
    const local = /^\/api\/channels\/chats\/([a-f0-9]{48})\/(messages|sync|retention)$/.exec(path);
    if (local) {
      // Project access alone does not authorize reading a group's messages or personal chats.
      if (local[2] === 'messages' && method === 'GET') await this.service.authorizeConversation(actor, local[1]!);
      else if (local[2] === 'sync' && method === 'POST') await this.service.authorizeHistory(actor, local[1]!);
      else authorize(actor, 'platform.manage');
      return this.localChatAction(actor, local[1]!, local[2]!, method, url, input);
    }
    if (path === '/api/channels/setup' && method === 'GET') {
      if (!await applicationConsole(store, actor)) return applicationForbidden();
      // platform: may add platform-wide apps (and any transport); organizations: where the actor may add an app.
      return { ...await this.api(actor, 'GET', new URL('/api/channels/connectors', url), {}), origin: this.service.options.origin || null, feishu_scopes: FEISHU_SCOPES,
        platform: platformManager(actor), organizations: applicationOrganizations(store, actor) };
    }
    if (path === '/api/channels/feishu/probe' && method === 'POST') {
      fields(input, ['connector_id', 'expected_revision', 'app_id', 'app_secret']);
      // A saved app is probed by its managers; new credentials by anyone who may add an app somewhere.
      const guard = async () => {
        if (input.connector_id === undefined ? platformManager(actor) || applicationOrganizations(store, actor).length > 0
          : canManageApplication(actor, (await channelGet(store, 'SELECT * FROM channel_connectors WHERE id=?', text(input.connector_id))) ?? {})) return;
        applicationForbidden();
      };
      if (input.connector_id === undefined) await guard();
      // The grant check is advisory: it never fails a probe whose credentials and bot already work.
      const scopes = async (adapter: FeishuAdapter): Promise<Json> => {
        try { return { scopes: await adapter.scopeCheck() }; } catch (error) {
          if (!(error instanceof HttpError) || !['channel_scope_check_unavailable', 'channel_delivery_failed', 'channel_auth_failed', 'channel_rate_limited'].includes(error.code)) throw error;
          return { scope_error: error.code };
        }
      };
      let adapter: FeishuAdapter;
      if (input.connector_id !== undefined) {
        if (input.app_id !== undefined || input.app_secret !== undefined) fail(400, 'unknown_field');
        const c = (await channelGet(store, 'SELECT * FROM channel_connectors WHERE id=?', text(input.connector_id)));
        if (!c) return fail(404, 'channel_connector_not_found');
        // Inside the transaction below the row stays locked until the update commits.
        const current = async () => {
          await guard();
          if ((await channelGet(store, `SELECT revision FROM channel_connectors WHERE id=?${store.pg.inTransaction ? ' FOR UPDATE' : ''}`, c.id))?.revision !== input.expected_revision) fail(409, 'channel_revision_conflict');
        };
        await current(); adapter = await this.service.adapter(c, current);
        const facts = await adapter.probe();
        let tenantName = c.tenant_name, tenantError = '';
        try {
          const info = await adapter.installationInfo();
          if (info.tenant_key !== c.installation_tenant) fail(403, 'channel_source_mismatch');
          tenantName = info.tenant_name || tenantName;
        } catch (error) {
          // A display-name lookup must not invalidate working bot credentials or swallow a live permission/revision change.
          if (!(error instanceof HttpError) || !['channel_tenant_unavailable', 'channel_delivery_failed', 'channel_auth_failed', 'channel_rate_limited'].includes(error.code)) throw error;
          tenantError = error.code;
        }
        // Check grants before the update below can advance the revision this request's guard compares against.
        const grants = await scopes(adapter);
        let revision = c.revision;
        // Preserve a newer application label on lookup failure, while bot-only connections can still refresh their name.
        const preserve = facts.app_error && c.app_name_source === 'application' && c.app_name;
        const name = String(preserve ? c.app_name : facts.name || c.app_name);
        const nameSource = preserve || !facts.name ? c.app_name_source : String(facts.name_source);
        await channelTransaction(store, async () => {
          await current();
          await channelRun(store, 'UPDATE channel_connectors SET app_name=?,tenant_name=?,app_name_source=? WHERE id=?', name, tenantName, nameSource, c.id);
          if (c.bot_open_id !== facts.bot_open_id) {
            await channelRun(store, 'UPDATE channel_connectors SET bot_open_id=?,revision=revision+1 WHERE id=? AND revision=?', String(facts.bot_open_id), c.id, c.revision);
            store.audit(actor.principal_id, 'channel.connector.bot_detected', c.id);
            revision++;
          }
          await channelSourcesChanged(store);
        });
        return { ...facts, name, name_source: nameSource, tenant_name: tenantName, ...(tenantError ? { tenant_error: tenantError } : {}), ...grants, revision, state: 'verified', event_delivery_verified: false };
      } else {
        // Only enterprise apps can authenticate before their first installation ticket arrives.
        adapter = new FeishuAdapter({ app_id: text(input.app_id, 200), application_type: 'enterprise' },
          { app_secret: text(input.app_secret, 4096) }, this.service.options.fetch, guard);
      }
      const facts = await adapter.probe();
      return { ...facts, ...await scopes(adapter), state: 'verified', event_delivery_verified: false };
    }
    const receipt = /^\/api\/channels\/operations\/([a-f0-9]{48})$/.exec(path);
    if (receipt && method === 'GET') {
      const row = (await channelGet(store, 'SELECT * FROM channel_control_operations WHERE id=?', receipt[1]!));
      if (!row) return fail(404, 'channel_operation_not_found');
      // An app's save receipt is readable by the app's managers.
      const result = JSON.parse(row.receipt), saved = !row.project_id && result.connector_id ? (await channelGet(store, 'SELECT * FROM channel_connectors WHERE id=?', String(result.connector_id))) : undefined;
      if (row.project_id) authorize(actor, 'config.write', { project_id: row.project_id });
      else if (!saved || !canManageApplication(actor, saved)) authorize(actor, 'platform.manage');
      return result;
    }
    const profile = /^\/api\/channels\/bindings\/([a-f0-9]{48})\/name$/.exec(path);
    if (profile && method === 'POST') {
      fields(input, []);
      // A Feishu binding of the actor that is active and not expired, as the identity directory has it now.
      const live = (id: string) => {
        const found = store.directory.identity(id);
        return found && found.principal_id === actor.principal_id && found.provider === 'feishu' && found.host === 'open.feishu.cn' && found.status === 'active' &&
          (found.expires_at === null || found.expires_at > Date.now()) ? found : undefined;
      };
      const identity = live(profile[1]!);
      if (!identity) return fail(404, 'identity_not_found');
      const c = (await channelGet(store, "SELECT * FROM channel_connectors WHERE id||':'||app_id=? AND provider='feishu' AND enabled=1", identity.connector));
      if (!c) return fail(403, 'channel_connector_inactive');
      // An installation token cannot look up another enterprise's external users.
      if (identity.external_tenant !== c.installation_tenant) return fail(403, 'channel_user_name_unavailable');
      const guard = async () => {
        assertCurrent(actor);
        const current = await this.service.connectorNow(c.id);
        if (current.revision !== c.revision) fail(409, 'channel_configuration_changed');
        const now = live(identity.id);
        if (!now || now.connector !== identity.connector || now.external_tenant !== identity.external_tenant || now.external_actor !== identity.external_actor)
          fail(403, 'external_binding_required');
      };
      let name: string;
      try { name = await (await this.service.adapter(c, guard)).userName(identity.external_actor); }
      catch (error) {
        if (!(error instanceof HttpError) || !['channel_delivery_rejected', 'channel_delivery_failed', 'channel_auth_failed', 'channel_rate_limited'].includes(error.code)) throw error;
        return fail(502, 'channel_user_name_unavailable');
      }
      store.checkAuthorization();
      await store.pg.transaction(async sql => {
        // The locked row, not the directory: a change another process committed just now counts.
        const [row] = await sql`SELECT * FROM external_identities WHERE id = ${identity.id} FOR UPDATE`;
        await guard();
        if (!row || row.principal_id !== actor.principal_id || row.status !== 'active' || row.connector !== identity.connector || row.external_tenant !== identity.external_tenant ||
          row.external_actor !== identity.external_actor || row.expires_at && row.expires_at.getTime() <= Date.now()) fail(403, 'external_binding_required');
        await sql`UPDATE external_identities SET display_name = ${name} WHERE id = ${identity.id}`;
        await store.changes.changed('external_identities');
      });
      return { id: identity.id, display_name: name };
    }
    if (path === '/api/channels/bindings' && method === 'GET') {
      // The connections are few: one query, matched to each identity by its `<connector>:<app_id>` key.
      const connections = new Map((await channelAll(store, 'SELECT id,app_id,app_name,tenant_name,owner_tenant,owner_tenants,enabled,installation_tenant FROM channel_connectors'))
        .map(({ id, app_id, ...c }) => [id + ':' + app_id, c]));
      const proof = await githubProof(store, actor.principal_id);
      const hasOrgProjects = (tenants: readonly string[]): boolean => {
        if (!tenants.length) return true;
        try {
          const confined = confineActor(resolvePrincipalActor(store, actor.principal_id, null, undefined, 'web'), tenants);
          return effectiveRepositories(store, confined).length > 0;
        } catch { return false; }
      };
      return {
      bindings: store.directory.identities(actor.principal_id).filter(e => e.provider === 'feishu').sort((a, b) => a.id < b.id ? -1 : 1).map(e => {
        const c = connections.get(e.connector);
        const canRead = e.status === 'active' && (e.expires_at === null || e.expires_at > Date.now()) && e.host === 'open.feishu.cn' && c?.enabled === 1 && e.external_tenant === c.installation_tenant;
        const orgNames = applicationOrganizationsView(store, c).map(o => o.name);
        return { id: e.id, provider: e.provider, connector: e.connector, external_tenant: e.external_tenant, external_actor: e.external_actor, display_name: e.display_name,
          status: e.status, verified_at: e.verified_at, expires_at: e.expires_at, app_name: c?.app_name ?? null, tenant_name: c?.tenant_name ?? null,
          connection_enabled: c?.enabled ?? null, can_read_name: canRead ? 1 : 0, organization_name: orgNames.join('、'), organizations: orgNames };
      }),
      // Public identifiers let users bind before receiving any project grants; restricted apps only to allowlisted-org members (#424, #293).
      applications: (await channelAll(store, 'SELECT id,app_id,app_name,tenant_name,owner_tenant,owner_tenants FROM channel_connectors WHERE enabled=1 ORDER BY created_at,id'))
        .filter(c => applicationVisible(store, actor.principal_id, c)).map(({ owner_tenant: _ot, owner_tenants: _ots, ...c }) => {
          const tenants = applicationTenants({ owner_tenant: _ot, owner_tenants: _ots });
          const orgNames = applicationOrganizationsView(store, { owner_tenant: _ot, owner_tenants: _ots }).map(o => o.name);
          return { ...c,
            organization: orgNames.length ? orgNames.join('、') : null,
            organizations: orgNames,
            has_org_projects: tenants.length ? hasOrgProjects(tenants) : true,
            chat_url: 'https://applink.feishu.cn/client/bot/open?appId=' + encodeURIComponent(c.app_id) };
        }),
      github_proof_state: proof?.state ?? null,
      can_manage_applications: await applicationConsole(store, actor),
    };
    }
    if (path === '/api/channels/connectors' && method === 'GET') {
      if (!await applicationConsole(store, actor)) return applicationForbidden();
      const rows = (await channelAll(store, 'SELECT * FROM channel_connectors ORDER BY created_at,id')).filter(c => canManageApplication(actor, c));
      // Each count is one query over all connections.
      const count = async (sql: string) => new Map((await channelAll(store, sql)).map(row => [String(row.connector_id), Number(row.n)]));
      const queued = await count("SELECT connector_id,count(*) n FROM channel_inbox WHERE state IN ('queued','submitted') GROUP BY connector_id");
      const failed = await count("SELECT connector_id,count(*) n FROM channel_outbox WHERE state='failed' GROUP BY connector_id");
      return { connectors: await Promise.all(rows.map(async c => {
        const tenants = applicationTenants(c);
        const owners = applicationOrganizationsView(store, c);
        return { ...c, capabilities: (await this.service.adapter(c)).capabilities,
          owner: owners.length === 1 ? owners[0]! : null,
          owners,
          owner_tenants: tenants,
          organization_name: applicationOrganizationLabel(store, c),
          creator: c.created_by ? store.directory.user(String(c.created_by))?.username ?? null : null,
          callback_path: '/hooks/feishu/' + c.id, health: { enabled: !!c.enabled, connection_state: c.connection_state, last_received_at: c.last_received_at, last_error: c.last_error,
            queued: queued.get(String(c.id)) ?? 0, failed: failed.get(String(c.id)) ?? 0 } };
      })) };
    }
    const match = /^\/api\/channels\/connectors\/([a-f0-9]{48})(?:\/(outbox|events))?$/.exec(path);
    if (path === '/api/channels/connectors' && method === 'POST' || match && !match[2] && method === 'PATCH') {
      // Accept the retired actor_tenants field from older clients without applying an enterprise restriction.
      fields(input, ['app_id', 'installation_tenant', 'actor_tenants', 'bot_open_id', 'application_type', 'transport', 'enabled', 'credentials', 'expected_revision', 'owner_tenant', 'owner_tenants']);
      const current = match ? (await channelGet(store, 'SELECT * FROM channel_connectors WHERE id=?', match[1]!)) : undefined;
      if (match && !current) return fail(404, 'channel_connector_not_found');
      const parseOwnerTenants = (value: unknown): string[] => {
        if (!Array.isArray(value) || value.length > 100) return fail(400, 'invalid_field', 'owner_tenants');
        return normalizeOwnerTenants(value.map(item => text(item, 200)));
      };
      const fromSingle = input.owner_tenant === undefined ? undefined
        : input.owner_tenant === null || input.owner_tenant === '' ? [] : [text(input.owner_tenant, 200)];
      const fromMulti = input.owner_tenants === undefined ? undefined : parseOwnerTenants(input.owner_tenants);
      if (fromSingle !== undefined && fromMulti !== undefined && JSON.stringify(fromSingle) !== JSON.stringify(fromMulti)) {
        fail(400, 'invalid_field', 'owner_tenants');
      }
      const requestedTenants = fromMulti ?? fromSingle;
      const scopeField = fromMulti !== undefined ? 'owner_tenants' : 'owner_tenant';
      const currentTenants = current ? applicationTenants(current) : [];
      const nextTenants = requestedTenants ?? currentTenants;
      const scopeChanged = Boolean(current && JSON.stringify(nextTenants) !== JSON.stringify(currentTenants));
      const permitted = async () => {
        const saved = current && (await channelGet(store, 'SELECT * FROM channel_connectors WHERE id=?', current.id));
        if (saved) {
          if (!canManageApplication(actor, saved)) applicationForbidden();
          if (scopeChanged && !platformManager(actor)) fail(403, 'channel_application_forbidden', scopeField);
          return;
        }
        if (current) applicationForbidden();
        if (nextTenants.length === 1) {
          if (!platformManager(actor) && !canAddApplication(actor, nextTenants[0]!)) applicationForbidden();
        } else if (!platformManager(actor)) {
          applicationForbidden();
        }
      };
      await permitted();
      // App ID and installation remain immutable after creation for everyone; scope may be adjusted in-place only by super_admin (#293).
      if (current) for (const [key, value] of [['app_id', current.app_id], ['installation_tenant', current.installation_tenant]] as const)
        if (input[key] !== undefined && input[key] !== value) fail(400, 'channel_application_immutable', key);
      if (!current || scopeChanged) {
        for (const tenantId of nextTenants) {
          if (!store.directory.tenant(tenantId)) fail(404, 'organization_not_found', scopeField);
        }
      }
      const owner = nextTenants[0] ?? '';
      const ownerTenantsJson = JSON.stringify(nextTenants);
      const expected = current?.revision ?? 0;
      if (input.expected_revision !== expected) fail(409, 'channel_revision_conflict');
      const get = (key: string) => input[key] ?? current?.[key];
      const app = current ? String(current.app_id) : text(input.app_id, 200);
      const type = get('application_type'), transport = get('transport'), enabled = input.enabled ?? (current ? !!current.enabled : false);
      if (!['enterprise', 'saas'].includes(String(type)) || !['http', 'websocket'].includes(String(transport)) || transport === 'websocket' && type !== 'enterprise') fail(400, 'channel_transport_invalid');
      if (typeof enabled !== 'boolean') fail(400, 'channel_enabled_invalid');
      // Whoever holds an HTTP app's verification secrets can forge any member's message; only platform administrators run one.
      const platformOnly = type !== 'enterprise' || transport !== 'websocket';
      if (platformOnly && !platformManager(actor)) fail(403, 'channel_transport_forbidden', 'transport');
      let credential = current?.credential_ref;
      const id = current?.id ?? randomId(), operation = randomId();
      // Inside the transaction below the row stays locked until the update commits.
      const guard = async () => {
        await permitted();
        if (platformOnly && !platformManager(actor)) fail(403, 'channel_transport_forbidden', 'transport');
        if (current && (await channelGet(store, `SELECT revision FROM channel_connectors WHERE id=?${store.pg.inTransaction ? ' FOR UPDATE' : ''}`, id))?.revision !== expected) fail(409, 'channel_revision_conflict');
      };
      const previous = current ? (await channelGet(store, 'SELECT sealed FROM channel_credentials WHERE id=?', current.credential_ref)) : undefined;
      const secret: Json = previous ? store.secrets.open(previous.sealed, 'channel-credential:' + current!.credential_ref) : {};
      if (input.credentials !== undefined) {
        const value = input.credentials as Json;
        if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'channel_credentials_required');
        fields(value, ['app_secret', 'verification_token', 'encrypt_key']);
        for (const key of ['app_secret', 'verification_token', 'encrypt_key']) if (value[key] !== undefined) secret[key] = text(value[key], 4096);
      }
      if (!previous && input.credentials === undefined) fail(400, 'channel_credentials_required');
      text(secret.app_secret, 4096);
      if (transport === 'http' && (!secret.verification_token || !secret.encrypt_key)) fail(400, 'channel_http_credentials_required');
      // An enterprise token identifies its installation; store apps need an explicit installation before token exchange.
      const changedType = current && current.application_type !== type;
      const suppliedInstallation = input.installation_tenant ?? (changedType ? undefined : current?.installation_tenant);
      const installationInfo = suppliedInstallation === undefined && type === 'enterprise'
        ? await new FeishuAdapter({ app_id: app, application_type: type }, secret, this.service.options.fetch, guard).installationInfo()
        : undefined;
      const installation = installationInfo?.tenant_key ?? text(suppliedInstallation);
      if (current && installation !== current.installation_tenant) fail(400, 'channel_application_immutable', 'installation_tenant');
      // Older API clients may supply an ID; the wizard always discovers it from the effective credentials.
      let bot = input.bot_open_id === undefined ? current?.bot_open_id ?? '' : text(input.bot_open_id);
      const changedSource = changedType;
      let appName = changedSource ? '' : current?.app_name ?? '';
      let appNameSource = changedSource ? '' : current?.app_name_source ?? '';
      const tenantName = installationInfo?.tenant_name ?? (changedSource ? '' : current?.tenant_name ?? '');
      if (input.bot_open_id === undefined && (!current || input.credentials !== undefined || changedSource || !bot)) {
        if (type === 'enterprise') {
          const facts = await new FeishuAdapter({ app_id: app, application_type: type }, secret, this.service.options.fetch, guard).probe();
          bot = String(facts.bot_open_id);
          if (!facts.app_error || appNameSource !== 'application' || !appName) {
            appName = String(facts.name || appName);
            if (facts.name) appNameSource = String(facts.name_source);
          }
        }
        // A store app must first save its callback configuration and receive an installation ticket.
        else if (!current || changedSource) bot = '';
      }
      const result = await channelTransaction(store, async () => {
        await guard();
        // Two saves of one installation through different connections take turns, so the second sees the first's row.
        await lockChannelKey(store, 'installation:' + app + ':' + installation);
        if (await channelGet(store, 'SELECT 1 FROM channel_connectors WHERE app_id=? AND installation_tenant=? AND id<>?', app, installation, id)) fail(409, 'channel_installation_conflict');
        if (input.credentials !== undefined) {
          credential = randomId(); await channelRun(store, 'INSERT INTO channel_credentials VALUES(?,?)', credential, store.secrets.seal(secret, 'channel-credential:' + credential));
        }
        if (!credential) fail(400, 'channel_credentials_required');
        if (current) {
          if (!(await channelRun(store, 'UPDATE channel_connectors SET app_id=?,installation_tenant=?,bot_open_id=?,application_type=?,transport=?,credential_ref=?,enabled=?,owner_tenant=?,owner_tenants=?,revision=revision+1 WHERE id=? AND revision=?',
            app, installation, bot, String(type), String(transport), credential, Number(enabled), owner, ownerTenantsJson, id, expected)).changes) fail(409, 'channel_revision_conflict');
          if (current.credential_ref !== credential) await channelRun(store, 'DELETE FROM channel_credentials WHERE id=?', current.credential_ref);
        } else {
          const now = Date.now();
          await channelRun(store, 'INSERT INTO channel_connectors(id,provider,app_id,installation_tenant,bot_open_id,application_type,transport,credential_ref,enabled,revision,created_at,owner_tenant,owner_tenants,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
            id, 'feishu', app, installation, bot, String(type), String(transport), credential, Number(enabled), 1, now, owner, ownerTenantsJson, actor.principal_id);
          // Reconnecting the same app/installation revives chats paused by a prior connector deletion
          // without reviving chats archived or removed by Feishu events.
          for (const chat of await channelAll(store, "SELECT id FROM channel_chats WHERE provider='feishu' AND app_id=? AND installation_tenant=? AND state='connector_deleted'", app, installation)) {
            await channelRun(store, "UPDATE channel_chats SET connector_id=?,state='active',context_revision=context_revision+1 WHERE id=?", id, chat.id);
            await channelRun(store, "UPDATE channel_sync_jobs SET state='pending',last_error=NULL,updated_at=? WHERE chat_id=? AND state='paused' AND last_error='connector_deleted'", now, chat.id);
          }
        }
        await channelRun(store, 'UPDATE channel_connectors SET app_name=?,tenant_name=?,app_name_source=? WHERE id=?', appName, tenantName, appNameSource, id);
        await channelSourcesChanged(store);
        store.audit(actor.principal_id, 'channel.connector.updated', id);
        if (scopeChanged) {
          store.audit(actor.principal_id, 'channel.connector.scope_updated', `${id}: ${currentTenants.join(',') || 'platform'} -> ${nextTenants.join(',') || 'platform'}`);
        }
        const receipt = { operation_id: operation, state: 'succeeded', connector_id: id, revision: expected + 1 };
        await channelRun(store, 'INSERT INTO channel_control_operations(id,project_id,receipt) VALUES(?,NULL,?)', operation, JSON.stringify(receipt));
        return receipt;
      });
      if (scopeChanged) {
        sshAccess.reconcile();
        secretAccess.reconcile();
      }
      if (current && !enabled) {
        for (const row of (await channelAll(store, 'SELECT id FROM channel_chats WHERE connector_id=?', id))) {
          this.service.topicSummaries.cancelChat(String(row.id));
        }
      }
      return result;
    }
    if (match && !match[2] && method === 'DELETE') {
      fields(input, ['expected_revision']);
      const current = (await channelGet(store, 'SELECT * FROM channel_connectors WHERE id=?', match[1]!));
      if (!current) return fail(404, 'channel_connector_not_found');
      if (!canManageApplication(actor, current)) return applicationForbidden();
      if (input.expected_revision !== current.revision) fail(409, 'channel_revision_conflict');
      const disabledChats: string[] = [];
      // The principals the connection's groups act as (their bindings' and their employees'), and its people's identities.
      const servicePrincipals = async () => (await channelAll(store, `SELECT principal_id FROM channel_service_bindings WHERE chat_id IN (SELECT id FROM channel_chats WHERE connector_id=?)
        UNION SELECT principal_id FROM channel_employee_grants WHERE chat_id IN (SELECT id FROM channel_chats WHERE connector_id=?) ORDER BY 1`, current.id, current.id))
        .map(row => String(row.principal_id));
      const services = await servicePrincipals(), connectorKey = current.id + ':' + current.app_id;
      store.checkAuthorization();
      const result = await store.pg.transaction(async sql => {
        // Their authority goes first, then the connection's rows, whose checks decide: a conflict rolls it back.
        await sql`UPDATE scoped_grants SET revoked_at = now() WHERE principal_id = ANY(${services}::text[]) AND revoked_at IS NULL`;
        await sql`UPDATE principals SET active = false, authorization_revision = authorization_revision + 1 WHERE id = ANY(${services}::text[])`;
        const people = await sql`UPDATE external_identities SET status = 'revoked' WHERE provider = 'feishu' AND connector = ${connectorKey}
          AND status = 'active' RETURNING principal_id`;
        await raiseRevisions(sql, [...new Set(people.map(row => String(row.principal_id)))]);
        await store.changes.changed('scoped_grants', 'principals', 'external_identities');
        // The groups' consolidation state goes in this PostgreSQL transaction once the channel checks passed.
        const forgotten: string[] = [];
        const deleted = await channelTransaction(store, async () => {
          // The locked row decides; a binding or grant added to its chats meanwhile shows in the principals compared below.
          const saved = await channelGet(store, 'SELECT * FROM channel_connectors WHERE id=? FOR UPDATE', current.id);
          if (!saved) return fail(404, 'channel_connector_not_found');
          if (!canManageApplication(actor, saved)) return applicationForbidden();
          if (saved.revision !== input.expected_revision) return fail(409, 'channel_revision_conflict');
          if (JSON.stringify(await servicePrincipals()) !== JSON.stringify(services)) return fail(409, 'channel_configuration_changed');
          const now = Date.now();
          const chatIds = (await channelAll(store, 'SELECT id FROM channel_chats WHERE connector_id=?', saved.id)).map(r => String(r.id));
          for (const chatId of chatIds) {
            const binding = await channelGet(store, 'SELECT id,principal_id FROM channel_service_bindings WHERE chat_id=?', chatId);
            if (binding) {
              await channelRun(store, 'UPDATE channel_service_bindings SET enabled=0,revision=revision+1,updated_at=? WHERE id=?', now, binding.id);
              disabledChats.push(chatId);
            }
            forgotten.push(chatId);
            for (const grant of await channelAll(store, 'SELECT id,principal_id FROM channel_employee_grants WHERE chat_id=?', chatId)) {
              await channelRun(store, 'UPDATE channel_employee_grants SET enabled=0,revision=revision+1 WHERE id=?', grant.id);
            }
            await channelRun(store, "UPDATE channel_schedules SET state='paused',reason='connector_deleted',revision=revision+1,updated_at=? WHERE chat_id=? AND state='active'", now, chatId);
            await channelRun(store, "UPDATE channel_event_subscriptions SET state='paused',reason='connector_deleted',revision=revision+1,updated_at=? WHERE chat_id=? AND state='active'", now, chatId);
            await store.pg.sql`UPDATE notification_outbox SET state='blocked', last_error='connector_deleted'
              WHERE state IN ('pending','retry')
                AND subscription_id IN (SELECT id FROM channel_event_subscriptions WHERE chat_id=${chatId})`;
            await channelRun(store, "UPDATE channel_event_deliveries SET state='suppressed',reason='connector_deleted',updated_at=? WHERE chat_id=? AND state='pending'", now, chatId);
            await channelRun(store, "UPDATE channel_sync_jobs SET state='paused',lease_token=NULL,lease_until=0,last_error='connector_deleted' WHERE chat_id=?", chatId);
            await clearChatTopicSummaries(store, chatId);
            await channelRun(store, "UPDATE channel_chats SET state=CASE WHEN state='active' THEN 'connector_deleted' ELSE state END,context_revision=context_revision+1 WHERE id=?", chatId);
          }
          await channelRun(store, 'DELETE FROM channel_oauth_links WHERE challenge_hash IN (SELECT challenge_hash FROM channel_bind_requests WHERE connector_id=?)', saved.id);
          await channelRun(store, 'DELETE FROM channel_bind_requests WHERE connector_id=?', saved.id);
          await channelRun(store, "UPDATE channel_inbox SET state='failed',error='channel_connector_deleted' WHERE connector_id=? AND state IN ('queued','submitted')", saved.id);
          await channelRun(store, "UPDATE channel_outbox SET state='failed',last_error='channel_connector_deleted' WHERE connector_id=? AND state IN ('queued','retry','sending','registered')", saved.id);
          await channelRun(store, "UPDATE channel_reactions SET state='done',last_error='channel_connector_deleted' WHERE source_event IN (SELECT id FROM channel_inbox WHERE connector_id=?) AND state IN ('pending','adding','removing')", saved.id);
          await this.service.members.forgetConnector(saved.id);
          await store.pg.sql`DELETE FROM notification_channel_limits WHERE connector_id=${saved.id}`;
          await channelRun(store, 'DELETE FROM channel_connectors WHERE id=? AND revision=?', saved.id, saved.revision);
          await channelRun(store, 'DELETE FROM channel_credentials WHERE id=?', saved.credential_ref);
          await channelSourcesChanged(store);
          store.audit(actor.principal_id, 'channel.connector.deleted', saved.id);
          return { deleted: true, connector_id: saved.id };
        });
        for (const chatId of forgotten) await deleteConsolidationScope(store, 'group_assistant', chatId);
        return deleted;
      });
      for (const chatId of disabledChats) this.service.serviceBindings.onDisabled?.(chatId);
      return result;
    }
    if (!match) return fail(404, 'channel_endpoint_not_found');
    const c = (await channelGet(store, 'SELECT * FROM channel_connectors WHERE id=?', match[1]!));
    if (!c) return fail(404, 'channel_connector_not_found');
    if (!canManageApplication(actor, c)) return applicationForbidden();
    if (method === 'GET' && match[2] === 'outbox') {
      const deliveries = await channelAll(store, 'SELECT id,state,attempts,last_error,remote_message_id,created_at FROM channel_outbox WHERE connector_id=? ORDER BY created_at DESC LIMIT 100', c.id);
      const parts = new Map<string, Row[]>();
      for (const { outbox_id, ...part } of deliveries.length ? await channelAll(store, 'SELECT outbox_id,part,state,first_attempt,remote_id FROM channel_outbox_parts WHERE outbox_id=ANY(?::text[]) ORDER BY outbox_id,part',
        deliveries.map(row => String(row.id))) : []) parts.set(String(outbox_id), [...parts.get(String(outbox_id)) ?? [], part]);
      return { deliveries: deliveries.map(row => ({ ...row, parts: parts.get(String(row.id)) ?? [] })) };
    }
    if (method === 'GET' && match[2] === 'events') return { operations: (await channelAll(store, `SELECT i.id AS operation_id,i.state,i.error,i.conversation_id,i.message_id,i.created_at,
      r.state AS reaction_state,r.last_error AS reaction_error FROM channel_inbox i LEFT JOIN channel_reactions r ON r.source_event=i.id
      WHERE i.connector_id=? ORDER BY i.created_at DESC LIMIT 100`, c.id)) };
    return fail(404, 'channel_endpoint_not_found');
  }
}
