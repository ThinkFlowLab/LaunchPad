import type { Store, Row } from '../storage/database.js';
import { fail, fields, HttpError, randomId, type Json } from '../core/security.js';
import { resolvePrincipalActor, type ActorContext } from '../identity/authorization.js';
import { installationApi } from '../app/installations.js';
import { trustedOrganization } from '../app/trusted-organizations.js';
import { currentCeiling, isCeiling } from '../projects/ceiling.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { onboardingSharedModel } from '../onboarding/settings.js';
import { oldRow, oldRows } from '../tasks/repo/shape.js';
import type { ManagementService } from './service.js';

/**
 * Requests to start a repository (#933). An administrator of a repository whose organization is not trusted (#848) cannot
 * start it: confirming the onboarding plan files a request instead, and the start item waits for it. Every super
 * administrator is told (console and Feishu private chat); one of them approves — choosing the model and level, optionally
 * trusting the organization — or rejects with a reason, on 待处理 or by answering the notice in the private chat, and the
 * requester is told. On approval the super administrator starts the project, and the rest of the plan is applied as the
 * requester, with the requester's own permissions.
 *
 * One request per repository is open at a time; requesting again returns it. The requester (or another administrator of
 * the repository) withdraws it; it lapses when the repository leaves the installation or the project starts another way.
 * There is no time limit: an open request stays in the super administrators' list until someone decides.
 */
export type RequestState = 'pending' | 'approved' | 'rejected' | 'withdrawn' | 'lapsed';

/**
 * Why nobody needs to decide an open request any more, or null while someone does. The one rule for closing requests and
 * for counting them in 待处理, where a request that nobody has read since it became pointless must not wait either.
 */
export async function requestLapseReason(store: Store, repositoryId: string, repository: Row | undefined): Promise<'project_started' | 'repository_not_installed' | 'organization_trusted' | null> {
  if (store.directory.project(repositoryId)) return 'project_started';
  if (!repository) return 'repository_not_installed';
  return await trustedOrganization(store, String(repository.owner_id)) ? 'organization_trusted' : null;
}

/** What the requests need from the onboarding: the repository, the applying engine and the notifications. */
export interface RequestHost {
  store: Store; service: ManagementService;
  repository(id: string): Promise<Row | undefined>;
  actor(base: ActorContext, id: string): Promise<ActorContext>;
  /** Records the start item's outcome on its application. */
  startOutcome(applicationId: string, outcome: { state: 'succeeded' | 'failed'; error?: string; detail: Json; executed_by: string }): Promise<void>;
  /** Goes on applying the application's waiting items, as `base` (the requester). */
  resume(applicationId: string, base: ActorContext): Promise<void>;
  /** Whether the repository is applying a confirmation right now. */
  busy(repositoryId: string): boolean;
}
/** What a Feishu notice is about, for the delivery to check again before it sends (channels/service.ts). */
export interface RequestNotice { request_id: string; repository_id: string; state: RequestState; tenant: string; audience: 'super_admin' | 'requester' }

/**
 * A super administrator decides requests in their conversation with the management assistant as on 待处理: in the Feishu
 * private chat that told them, they answer the notice with 同意 or 拒绝 and a reason. Offered to a super administrator while
 * requests are pending (management/agent.ts).
 */
export const startRequestsName = 'start_requests';
export const startRequestsTool = { type: 'function', function: { name: startRequestsName,
  description: 'Start requests: administrators of repositories in organizations that are not trusted ask a super administrator, the person you are talking with, to start their project. '
    + 'context.pending_start_requests lists the pending ones. action list: read them again. '
    + 'approve {request_id; capability_ceiling, model_id or trust_organization only when the person asks for them}: starts the project (and applies any waiting items from an earlier plan). '
    + 'reject {request_id, reason}: the reason is required and is sent to the requester; ask for it when the person gave none. '
    + 'Decide only when the person says so in this conversation, for example 同意 or 拒绝 with a reason in answer to a start request notice; when several are pending and it is unclear which one they mean, ask instead of choosing.',
  parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: ['list', 'approve', 'reject'] }, request_id: { type: 'string', maxLength: 64 }, reason: { type: 'string', maxLength: 2000 },
    capability_ceiling: { type: 'string', enum: ['read', 'comment', 'issue', 'develop', 'merge'] }, model_id: { type: 'string', maxLength: 128 }, trust_organization: { type: 'boolean' } } } } };

export class OnboardingRequests {
  /**
   * Tells people (principal ids) about a request in their Feishu private chat, set by the channels when they run; the console
   * list holds every request anyway. Best effort: a person without a bound private chat is told only in the console.
   */
  notify?: (principals: string[], text: string, about: RequestNotice) => void | Promise<void>;
  constructor(readonly host: RequestHost) {}
  get store() { return this.host.store; }
  private get sql() { return this.store.pg.sql; }
  private async row(query: Promise<readonly Record<string, unknown>[]>): Promise<Row | undefined> {
    const [row] = await query;
    return row ? oldRow(row) : undefined;
  }

  /** The open request of a repository, or the one just filed for this application. Called by the start item. */
  async open(actor: ActorContext, application: Row, plan: Json): Promise<Row> {
    const id = String(application.repository_id), sql = this.sql;
    // One open request per repository (onboarding_open_request): a second confirmation at the same time takes the first over.
    const request = randomId();
    const [created] = await sql`INSERT INTO onboarding_requests(id,repository_id,application_id,requested_by,requested_at,state,updated_at)
      VALUES(${request},${id},${String(application.id)},${actor.principal_id},now(),'pending',now()) ON CONFLICT (repository_id) WHERE state='pending' DO NOTHING RETURNING *`;
    if (!created) {
      // A newer confirmation takes the open request over: it is the plan the super administrator decides on now.
      const [existing] = await sql`UPDATE onboarding_requests SET application_id=${String(application.id)},updated_at=now() WHERE repository_id=${id} AND state='pending' RETURNING *`;
      if (!existing) return this.open(actor, application, plan);
      return oldRow(existing);
    }
    this.store.audit(actor.principal_id, 'onboarding.start_requested', request, id);
    const repository = (await this.host.repository(id))!;
    // Where to decide depends on the chat it reaches, so the channels add it (channels/service.ts).
    await this.notify?.(this.superAdministrators(), `仓库 ${repository.full_name} 申请启动：${summary(plan)}`,
      { request_id: request, repository_id: id, state: 'pending', tenant: 'github.com:' + repository.owner_id, audience: 'super_admin' });
    return oldRow(created);
  }

  /** Files or updates an open start request directly from a management assistant conversation (#1133), without a plan draft. */
  async openDirect(actor: ActorContext, repository: Row, options: { capability_ceiling?: string; summary?: string } = {}): Promise<Row> {
    const id = String(repository.id), sql = this.sql;
    const saved = JSON.stringify({ profile: options.summary?.trim().slice(0, 2000) || null, capability_ceiling: options.capability_ceiling ?? null });
    const request = randomId();
    const [created] = await sql`INSERT INTO onboarding_requests(id,repository_id,application_id,requested_by,requested_at,state,summary,updated_at)
      VALUES(${request},${id},NULL,${actor.principal_id},now(),'pending',${saved},now()) ON CONFLICT (repository_id) WHERE state='pending' DO NOTHING RETURNING *`;
    if (!created) {
      const [existing] = await sql`SELECT * FROM onboarding_requests WHERE repository_id=${id} AND state='pending'`;
      if (!existing) return this.openDirect(actor, repository, options);
      if (existing.application_id)
        await this.host.startOutcome(String(existing.application_id), { state: 'failed', error: 'start_request_superseded', detail: {}, executed_by: actor.principal_id });
      const [updated] = await sql`UPDATE onboarding_requests SET application_id=NULL,requested_by=${actor.principal_id},summary=${saved},updated_at=now() WHERE id=${existing.id} RETURNING *`;
      return oldRow(updated!);
    }
    this.store.audit(actor.principal_id, 'onboarding.start_requested', request, id);
    await this.notify?.(this.superAdministrators(), `仓库 ${repository.full_name} 申请启动：${directSummary(options)}`,
      { request_id: request, repository_id: id, state: 'pending', tenant: 'github.com:' + repository.owner_id, audience: 'super_admin' });
    return oldRow(created);
  }

  /** Requests as a super administrator sees them, newest first; `state` filters (pending by default). */
  async list(actor: ActorContext, state: string | null): Promise<Json> {
    this.superAdministrator(actor); await this.lapse();
    if (state !== null && !['pending', 'approved', 'rejected', 'withdrawn', 'lapsed', 'all'].includes(state)) fail(400, 'invalid_request_state', 'state');
    const sql = this.sql;
    const rows = oldRows(await sql`SELECT * FROM onboarding_requests ${state === 'all' ? sql`` : sql`WHERE state=${state ?? 'pending'}`} ORDER BY requested_at DESC,seq DESC LIMIT 100`);
    return { requests: await Promise.all(rows.map(row => this.view(row))) };
  }
  async read(actor: ActorContext, id: string): Promise<Json> { this.superAdministrator(actor); await this.lapse(); return { request: await this.view(await this.request(id)) }; }
  /** Whether the person may decide requests: a super administrator, never through an organization's app (it confines them). */
  decides(actor: ActorContext): boolean { return this.host.service.user(actor).role === 'super_admin'; }
  /** The start_requests tool of the management assistant: the same list and decisions as the console's 待处理. */
  async tool(actor: ActorContext, args: Json): Promise<Json> {
    const { action, request_id: id, ...input } = args;
    if (action === 'list') return this.list(actor, 'pending');
    if (typeof id !== 'string' || !id) return fail(400, 'invalid_field', 'request_id');
    return action === 'approve' ? this.approve(actor, id, input) : this.reject(actor, id, input);
  }
  /** The repository's latest request, for its onboarding page. */
  async latest(repositoryId: string): Promise<Json | null> {
    await this.lapse(repositoryId);
    const row = await this.row(this.sql`SELECT * FROM onboarding_requests WHERE repository_id=${repositoryId} ORDER BY requested_at DESC,seq DESC LIMIT 1`);
    return row ? this.view(row) : null;
  }

  /**
   * Approves: the super administrator starts the project with the model and level they choose (by default the deployment's
   * shared model and the plan's level), trusting the organization if asked, as #848's start does; the plan's other items are
   * then applied as the requester.
   */
  async approve(actor: ActorContext, id: string, input: Json): Promise<Json> {
    fields(input, ['model_id', 'capability_ceiling', 'trust_organization']);
    const user = this.superAdministrator(actor);
    if (input.capability_ceiling !== undefined && !isCeiling(input.capability_ceiling)) fail(400, 'invalid_capability_ceiling', 'capability_ceiling');
    if (input.model_id !== undefined && (typeof input.model_id !== 'string' || !input.model_id)) fail(400, 'invalid_model', 'model_id');
    if (input.trust_organization !== undefined && typeof input.trust_organization !== 'boolean') fail(400, 'invalid_field', 'trust_organization');
    // Two super administrators deciding at once: the request's row lock lets one start the project and decide, the other
    // then finds it closed (409 onboarding_request_closed) and starts nothing.
    const { request, application, decision } = await this.store.pg.transaction(async sql => {
      await sql`SELECT id FROM onboarding_requests WHERE id=${id} FOR UPDATE`;
      const request = await this.pending(id);
      // The rest of the plan is applied right after the start: not while the repository applies another confirmation.
      if (this.host.busy(String(request.repository_id))) fail(409, 'onboarding_apply_running');
      const application = request.application_id ? await this.row(sql`SELECT * FROM onboarding_applications WHERE id=${String(request.application_id)}`) : undefined;
      const plan = application ? parseJsonObject((await sql`SELECT plan FROM onboarding_plans WHERE id=${String(application.plan_id)}`)[0]?.plan) : {};
      const saved = application ? {} : parseJsonObject(request.summary);
      const planned = application
        ? ((await sql`SELECT state FROM onboarding_receipts WHERE application_id=${String(application.id)} AND item='capability_ceiling'`)[0]?.state === 'pending' ? (plan.capability_ceiling as Json | undefined)?.value : undefined)
        : (isCeiling(saved.capability_ceiling) ? saved.capability_ceiling : undefined);
      const ceiling = input.capability_ceiling ?? planned;
      const model = input.model_id ?? onboardingSharedModel(this.store) ?? undefined;
      await installationApi(this.store, undefined, user, 'POST', new URL(`http://local/api/installations/${request.repository_id}/activate`),
        { ...(ceiling ? { capability_ceiling: ceiling } : {}), ...(model ? { model_id: model } : {}), ...(input.trust_organization ? { trust_organization: true } : {}) });
      const policy = await readPolicy(this.store, String(request.repository_id));
      const decision = { capability_ceiling: await currentCeiling(this.store, String(request.repository_id)), model_id: policy?.model_id ?? null,
        trust_organization: input.trust_organization === true };
      await this.decide(request, 'approved', actor.principal_id, { decision });
      // The level the super administrator chose is the project's level: the plan's level item does not move it again.
      if (application && input.capability_ceiling !== undefined && input.capability_ceiling !== planned)
        await sql`UPDATE onboarding_receipts SET state='skipped',error='decided_by_approval',detail=${JSON.stringify({ approved: decision.capability_ceiling })},updated_at=now()
          WHERE application_id=${String(application.id)} AND item='capability_ceiling' AND state='pending'`;
      return { request, application, decision };
    });
    this.host.service.reconcileProjects?.();
    if (application) {
      const requester = resolvePrincipalActor(this.store, String(request.requested_by), 'github.com:' + (await this.host.repository(String(request.repository_id)))!.owner_id, undefined, 'web');
      await this.host.startOutcome(String(application.id), { state: 'succeeded', detail: { by: 'approval', approved_by: actor.principal_id, ...decision }, executed_by: actor.principal_id });
      await this.host.resume(String(application.id), requester);
      await this.tell(request, 'approved', `仓库 ${await this.fullName(request)} 的启动申请已同意，项目已启动，方案其余各项正按你的确认应用，可在管理助手查看。`);
    } else {
      await this.tell(request, 'approved', `仓库 ${await this.fullName(request)} 的启动申请已同意，项目已启动，可在管理助手继续配置。`);
    }
    return this.read(actor, id);
  }

  /** Rejects with a reason, which the requester is told; they may request again later. */
  async reject(actor: ActorContext, id: string, input: Json): Promise<Json> {
    fields(input, ['reason']);
    this.superAdministrator(actor);
    const request = await this.pending(id);
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length > 2000) fail(400, 'rejection_reason_required', 'reason');
    await this.decide(request, 'rejected', actor.principal_id, { reason });
    if (request.application_id) await this.host.startOutcome(String(request.application_id), { state: 'failed', error: 'start_rejected', detail: { reason, rejected_by: actor.principal_id }, executed_by: actor.principal_id });
    await this.tell(request, 'rejected', `仓库 ${await this.fullName(request)} 的启动申请被拒绝：${reason}`);
    return this.read(actor, id);
  }

  /** Withdraws the repository's open request (any administrator of the repository). */
  async withdraw(base: ActorContext, repositoryId: string, input: Json): Promise<void> {
    fields(input, []);
    const actor = await this.host.actor(base, repositoryId);
    const request = await this.row(this.sql`SELECT * FROM onboarding_requests WHERE repository_id=${repositoryId} AND state='pending'`);
    if (!request) return fail(404, 'onboarding_request_not_found');
    await this.decide(request, 'withdrawn', actor.principal_id, {});
    if (request.application_id) await this.host.startOutcome(String(request.application_id), { state: 'failed', error: 'start_request_withdrawn', detail: { withdrawn_by: actor.principal_id }, executed_by: actor.principal_id });
  }

  /**
   * Open requests lapse when nobody needs to decide any more: the repository left the installation, was started another way,
   * or its organization became trusted (its administrators then start it themselves: retrying the start does). Checked
   * whenever requests are read or a repository is started directly, so no background job is needed.
   */
  async lapse(repositoryId?: string): Promise<void> {
    const sql = this.sql;
    for (const request of oldRows(await sql`SELECT * FROM onboarding_requests WHERE state='pending'${repositoryId ? sql` AND repository_id=${repositoryId}` : sql``}`)) {
      const repository = await this.host.repository(String(request.repository_id));
      const reason = await requestLapseReason(this.store, String(request.repository_id), repository);
      if (!reason) continue;
      // Another reader may lapse it first: then this one has nothing left to do.
      try { await this.decide(request, 'lapsed', null, { reason }); }
      catch (error) { if (error instanceof HttpError && error.code === 'onboarding_request_closed') continue; throw error; }
      if (reason !== 'project_started' && request.application_id)
        await this.host.startOutcome(String(request.application_id), { state: 'failed', error: 'start_request_lapsed', detail: { reason }, executed_by: String(request.requested_by) });
    }
  }
  /** Closes a pending request once: a conditional update, so of two deciders one closes it and the other is refused. */
  private async decide(request: Row, state: RequestState, by: string | null, extra: { reason?: string; decision?: Json }): Promise<void> {
    const changed = await this.sql`UPDATE onboarding_requests SET state=${state},decided_by=${by},decided_at=now(),reason=${extra.reason ?? null},
      decision=${extra.decision ? JSON.stringify(extra.decision) : null},updated_at=now() WHERE id=${String(request.id)} AND state='pending' RETURNING id`;
    if (!changed.length) fail(409, 'onboarding_request_closed');
    this.store.audit(by ?? String(request.requested_by), 'onboarding.request_' + state, String(request.id), String(request.repository_id));
  }
  private async pending(id: string): Promise<Row> {
    await this.lapse();
    const request = await this.request(id);
    if (request.state !== 'pending') fail(409, 'onboarding_request_closed');
    return request;
  }
  private async request(id: string): Promise<Row> { return await this.row(this.sql`SELECT * FROM onboarding_requests WHERE id=${id}`) ?? fail(404, 'onboarding_request_not_found'); }
  private superAdministrator(actor: ActorContext) {
    const user = this.host.service.user(actor);
    if (user.role !== 'super_admin') fail(403, 'super_admin_required');
    return user;
  }
  private superAdministrators(): string[] {
    const directory = this.store.directory;
    return directory.principals().filter(p => directory.activePerson(p.id) && directory.user(p.user_id!)?.role === 'super_admin').map(p => p.id);
  }
  private async fullName(request: Row): Promise<string> { return String((await this.host.repository(String(request.repository_id)))?.full_name ?? request.repository_id); }
  private async tell(request: Row, state: RequestState, text: string): Promise<void> {
    const repository = await this.host.repository(String(request.repository_id)) ?? this.store.directory.project(String(request.repository_id));
    if (repository) await this.notify?.([String(request.requested_by)], text, { request_id: String(request.id), repository_id: String(request.repository_id), state, tenant: 'github.com:' + repository.owner_id, audience: 'requester' });
  }
  private async view(row: Row): Promise<Json> {
    const sql = this.sql;
    const [application] = row.application_id ? await sql`SELECT a.version,p.plan FROM onboarding_applications a JOIN onboarding_plans p ON p.id=a.plan_id WHERE a.id=${String(row.application_id)}` : [];
    const plan = application ? parseJsonObject(application.plan) : {};
    const saved = application ? {} : parseJsonObject(row.summary);
    // A GitHub account's username is an internal id: the console names it by its GitHub login (#934).
    const user = this.store.directory.userOfPrincipal(String(row.requested_by));
    const requester = user && { username: user.username, login: this.store.directory.identities(String(row.requested_by)).filter(i => i.provider === 'github' && i.status !== 'revoked')
      .sort((a, b) => b.verified_at - a.verified_at)[0]?.display_name ?? null };
    const repository = await this.host.repository(String(row.repository_id));
    return { id: row.id, state: row.state, repository: { id: row.repository_id, full_name: repository?.full_name ?? null, organization_trusted: repository ? !!await trustedOrganization(this.store, String(repository.owner_id)) : false },
      requested_by: { principal_id: row.requested_by, name: requester?.username ?? null, github_login: requester?.login ?? null }, requested_at: row.requested_at, plan_version: application?.version ?? null,
      summary: application
        ? { profile: (plan.profile as Json | undefined)?.summary ?? null, capability_ceiling: (plan.capability_ceiling as Json | undefined)?.value ?? null,
          labels: (((plan.labels as Json | undefined)?.items as Json[] | undefined) ?? []).filter(label => label.action === 'create').map(label => label.name),
          schedules: ((plan.schedules as Json[] | undefined) ?? []).map(schedule => schedule.name), ci: !!plan.ci }
        : { profile: typeof saved.profile === 'string' ? saved.profile : null, capability_ceiling: isCeiling(saved.capability_ceiling) ? saved.capability_ceiling : null,
          labels: [], schedules: [], ci: false },
      decided_by: row.decided_by ?? null, decided_at: row.decided_at ?? null, reason: row.reason ?? null, decision: row.decision ? parseJsonObject(row.decision) : null };
  }
}

function parseJsonObject(value: unknown): Json {
  if (typeof value !== 'string' || !value) return {};
  try { const parsed: unknown = JSON.parse(value); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Json : {}; } catch { return {}; }
}

function directSummary(options: { capability_ceiling?: string; summary?: string }): string {
  const parts: string[] = [];
  if (options.capability_ceiling) parts.push('能力档 ' + options.capability_ceiling);
  const profile = (options.summary ?? '').trim().slice(0, 300);
  return (parts.join('；') || '在管理助手申请启动') + (profile ? `。摘要：${profile}` : '');
}

/** One line of the plan for the notification: level, labels to create, Manager checks, CI. */
function summary(plan: Json): string {
  const parts: string[] = [];
  const level = (plan.capability_ceiling as Json | undefined)?.value;
  if (level) parts.push('能力档 ' + level);
  const labels = (((plan.labels as Json | undefined)?.items as Json[] | undefined) ?? []).filter(label => label.action === 'create').map(label => label.name);
  if (labels.length) parts.push('新建标签 ' + labels.join('、'));
  const schedules = ((plan.schedules as Json[] | undefined) ?? []).map(schedule => schedule.name);
  if (schedules.length) parts.push('定时检查 ' + schedules.join('、'));
  if (plan.ci) parts.push('CI 建议转开发任务');
  const profile = String((plan.profile as Json | undefined)?.summary ?? '').slice(0, 300);
  return (parts.join('；') || '按方案启动') + (profile ? `。仓库画像：${profile}` : '');
}
