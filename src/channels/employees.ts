import type { Store, Row } from '../storage/database.js';
import { assertCurrent, authorize, changeAuthority, listEffectiveProjectAccess, narrowActor, resolvePrincipalActor, restrictActor, type ActorContext } from '../identity/authorization.js';
import { fail, fields, randomId, text, type Json } from '../core/security.js';
import { SingleFlightRunner } from '../core/single-flight.js';
import { liveRoleConfiguration } from '../roles/definition.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { roleTaskCaller, taskSourceGuard, type TaskCaller } from '../tasks/management.js';
import type { FeishuAdapter } from './feishu.js';
import type { ChannelEvent } from './types.js';
import { chatProfiles } from './profiles.js';
import { clearChatTopicSummaries } from './ledger.js';
import { channelGet, channelRun, channelTransaction } from './repo.js';
import { channelAll } from './repo.js';

const capabilities = ['tasks.read', 'tasks.manage_own', 'knowledge.read', 'knowledge.write'];
const audienceTtl = 5 * 60_000;
export const AUDIENCE_FAILURE_BACKOFF_MS = 30_000;
/** Legacy group employees (before service role bindings, #312), Feishu identities and group membership snapshots.
 * New groups bind a service role instead (service-bindings.ts); an employee grant now only authorizes the tasks it created. */
export class ChannelEmployees {
  private readonly pending = new Map<string, Promise<void>>();
  private readonly tickRunner: SingleFlightRunner;
  private stopped = false;
  /** Set by the channel service: tasks a group binding delegated are checked against that binding (one source guard per store). */
  bindingGuard?: (origin: Row) => void | Promise<void>;
  constructor(readonly store: Store, readonly adapter: (connector: Row, guard: () => void) => FeishuAdapter) {
    taskSourceGuard(store, origin => this.guardOrigin(origin));
    this.tickRunner = new SingleFlightRunner(() => this.runTick(), {
      isStopped: () => this.stopped,
    });
  }
  close(): void { this.stopped = true; this.tickRunner.stop(); }
  drain(): Promise<void> { return this.tickRunner.drain(); }
  async chat(id: string): Promise<Row> {
    // The chat and its connector in one query; the connector's columns come back as one JSON object.
    const found = await channelGet(this.store, 'SELECT h.*,(SELECT row_to_json(c) FROM channel_connectors c WHERE c.id=h.connector_id) AS connector_row FROM channel_chats h WHERE h.id=?', id);
    if (!found) return fail(404, 'channel_chat_not_found');
    const { connector_row: connector, ...chat } = found, c = connector === null || connector === undefined ? undefined : JSON.parse(String(connector)) as Row;
    if (this.stopped || chat.state !== 'active' || !c?.enabled || c.provider !== chat.provider || c.app_id !== chat.app_id || c.installation_tenant !== chat.installation_tenant) fail(403, 'channel_employee_source_inactive');
    return { ...chat, connector: c };
  }
  // One account may hold several Feishu identities for the same app (for example in two enterprises); a known speaker selects its own.
  private binding(chat: Row, principal: string, binding?: string, subject?: { actor: string; tenant: string }): Row {
    const row = this.store.directory.identities(principal).filter(r => r.provider === 'feishu' && r.host === 'open.feishu.cn' && r.status === 'active')
      .find(r => (!binding || r.id === binding) && (!subject || r.external_actor === subject.actor && r.external_tenant === subject.tenant)
        && r.connector.endsWith(':' + chat.app_id) && (!r.expires_at || r.expires_at > Date.now()));
    if (!row) return fail(403, 'external_binding_required'); return { ...row };
  }
  /** The principal's active Feishu identity for this chat's application. */
  feishuIdentity(chat: Row, principal: string, subject?: { actor: string; tenant: string }): Row { return this.binding(chat, principal, undefined, subject); }
  private groupBindingIdentities(chat: Row, principal: string): Row[] {
    const connector = chat.connector_id + ':' + chat.app_id;
    return this.store.directory.identities(principal).filter(r => r.provider === 'feishu' && r.host === 'open.feishu.cn' && r.connector === connector &&
      r.status === 'active' && (r.expires_at === null || r.expires_at > Date.now())).map(r => ({ external_actor: r.external_actor, external_tenant: r.external_tenant }));
  }
  hasGroupBindingIdentity(chat: Row, principal: string): boolean {
    return this.groupBindingIdentities(chat, principal).length > 0;
  }
  isActivePersonalIdentity(chat: Row, principal: string, owner: { actor_id: string; actor_tenant: string }): boolean {
    const connector = chat.connector_id + ':' + chat.app_id;
    const now = Date.now();
    return this.store.directory.identities(principal).some(r =>
      r.provider === 'feishu' && r.host === 'open.feishu.cn' && r.connector === connector &&
      r.external_actor === owner.actor_id && r.external_tenant === owner.actor_tenant &&
      r.status === 'active' && (r.expires_at === null || r.expires_at > now),
    );
  }
  assertGroupBindingIdentity(chat: Row, principal: string): void {
    if (!this.groupBindingIdentities(chat, principal).length) fail(403, 'external_binding_required');
  }
  async assertGroupBindingMember(chat: Row, principal: string): Promise<void> {
    const identities = this.groupBindingIdentities(chat, principal);
    if (!identities.length) fail(403, 'external_binding_required');
    const members = await this.audience(chat);
    if (!identities.some(i => members.some(m => m.id === i.external_actor && m.tenant === i.external_tenant)))
      fail(403, 'channel_employee_member_required');
  }
  /** Zero-network check against the cached fresh group member snapshot. */
  async cachedGroupMembership(chat: Row, principal: string): Promise<'member' | 'non_member' | 'unknown'> {
    if (chat.chat_type !== 'group' || chat.state !== 'active') return 'non_member';
    const identities = this.groupBindingIdentities(chat, principal);
    if (!identities.length) return 'non_member';
    const row = await channelGet(this.store, 'SELECT members,verified_until FROM channel_audiences WHERE chat_id=?', chat.id);
    if (!row?.members || Number(row.verified_until) <= Date.now()) return 'unknown';
    const members = this.store.secrets.open(row.members, 'channel-audience:' + chat.id).members as { id: string; tenant: string }[];
    return identities.some(i => members.some(m => m.id === i.external_actor && m.tenant === i.external_tenant)) ? 'member' : 'non_member';
  }
  /**
   * Resolves whether `principal` is currently a verified Feishu member of `chat`.
   * Uses the cached fresh snapshot first (zero network); when uncached, expired or invalidated,
   * refreshes via `verifyForVisibility` (single-flight + optional failure backoff) and fails closed to `'non_member'`.
   */
  async resolveGroupMembership(chat: Row, principal: string, options: { backoffMs?: number } = {}): Promise<'member' | 'non_member'> {
    const cached = await this.cachedGroupMembership(chat, principal);
    if (cached !== 'unknown') return cached;
    try {
      await this.verifyForVisibility(String(chat.id), options);
      await this.assertGroupBindingMember(chat, principal);
      return 'member';
    } catch {
      return 'non_member';
    }
  }
  private async maintainer(grant: Row, chat: Row): Promise<Row> {
    const actor = resolvePrincipalActor(this.store, grant.maintainer_id, null, grant.project_id, 'service');
    authorize(actor, 'config.write', { project_id: grant.project_id });
    for (const cap of JSON.parse(grant.capabilities)) authorize(actor, cap, { project_id: grant.project_id });
    const [policy, config] = await Promise.all([readPolicy(this.store, grant.project_id), liveRoleConfiguration(this.store, grant.project_id)]);
    if (!policy?.enabled) fail(403, 'channel_employee_project_inactive');
    const role = config.roles.find(r => r.role_id === grant.role_id && r.enabled);
    if (!role || role.kind === 'evaluator') fail(403, 'channel_employee_role_unavailable');
    return this.binding(chat, grant.maintainer_id, grant.binding_id);
  }
  /** Called in the verified ingress transaction before ACK, so old tokens cannot race audience changes. */
  async invalidate(chat: string, reason: string): Promise<void> {
    await channelRun(this.store, `INSERT INTO channel_audiences(chat_id,last_error) VALUES(?,?) ON CONFLICT(chat_id)
      DO UPDATE SET revision=channel_audiences.revision+1,verified_until=0,last_error=excluded.last_error`, chat, reason);
    // Group member join/leave refreshes the membership snapshot only; do not purge topic summaries (#1508).
    if (reason !== 'audience_changed') await clearChatTopicSummaries(this.store, chat);
  }
  private async audience(chat: Row): Promise<{ id: string; tenant: string }[]> {
    const row = (await channelGet(this.store, 'SELECT * FROM channel_audiences WHERE chat_id=?', chat.id));
    if (!row?.members || row.verified_until <= Date.now()) return fail(403, 'channel_employee_revalidation_required');
    return this.store.secrets.open(row.members, 'channel-audience:' + chat.id).members as { id: string; tenant: string }[];
  }
  private async member(chat: Row, id: string, tenant: string): Promise<void> {
    if (!(await this.audience(chat)).some(m => m.id === id && m.tenant === tenant)) fail(403, 'channel_employee_member_required');
  }
  /** Against the last verified member snapshot; call verify() first for a fresh one. */
  async assertMember(chat: Row, id: string, tenant: string): Promise<void> { await this.member(chat, id, tenant); }
  /**
   * Ensures a fresh group member snapshot for conversation visibility checks.
   * Uses per-chat single-flight deduplication and optional failure backoff (bypassed when
   * `audience_changed` explicitly invalidated the snapshot). Fail-closed on any verification error.
   */
  async verifyForVisibility(id: string, options: { backoffMs?: number } = {}): Promise<void> {
    const existing = this.pending.get(id);
    if (existing) return existing;
    const chat = await this.chat(id);
    if (chat.chat_type !== 'group') fail(400, 'channel_employee_group_required');
    const row = await channelGet(this.store, 'SELECT members,verified_until,checked_at,last_error FROM channel_audiences WHERE chat_id=?', id);
    const now = Date.now();
    if (row?.members && Number(row.verified_until) > now) return;
    const backoffMs = options.backoffMs ?? 0;
    if (backoffMs > 0 && row && Number(row.verified_until) === 0 && row.last_error && row.last_error !== 'audience_changed'
      && (now - Number(row.checked_at)) < backoffMs) {
      fail(403, 'channel_employee_revalidation_required');
    }
    await this.verify(id);
  }
  async verify(id: string, force = false): Promise<void> {
    const existing = this.pending.get(id); if (existing) return existing;
    const work = (async () => {
      const chat = await this.chat(id);
      if (chat.chat_type !== 'group') fail(400, 'channel_employee_group_required');
      await channelRun(this.store, 'INSERT OR IGNORE INTO channel_audiences(chat_id) VALUES(?)', id);
      const row = (await channelGet(this.store, 'SELECT * FROM channel_audiences WHERE chat_id=?', id))!;
      if (!force && row.verified_until > Date.now()) return;
      // The list is read with the connector of the check; before it is written, the connector and the snapshot's revision
      // must still be the ones read here (the write itself is conditional on the revision too).
      const check = async () => {
        const current = await this.chat(id);
        if (current.connector.id !== chat.connector.id || current.connector.revision !== chat.connector.revision ||
          (await channelGet(this.store, 'SELECT revision FROM channel_audiences WHERE chat_id=?', id))?.revision !== row.revision) fail(409, 'channel_employee_audience_changed');
      };
      try {
        // The membership snapshot keeps identities only; display names live in the member name cache (ChannelMembers).
        const members = (await this.adapter(chat.connector, () => { if (this.stopped) fail(403, 'channel_employee_source_inactive'); }).audience(chat.chat_id))
          .map(({ id, tenant }) => ({ id, tenant })); await check();
        await channelRun(this.store, 'UPDATE channel_audiences SET members=?,verified_until=?,checked_at=?,last_error=NULL WHERE chat_id=? AND revision=?',
          this.store.secrets.seal({ members }, 'channel-audience:' + id), Date.now() + audienceTtl, Date.now(), id, row.revision);
      } catch (error) {
        await channelRun(this.store, 'UPDATE channel_audiences SET verified_until=0,last_error=?,checked_at=? WHERE chat_id=? AND revision=?',
          (error as any).code ?? 'channel_audience_unavailable', Date.now(), id, row.revision); throw error;
      }
    })().finally(() => { if (this.pending.get(id) === work) this.pending.delete(id); });
    this.pending.set(id, work); return work;
  }
  async configure(actor: ActorContext, id: string, input: Json): Promise<Json> {
    fields(input, ['project_id', 'role_id', 'capabilities', 'participation', 'enabled', 'expected_revision']);
    const project = text(input.project_id), previous = (await channelGet(this.store, 'SELECT * FROM channel_employee_grants WHERE chat_id=? AND project_id=?', id, project));
    authorize(actor, 'config.write', { project_id: project });
    if (input.expected_revision !== (previous?.revision ?? 0)) fail(409, 'channel_revision_conflict');
    if (typeof input.enabled !== 'boolean') fail(400, 'channel_employee_invalid');
    if (!input.enabled && !previous) fail(404, 'channel_employee_not_found');
    if (!input.enabled && previous) {
      this.store.checkAuthorization();
      await this.store.pg.transaction(async sql => {
        // The principal first, then the employee row whose revision check decides; a conflict rolls the principal back.
        await sql`UPDATE principals SET active = false, authorization_revision = authorization_revision + 1 WHERE id = ${previous.principal_id}`;
        await this.store.changes.changed('principals');
        await channelTransaction(this.store, async () => {
          authorize(actor, 'config.write', { project_id: project });
          if (!(await channelRun(this.store, 'UPDATE channel_employee_grants SET enabled=0,revision=revision+1 WHERE id=? AND revision=?', previous.id, Number(input.expected_revision))).changes) fail(409, 'channel_revision_conflict');
          await clearChatTopicSummaries(this.store, id);
        });
      });
      this.store.audit(actor.principal_id, 'channel.employee.disabled', previous.id, project);
      return { id: previous.id, revision: previous.revision + 1, enabled: false };
    }
    const chat = await this.chat(id), role = text(input.role_id), binding = this.binding(chat, actor.principal_id),participation=input.participation??previous?.participation??'mentions';
    if(!['mentions','questions','all'].includes(participation))fail(400,'channel_participation_invalid');
    if (chat.chat_type !== 'group') fail(400, 'channel_employee_group_required');
    if (!Array.isArray(input.capabilities) || !input.capabilities.includes('tasks.read') || input.capabilities.some(c => !capabilities.includes(String(c))) || new Set(input.capabilities).size !== input.capabilities.length) fail(400, 'channel_employee_capabilities_invalid');
    const grant = { id: previous?.id ?? randomId(), project_id: project, principal_id: previous?.principal_id ?? randomId(), role_id: role,
      maintainer_id: actor.principal_id, binding_id: binding.id, capabilities: JSON.stringify(input.capabilities), revision: (previous?.revision ?? 0) + 1 };
    await this.maintainer(grant, chat); await this.verify(id, true);
    this.store.checkAuthorization();
    // The principal and its grant first, then the employee row in the same PostgreSQL transaction: its revision check
    // decides, and a conflict rolls the principal back. A commit that fails after the row leaves an employee whose
    // principal is missing or unchanged, which `assertGrant` refuses until the next configuration.
    await changeAuthority(this.store, previous ? [grant.principal_id] : [], async sql => {
      const [repository] = await sql`SELECT tenant_id FROM repositories WHERE id = ${project}`;
      const tenant = repository?.tenant_id ?? null;
      await sql`INSERT INTO principals (id, kind, project_id, tenant_id, maintenance) VALUES (${grant.principal_id}, 'service', ${project}, ${tenant}, ${'channel:' + id})
        ON CONFLICT (id) DO UPDATE SET active = true, tenant_id = excluded.tenant_id, maintenance = excluded.maintenance`;
      // No platform/configuration/grant-management or project-wide task-write capability.
      await sql`DELETE FROM scoped_grants WHERE principal_id = ${grant.principal_id}`;
      await sql`INSERT INTO scoped_grants (id, principal_id, tenant_id, project_id, scope, role, capabilities, source, grantor_id, policy, evidence, verified_at)
        VALUES (${randomId()}, ${grant.principal_id}, ${tenant}, ${project}, 'project', 'service', ${sql.json(input.capabilities as string[])}, 'explicit_delegation',
          ${actor.principal_id}, 'channel_employee', ${'channel:' + id}, now())`;
      await this.store.changes.changed('principals', 'scoped_grants');
      await channelTransaction(this.store, async () => {
        assertCurrent(actor); const currentChat = await this.chat(id); await this.maintainer(grant, currentChat); await this.member(currentChat, binding.external_actor, binding.external_tenant);
        if (((await channelGet(this.store, 'SELECT revision FROM channel_employee_grants WHERE chat_id=? AND project_id=? FOR UPDATE', id, project))?.revision ?? 0) !== input.expected_revision) fail(409, 'channel_revision_conflict');
        await channelRun(this.store, `INSERT INTO channel_employee_grants VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
          role_id=excluded.role_id,maintainer_id=excluded.maintainer_id,binding_id=excluded.binding_id,capabilities=excluded.capabilities,enabled=excluded.enabled,revision=excluded.revision,participation=excluded.participation`,
          grant.id, id, project, grant.principal_id, role, actor.principal_id, binding.id, grant.capabilities, 1, grant.revision, Date.now(),participation);
        await clearChatTopicSummaries(this.store, id);
      });
    });
    this.store.audit(actor.principal_id, 'channel.employee.configured', grant.id, project);
    return { id: grant.id, revision: grant.revision, enabled: true, conversation_id: id, principal_id: grant.principal_id };
  }
  async assertGrant(grant: Row): Promise<Row> {
    const current = (await channelGet(this.store, 'SELECT * FROM channel_employee_grants WHERE id=? AND enabled=1', grant.id));
    if (!current) return fail(403, 'channel_employee_disabled');
    const chat = await this.chat(current.chat_id), binding = await this.maintainer(current, chat);
    await this.member(chat, binding.external_actor, binding.external_tenant);
    const actor = narrowActor(resolvePrincipalActor(this.store, current.principal_id, null, current.project_id, 'service'), JSON.parse(current.capabilities));
    for (const cap of JSON.parse(current.capabilities)) authorize(actor, cap, { project_id: current.project_id });
    return current;
  }
  /** The original accepted envelope fixes the real sender; neither tool args nor task input can replace it. */
  async currentMessage(chat:Row,event:ChannelEvent):Promise<void>{
    const current=(await channelGet(this.store, 'SELECT * FROM channel_messages WHERE chat_id=? AND message_id=?',chat.id,event.message_id));
    if(!current||current.deleted||current.sensitive)return fail(403,'channel_source_message_unavailable');
    const payload=this.store.secrets.open(current.payload,'channel-message:'+chat.id+':'+event.message_id);
    if(current.sender_id!==event.actor_id||current.sender_tenant!==event.actor_tenant||payload.content!==event.content)fail(403,'channel_source_message_changed');
  }
  private async receipt(chat: Row, source: string, currentMember = true): Promise<ChannelEvent> {
    const row = (await channelGet(this.store, 'SELECT * FROM channel_inbox WHERE id=?', source));
    if (!row) return fail(403, 'channel_employee_message_required');
    const e = this.store.secrets.open(row.payload, 'channel-event:' + source) as unknown as ChannelEvent;
    if (e.kind !== 'message' || e.sender_type !== 'user' || e.provider !== chat.provider || e.app_id !== chat.app_id || e.installation_tenant !== chat.installation_tenant || e.chat_id !== chat.chat_id) fail(403, 'channel_employee_source_mismatch');
    await this.currentMessage(chat,e);if(currentMember)await this.member(chat, e.actor_id, e.actor_tenant); return e;
  }
  /**
   * A legacy employee's task caller, after its grant, chat and source message are checked. The caller's own guard runs
   * synchronously inside authorization, so it cannot read the database again: it keeps the checks of the stopped service,
   * and every use of a task created this way is checked again through `guardOrigin`.
   */
  async caller(chatId: string, project: string, source: string): Promise<TaskCaller> {
    const grant = (await channelGet(this.store, 'SELECT * FROM channel_employee_grants WHERE chat_id=? AND project_id=? AND enabled=1', chatId, project));
    if (!grant) return fail(403, 'channel_employee_project_required');
    await this.assertGrant(grant); const chat = await this.chat(chatId); await this.receipt(chat, source);
    const guard = () => { if (this.stopped) fail(403, 'channel_employee_source_inactive'); };
    // The grant's audience, the chat and the source message live in PostgreSQL: the task commands recheck them before acting.
    const check = async () => { await this.assertGrant(grant); await this.receipt(await this.chat(chatId), source); };
    const actor = restrictActor(narrowActor(resolvePrincipalActor(this.store, grant.principal_id, null, project, 'im'), JSON.parse(grant.capabilities)), guard);
    return roleTaskCaller(this.store, project, grant.role_id, { actor, conversation_id: chatId, source_message: source, guard, check });
  }
  async guardOrigin(origin: Row): Promise<void> {
    const grant = origin.principal_id
      ? await channelGet(this.store, 'SELECT * FROM channel_employee_grants WHERE principal_id=?', origin.principal_id)
      : undefined;
    if (!grant) {
      if (origin.principal_id) await this.bindingGuard?.(origin);
      const chat=origin.conversation_id&&(await channelGet(this.store, "SELECT * FROM channel_chats WHERE id=? AND chat_type='p2p'",origin.conversation_id));
      // A task a private chat created before #301 stays bound to that chat's owner and source message.
      if(chat)await this.guardPersonal(chat.id,origin.principal_id,origin.source_message);
      return;
    }
    await this.assertGrant(grant);
    if (origin.conversation_id !== grant.chat_id || origin.project_id !== grant.project_id) fail(403, 'channel_employee_source_mismatch');
    // A delegated role can create related work; its ancestry is checked by the
    // shared task service. The root must still be this grant's configured role.
    if (!origin.source_task_id && origin.source_role !== grant.role_id) fail(403, 'channel_employee_source_mismatch');
    await this.receipt(await this.chat(grant.chat_id), origin.source_message, false);
  }
  async guardSync(chat: Row): Promise<void> {
    const grants = (await channelAll(this.store, 'SELECT * FROM channel_employee_grants WHERE chat_id=?', chat.id));
    // Discovery before any business enablement is authorized by the app's visible
    // range. After enablement, revoked authority must not keep importing history.
    if (!grants.length) return;
    for (const grant of grants) try { await this.assertGrant(grant); return; } catch { /* Another project grant may still cover the chat. */ }
    fail(403, 'channel_employee_sync_paused');
  }
  async authorizeHistory(actor: ActorContext, id: string): Promise<void> {
    try { authorize(actor, 'platform.manage'); return; } catch (error) { if ((error as any).code !== 'capability_forbidden') throw error; }
    const owner=(await channelGet(this.store, 'SELECT * FROM channel_personal_owners WHERE chat_id=? AND principal_id=?',id,actor.principal_id));
    if(owner){const binding=this.binding(await this.chat(id),actor.principal_id,undefined,{actor:owner.actor_id,tenant:owner.actor_tenant});if(binding.external_actor===owner.actor_id&&binding.external_tenant===owner.actor_tenant)return;}
    for (const g of await channelAll(this.store, 'SELECT * FROM channel_employee_grants WHERE chat_id=? AND maintainer_id=? AND enabled=1', id, actor.principal_id)) {
      try { await this.assertGrant(g); authorize(actor, 'config.write', { project_id: g.project_id }); return; } catch { /* The next grant may still allow it. */ }
    }
    fail(403, 'channel_history_forbidden');
  }
  async visibleProjects(id:string,actor?:ActorContext):Promise<string[]> {
    const owner=(await channelGet(this.store, 'SELECT * FROM channel_personal_owners WHERE chat_id=?',id));
    if(owner)return listEffectiveProjectAccess(this.store,actor?.principal_id??owner.principal_id).map(p=>p.id);
    const projects:string[]=[];
    for(const grant of await channelAll(this.store, 'SELECT * FROM channel_employee_grants WHERE chat_id=? AND enabled=1',id)){
      try{await this.assertGrant(grant);if(actor)authorize(actor,'tasks.read',{project_id:grant.project_id});projects.push(grant.project_id);}catch{/* Not visible. */}
    }
    return projects;
  }
  async personalOwner(id: string, event: ChannelEvent, actor: ActorContext | string): Promise<void> {
    const principalId = typeof actor === 'string' ? actor : actor.principal_id;
    const chat = await this.chat(id), binding = this.binding(chat, principalId, undefined, { actor: event.actor_id, tenant: event.actor_tenant });
    if (chat.chat_type !== 'p2p' || binding.external_actor !== event.actor_id || binding.external_tenant !== event.actor_tenant) fail(403, 'channel_personal_source_mismatch');
    const previous = (await channelGet(this.store, 'SELECT * FROM channel_personal_owners WHERE chat_id=?', id));
    if (previous && (previous.actor_id !== event.actor_id || previous.actor_tenant !== event.actor_tenant)) fail(403, 'channel_personal_source_mismatch');
    await channelRun(this.store, 'INSERT INTO channel_personal_owners VALUES(?,?,?,?) ON CONFLICT(chat_id) DO UPDATE SET principal_id=excluded.principal_id', id, principalId, event.actor_id, event.actor_tenant);
  }
  async guardPersonal(id:string,principal:string,source:string,currentMessage=true):Promise<void>{
    const chat=await this.chat(id),owner=(await channelGet(this.store, 'SELECT * FROM channel_personal_owners WHERE chat_id=? AND principal_id=?',id,principal)),row=(await channelGet(this.store, 'SELECT payload FROM channel_inbox WHERE id=?',source));
    if(!owner||!row)fail(403,'channel_personal_source_mismatch');
    const event=this.store.secrets.open(row!.payload,'channel-event:'+source) as unknown as ChannelEvent,binding=this.binding(chat,principal,undefined,{actor:event.actor_id,tenant:event.actor_tenant});
    if(event.chat_id!==chat.chat_id||event.app_id!==chat.app_id||event.installation_tenant!==chat.installation_tenant||event.actor_id!==owner!.actor_id||event.actor_tenant!==owner!.actor_tenant||
      binding.external_actor!==event.actor_id||binding.external_tenant!==event.actor_tenant||event.kind!=='message')fail(403,'channel_personal_source_mismatch');
    if(currentMessage)await this.currentMessage(chat,event);
  }
  /** Legacy employee grants the actor maintains. They no longer receive messages; they only authorize tasks they already created. */
  async legacy(actor: ActorContext): Promise<Json[]> {
    const grants = await channelAll(this.store, 'SELECT * FROM channel_employee_grants WHERE maintainer_id=? ORDER BY created_at', actor.principal_id);
    // Each grant's open tasks, counted for all of them in one read.
    const principals = grants.map(g => String(g.principal_id));
    const open = new Map(principals.length ? (await this.store.pg.sql`SELECT o.principal_id,count(*)::int n FROM task_origins o JOIN tasks t ON t.id=o.task_id
        WHERE o.principal_id=ANY(${principals}) AND t.status NOT IN ('completed','succeeded','pr_opened','cancelled','failed','superseded') GROUP BY o.principal_id`)
      .map(row => [String(row.principal_id), Number(row.n)]) : []);
    return grants.map(g => ({ ...g, capabilities: JSON.parse(g.capabilities),
      state: g.enabled ? 'active' : 'disabled', conversation_id: g.chat_id, open_tasks: open.get(String(g.principal_id)) ?? 0,
      full_name: this.store.directory.project(String(g.project_id))?.full_name ?? g.project_id }));
  }
  async list(actor: ActorContext): Promise<Json> {
    assertCurrent(actor);
    const employees: Json[] = [];
    for (const g of await channelAll(this.store, 'SELECT * FROM channel_employee_grants WHERE maintainer_id=? ORDER BY created_at', actor.principal_id)) {
      let state = g.enabled ? 'active' : 'disabled', error = null;
      if (g.enabled) try { await this.assertGrant(g); } catch (e) { state = 'paused'; error = (e as any).code ?? 'channel_employee_unavailable'; }
      employees.push({ ...g, capabilities: JSON.parse(g.capabilities), state, error, conversation_id: g.chat_id });
    }
    const chats = await channelAll(this.store, 'SELECT c.id,c.chat_id,c.app_id,c.connector_id,o.actor_id,o.actor_tenant FROM channel_chats c JOIN channel_personal_owners o ON o.chat_id=c.id WHERE o.principal_id=?', actor.principal_id);
    const profiles = await chatProfiles(this.store, chats.map(chat => String(chat.id)));
    return { employees, personal_chats: chats.map(chat => ({ ...chat, ...profiles.get(String(chat.id)) ?? {} })),
      projects: listEffectiveProjectAccess(this.store, actor.principal_id).filter(p => p.can_configure), capability_options: capabilities };
  }
  /** Refresh authority, never run business work. Queries themselves perform no provider reads. */
  tick(): Promise<void> {
    return this.tickRunner.run();
  }
  private async runTick(): Promise<void> {
    if (this.stopped) return;
    // Legacy grants only authorize tasks they already created; a group with no open legacy task needs no membership polling.
    for (const row of (await channelAll(this.store, `SELECT DISTINCT g.chat_id FROM channel_employee_grants g LEFT JOIN channel_audiences a ON a.chat_id=g.chat_id
      WHERE g.enabled=1 AND (a.verified_until IS NULL OR a.verified_until<?) AND (a.checked_at IS NULL OR a.checked_at<?)
      AND EXISTS(SELECT 1 FROM task_origins o JOIN tasks t ON t.id=o.task_id WHERE o.principal_id=g.principal_id
        AND t.status NOT IN ('completed','succeeded','pr_opened','cancelled','failed','superseded'))`, Date.now() + 60_000, Date.now() - 30_000))) {
      if (this.stopped) return;
      try { await this.verify(row.chat_id, true); } catch { /* A failed check keeps the last snapshot unusable. */ }
    }
  }
}
