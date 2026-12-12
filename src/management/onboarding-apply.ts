import { createHash } from 'node:crypto';
import type { Store, Row } from '../storage/database.js';
import { fail, fields, HttpError, randomId, type Json } from '../core/security.js';
import type { ActorContext } from '../identity/authorization.js';
import { createProjectServicePrincipal, projectServicePrincipal } from '../identity/authorization.js';
import { Redactor } from '../agent/common.js';
import { agentReadPermissions } from '../github/client.js';
import { githubWrite } from '../github/write.js';
import { installationApi } from '../app/installations.js';
import { trustCeiling, trustedOrganization } from '../app/trusted-organizations.js';
import { currentCeiling, projectCeiling } from '../projects/ceiling.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { registeredProject } from '../projects/registry.js';
import { onboardingSharedModel } from '../onboarding/settings.js';
import { oldRow, oldRows } from '../tasks/repo/shape.js';
import { eventFilters, readEffectiveManagerPrompt, readManagerPrompt } from '../dispatch/settings.js';
import { liveRoleConfiguration } from '../roles/definition.js';
import { defaultLimits } from '../schedules/types.js';
import { ServiceRepositories } from '../service-roles/resources.js';
import type { ManagementService } from './service.js';
import { OnboardingRequests } from './onboarding-requests.js';

/**
 * Applying a confirmed onboarding plan (#932). The administrator confirms the whole plan once, leaving out the items they do
 * not want; the control plane then applies the items in a fixed order, each through the channel a person would use (the
 * installation start, management commands, github_write, schedules), as the person who confirmed, with their permissions
 * checked as usual. Each item gets a receipt: succeeded, exists (already as planned), failed (with the reason, retried on its
 * own) or skipped (left out). Nothing new is configurable here: every item is an existing setting.
 *
 * What is confirmed is the live difference between the plan and the project as it is now (`changes`): items already as
 * planned are not listed, and a change made by someone else after the plan was proposed shows up as its current value. The
 * confirmation names the difference it was given (`changes_revision`); a different one means the page is outdated.
 */
export const onboardingItems = ['start', 'capability_ceiling', 'events', 'review_language', 'conventions', 'labels', 'schedules', 'ci'] as const;
export type OnboardingItem = typeof onboardingItems[number];
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
// Where each item takes effect, for the confirmation list and the receipts.
const where: Record<OnboardingItem, string> = {
  start: '启动项目', capability_ceiling: '项目设置 · 能力上限', events: 'Manager · 监听与触发',
  review_language: '项目设置 · 检视语言', conventions: 'Manager 提示词与角色提示词（独立段落）', labels: 'GitHub 标签', schedules: '定时任务与通知 · 项目定时任务',
  ci: '开发任务（开 bot PR，人合并）',
};
const retiredWhere: Record<string, string> = {
  test_command: '项目设置 · 测试命令（已移除）',
};

/** The repository as the onboarding sees it (onboarding.ts) and the person's actor for it, re-read before each item. */
export interface ApplyHost {
  store: Store; service: ManagementService;
  repository(id: string): Promise<Row | undefined>;
  actor(base: ActorContext, id: string): Promise<ActorContext>;
}
// A start waiting for a super administrator's approval (#933) stays pending, with the request in its detail.
// A decision on it (rejected, withdrawn, lapsed) fails it with that reason.
type Outcome = { state: 'succeeded' | 'exists' | 'pending' | 'failed' | 'skipped'; error?: string; detail?: Json };

/** The heading that marks one plan version's conventions in a prompt; its presence means they were appended already. */
const conventionsMark = (version: number) => `## 本仓库约定（接入向导第 ${version} 版`;
/** The onboarding sections of a prompt: from each such heading to the next level-two heading. */
function onboardingSections(text: string): string[] {
  return text.split(/^(?=## )/m).filter(part => part.startsWith('## 本仓库约定（接入向导第 '));
}
function conventionsBlock(plan: Json, version: number, date: string): string {
  const c = plan.conventions as Json, parts = [`${conventionsMark(version)}，${date}）`, '以下约定由项目管理员在接入向导里确认，适用于本仓库的所有工作。'];
  if (c.label_usage) parts.push('### 标签用法\n' + c.label_usage);
  if (c.review_focus) parts.push('### 检视重点\n' + c.review_focus);
  if (c.simple_issues) parts.push('### 哪些问题算"简单问题"\n' + c.simple_issues);
  return parts.join('\n\n');
}

export class OnboardingApply {
  // Repositories with an application being applied in this control plane: one at a time per repository.
  private readonly applying = new Set<string>();
  readonly requests: OnboardingRequests;
  constructor(readonly host: ApplyHost) {
    this.requests = new OnboardingRequests({ store: host.store, service: host.service, repository: id => host.repository(id), actor: (base, id) => host.actor(base, id),
      startOutcome: (application, outcome) => this.finish(application, 'start', outcome.executed_by, { state: outcome.state, error: outcome.error, detail: outcome.detail }),
      resume: (application, base) => this.run(base, application), busy: id => this.applying.has(id) });
  }
  get store() { return this.host.store; }
  /** Whether an application of this repository is being applied now (the approval of a start request waits for it). */
  applyingRepository(id: string): boolean { return this.applying.has(id); }

  /**
   * The items of `plan` that would change the repository as it is now, in the order they are applied. A started project lists
   * only what differs from its settings; a repository not started yet lists the start and every item of the plan.
   */
  async changes(repository: Row, planRow: Row): Promise<Json[]> {
    const plan = JSON.parse(String(planRow.plan)) as Json, id = String(repository.id), started = !!this.store.directory.project(id);
    const policy = started ? await readPolicy(this.store, id) : undefined, sql = this.store.pg.sql;
    const out: Json[] = [], add = (item: OnboardingItem, current: unknown, proposed: unknown, extra: Json = {}) => out.push({ item, where: where[item], current: current ?? null, proposed, ...extra });
    if (!started) {
      // A trusted organization's start uses the organization's level; the level item then moves it to the plan's.
      const trusted = await trustedOrganization(this.store, String(repository.owner_id));
      add('start', null, { capability_ceiling: (plan.capability_ceiling as Json | undefined)?.value ?? null, organization_trusted: !!trusted, ...(trusted ? { organization_capability_ceiling: trustCeiling(trusted) } : {}) });
    }
    const value = (key: string) => (plan[key] as Json | undefined)?.value;
    if (value('capability_ceiling') !== undefined) { const current = policy ? projectCeiling(this.store, id, policy) : null; if (current !== value('capability_ceiling')) add('capability_ceiling', current, value('capability_ceiling')); }
    if (value('events') !== undefined) {
      const wanted = value('events') as Json, now = policy ? eventFilters(this.store, id, policy) as unknown as Json : undefined;
      const differs = Object.keys(wanted).filter(key => !now || JSON.stringify(normal(now[key])) !== JSON.stringify(normal(wanted[key])));
      if (differs.length) add('events', now ? Object.fromEntries(differs.map(key => [key, now[key]])) : null, Object.fromEntries(differs.map(key => [key, wanted[key]])));
    }
    if (value('review_language') !== undefined && (policy ? policy.review_language ?? 'auto' : null) !== value('review_language')) add('review_language', policy ? policy.review_language ?? 'auto' : null, value('review_language'));
    if (plan.conventions && !(started && await this.conventionsPresent(id, plan.conventions as Json))) add('conventions', null, plan.conventions);
    // Labels to create, except those an earlier confirmation created or found; any other label on GitHub is found when applying.
    const known = new Set((await sql`SELECT l->>'name' AS name FROM onboarding_receipts r JOIN onboarding_applications a ON a.id=r.application_id,
      jsonb_array_elements(CASE WHEN jsonb_typeof(r.detail::jsonb->'labels')='array' THEN r.detail::jsonb->'labels' ELSE '[]'::jsonb END) l
      WHERE a.repository_id=${id} AND r.item='labels' AND l->>'state' IN ('created','exists')`).map(row => String(row.name).toLowerCase()));
    const labels = (((plan.labels as Json | undefined)?.items as Json[] | undefined) ?? []).filter(label => label.action === 'create' && !known.has(String(label.name).toLowerCase()));
    if (labels.length) add('labels', null, labels);
    const named = started ? await this.scheduleNames(id) : new Set<string>();
    const schedules = ((plan.schedules as Json[] | undefined) ?? []).filter(schedule => !named.has(String(schedule.name)));
    // The checks run as the project's service identity: say before the confirmation when this creates it as the person's delegation.
    if (schedules.length) add('schedules', null, schedules, { service_principal: started && this.servicePrincipal(id) ? 'existing' : 'delegated' });
    // The same CI suggestion already became a task once.
    if (plan.ci && !(await sql`SELECT p.plan FROM onboarding_receipts r JOIN onboarding_applications a ON a.id=r.application_id JOIN onboarding_plans p ON p.id=a.plan_id
      WHERE a.repository_id=${id} AND r.item='ci' AND r.state='succeeded'`).some(row => JSON.stringify(JSON.parse(row.plan).ci) === JSON.stringify(plan.ci))) add('ci', null, plan.ci);
    return out;
  }
  revision(changes: Json[]): string { return hash(changes); }

  /**
   * Whether an onboarding section (of any plan version) in the Manager prompt and in every working role's prompt already holds
   * each part of these conventions. Only those sections count: the same words elsewhere in a prompt are not this item.
   */
  private async conventionsPresent(id: string, conventions: Json): Promise<boolean> {
    const parts = Object.values(conventions).map(String), has = (text: string) => onboardingSections(text).some(section => parts.every(part => section.includes(part)));
    return has(await managerText(this.store, id)) && (await roleTargets(this.store, id)).every(role => has(String(role.persona_prompt)));
  }
  /** The project's names of live Manager check plans (`schedules_project` leads with the project). */
  private async scheduleNames(id: string): Promise<Set<string>> {
    return new Set((await this.store.pg.sql`SELECT spec::jsonb->>'name' AS name FROM schedules WHERE project_id=${id} AND kind='project'
      AND state<>'deleted' AND spec::jsonb->>'workflow'='manager.check'`).map(row => String(row.name)));
  }

  private servicePrincipal(id: string): string | undefined {
    return projectServicePrincipal(this.store, id);
  }

  /** The repository's latest application, newest confirmation first (ties: the later id, as no two share a confirmation time). */
  private async latestApplication(repositoryId: string): Promise<Row | undefined> {
    const [row] = await this.store.pg.sql`SELECT * FROM onboarding_applications WHERE repository_id=${repositoryId} ORDER BY confirmed_at DESC,id DESC LIMIT 1`;
    return row ? oldRow(row) : undefined;
  }
  async application(repositoryId: string): Promise<Json | null> {
    const row = await this.latestApplication(repositoryId);
    if (!row) return null;
    const receipts = oldRows(await this.store.pg.sql`SELECT * FROM onboarding_receipts WHERE application_id=${String(row.id)} ORDER BY position`)
      .map(r => ({ item: r.item, where: where[r.item as OnboardingItem] ?? retiredWhere[String(r.item)] ?? String(r.item), state: r.state, error: r.error ?? null, detail: r.detail ? JSON.parse(String(r.detail)) : null, executed_by: r.executed_by ?? null, attempts: r.attempts, updated_at: r.updated_at }));
    return { id: row.id, plan_id: row.plan_id, version: row.version, confirmed_by: row.confirmed_by, confirmed_at: row.confirmed_at, applying: this.applying.has(repositoryId), receipts };
  }

  /**
   * Confirms the latest plan of the repository as `changes_revision` showed it, with the chosen items, and applies them.
   * Confirming the same plan again returns its application: nothing is applied twice.
   */
  async confirm(base: ActorContext, repositoryId: string, plan: Row, input: Json): Promise<void> {
    fields(input, ['version', 'changes_revision', 'items']);
    const actor = await this.host.actor(base, repositoryId), repository = (await this.host.repository(repositoryId))!;
    if (input.version !== plan.version) fail(409, 'onboarding_plan_outdated', 'version');
    const sql = this.store.pg.sql;
    if ((await sql`SELECT 1 FROM onboarding_applications WHERE plan_id=${String(plan.id)}`).length) return;
    // The difference is read while no other confirmation is applying, so the "already done" checks see its writes.
    if (this.applying.has(repositoryId)) fail(409, 'onboarding_apply_running');
    const changes = await this.changes(repository, plan);
    if (!changes.length) fail(409, 'onboarding_nothing_to_apply');
    if (input.changes_revision !== this.revision(changes)) fail(409, 'onboarding_changes_outdated', 'changes_revision');
    const listed = changes.map(change => String(change.item));
    if (!Array.isArray(input.items) || !input.items.length || input.items.some(item => typeof item !== 'string' || !listed.includes(item)) || new Set(input.items).size !== input.items.length)
      fail(400, 'invalid_onboarding_items', 'items');
    const chosen = input.items as string[];
    // Every other item works on the project: it cannot be left out of a repository that is not started.
    if (listed.includes('start') && !chosen.includes('start')) fail(400, 'onboarding_start_required', 'items');
    const id = randomId();
    // One application per plan (UNIQUE plan_id): of two confirmations at once, the second finds the first's and applies nothing.
    const created = await this.store.pg.transaction(async tx => {
      const [row] = await tx`INSERT INTO onboarding_applications(id,plan_id,repository_id,version,confirmed_by,confirmed_at,changes,options)
        VALUES(${id},${String(plan.id)},${repositoryId},${Number(plan.version)},${actor.principal_id},now(),${JSON.stringify(changes)},'{}') ON CONFLICT (plan_id) DO NOTHING RETURNING id`;
      if (!row) return false;
      for (const [position, item] of listed.entries())
        await tx`INSERT INTO onboarding_receipts(application_id,item,position,state,updated_at) VALUES(${id},${item},${position},${chosen.includes(item) ? 'pending' : 'skipped'},now())`;
      this.store.audit(actor.principal_id, 'onboarding.confirmed', String(plan.id), repositoryId);
      return true;
    });
    if (created) await this.run(base, id);
  }

  /** Applies one failed item again; a start that now succeeds goes on with the items that waited for it. */
  async retry(base: ActorContext, repositoryId: string, item: string, input: Json): Promise<void> {
    fields(input, []);
    await this.host.actor(base, repositoryId);
    const application = await this.latestApplication(repositoryId), sql = this.store.pg.sql;
    if (!application) return fail(404, 'onboarding_application_not_found');
    const [receipt] = await sql`SELECT state FROM onboarding_receipts WHERE application_id=${String(application.id)} AND item=${item}`;
    if (!receipt) return fail(404, 'onboarding_item_not_found');
    if (receipt.state !== 'failed') fail(409, 'onboarding_item_not_failed');
    // Refused before the receipt changes: a retry that cannot run now leaves the item failed, to be retried later.
    if (this.applying.has(repositoryId)) fail(409, 'onboarding_apply_running');
    if (!(await sql`UPDATE onboarding_receipts SET state='pending',updated_at=now() WHERE application_id=${String(application.id)} AND item=${item} AND state='failed' RETURNING item`).length)
      fail(409, 'onboarding_item_not_failed');
    await this.run(base, String(application.id));
  }

  /**
   * Runs the pending items in order, one application per repository at a time. Each next item is read again, so the order
   * holds whatever became pending meanwhile. Without a started project the remaining items wait for the start.
   */
  async run(base: ActorContext, applicationId: string): Promise<void> {
    const sql = this.store.pg.sql;
    const [found] = await sql`SELECT * FROM onboarding_applications WHERE id=${applicationId}`;
    const application = oldRow(found!), id = String(application.repository_id);
    if (this.applying.has(id)) fail(409, 'onboarding_apply_running');
    this.applying.add(id);
    try {
      const plan = JSON.parse((await sql`SELECT plan FROM onboarding_plans WHERE id=${String(application.plan_id)}`)[0]!.plan) as Json;
      const seen: string[] = [];
      for (;;) {
        const [receipt] = await sql`SELECT * FROM onboarding_receipts WHERE application_id=${applicationId} AND state='pending'
          AND NOT (item=ANY(${seen})) ORDER BY position LIMIT 1`;
        if (!receipt) break;
        const item = receipt.item as OnboardingItem; seen.push(item);
        if (item !== 'start' && !this.store.directory.project(id)) {
          await sql`UPDATE onboarding_receipts SET error='project_not_started',updated_at=now() WHERE application_id=${applicationId} AND item=${item}`; continue;
        }
        let actor: ActorContext;
        try { actor = await this.host.actor(base, id); } catch (error) { await this.finish(applicationId, item, base.principal_id, error); continue; }
        // The item is claimed from pending: what another reader took meanwhile is not applied twice.
        if (!(await sql`UPDATE onboarding_receipts SET state='running',error=NULL,executed_by=${actor.principal_id},attempts=attempts+1,updated_at=now()
          WHERE application_id=${applicationId} AND item=${item} AND state='pending' RETURNING item`).length) continue;
        const attempt = Number(receipt.attempts) + 1;
        try { await this.finish(applicationId, item, actor.principal_id, await this.apply(item, { base, actor, id, application, plan, attempt, item })); }
        catch (error) { await this.finish(applicationId, item, actor.principal_id, error); }
      }
    } finally { this.applying.delete(id); }
  }
  async finish(applicationId: string, item: string, principal: string, result: Outcome | unknown): Promise<void> {
    const outcome = result instanceof Error || !(result as Outcome)?.state ? undefined : result as Outcome;
    // Anything but a refusal (a bug, a broken response) still ends the item as failed, so the others go on and it can be retried.
    const error = outcome ? (outcome.error ? new HttpError(409, outcome.error) : null) : result instanceof HttpError ? result : new HttpError(500, 'onboarding_item_error');
    const state = outcome?.state ?? 'failed', detail = outcome?.detail ?? (error?.field || error?.detail ? { ...(error.field ? { field: error.field } : {}), ...(error.detail as Json | undefined) } : null);
    // Who executed it: the person applying, or for an approved start the super administrator who started the project.
    const [row] = await this.store.pg.sql`UPDATE onboarding_receipts r SET state=${state},error=${error?.code ?? null},detail=${detail ? JSON.stringify(detail) : null},executed_by=${principal},updated_at=now()
      FROM onboarding_applications a WHERE a.id=r.application_id AND r.application_id=${applicationId} AND r.item=${item} RETURNING a.repository_id`;
    if (row) this.store.audit(principal, 'onboarding.item.' + state, `${applicationId}:${item}`, String(row.repository_id));
  }

  // ---- Items ----

  private async apply(item: OnboardingItem, c: ItemContext): Promise<Outcome> {
    const value = (key: string) => (c.plan[key] as Json | undefined)?.value;
    const policy = async () => (await readPolicy(this.store, c.id))!;
    switch (item) {
      case 'start': return this.start(c);
      case 'capability_ceiling':
        if (await currentCeiling(this.store, c.id) === value('capability_ceiling')) return { state: 'exists' };
        return this.command(c, 'project.update', { capability_ceiling: value('capability_ceiling') });
      case 'events': {
        const wanted = value('events') as Json, current = eventFilters(this.store, c.id, await policy()) as unknown as Json;
        if (Object.keys(wanted).every(key => JSON.stringify(normal(current[key])) === JSON.stringify(normal(wanted[key])))) return { state: 'exists' };
        return this.command(c, 'manager.update', { events: wanted });
      }
      case 'review_language':
        if (((await policy()).review_language ?? 'auto') === value('review_language')) return { state: 'exists' };
        return this.command(c, 'project.update', { review_language: value('review_language') });
      case 'conventions': return this.conventions(c);
      case 'labels': return this.labels(c);
      case 'schedules': return this.schedules(c);
      case 'ci': return this.ci(c);
      default:
        // Smoothly skip retired onboarding items (such as legacy `test_command`) from pre-upgrade pending applications.
        return { state: 'skipped' };
    }
  }

  /** One management command as the person who confirmed, keyed by application, item, attempt and step. */
  private async command(c: ItemContext, operation: string, args: Json, step = 0): Promise<Outcome> {
    const target = { project_id: c.id };
    const receipt = await this.host.service.submit(c.actor, { operation, target, arguments: args, expected_revision: await this.host.service.revision(target),
      idempotency_key: `onboarding:${c.application.id}:${c.item}:${c.attempt}:${step}`,
      // A person's confirmation in the console, which is what lets the CI task change workflows (#931).
      source_conversation: 'console:onboarding:' + c.id, source_message: String(c.application.id) });
    const result = (receipt.result ?? {}) as Json;
    if (receipt.state !== 'succeeded') throw new HttpError(Number(result.http_status ?? 409), String(result.error ?? 'management_command_failed'), result.field as string | undefined, { command_id: receipt.id });
    return { state: 'succeeded', detail: { command_id: receipt.id } };
  }

  /**
   * The start (#899 ceiling included). A super administrator starts it with the plan's ceiling and the deployment's default
   * shared model; an administrator of a trusted organization's repository starts it with the organization's defaults, and
   * the ceiling item then moves it to the plan's level as they could in the console. Everyone else requests it, and a super
   * administrator approves or rejects (#933, onboarding-requests.ts).
   */
  private async start(c: ItemContext): Promise<Outcome> {
    if (this.store.directory.project(c.id)) return { state: 'exists' };
    const user = this.host.service.user(c.actor), repository = (await this.host.repository(c.id))!;
    let body: Json;
    if (user.role === 'super_admin') {
      const ceiling = (await this.store.pg.sql`SELECT state FROM onboarding_receipts WHERE application_id=${String(c.application.id)} AND item='capability_ceiling'`)[0]?.state === 'pending' ? (c.plan.capability_ceiling as Json).value : undefined;
      const model = onboardingSharedModel(this.store) ?? undefined;
      body = { ...(ceiling ? { capability_ceiling: ceiling } : {}), ...(model ? { model_id: model } : {}) };
    } else if (await trustedOrganization(this.store, String(repository.owner_id))) body = {};
    else {
      // Neither: a super administrator decides (#933). The request carries this confirmation; the other items wait for the start.
      const request = await this.requests.open(c.actor, c.application, c.plan);
      return { state: 'pending', error: 'start_approval_pending', detail: { request_id: request.id } };
    }
    await installationApi(this.store, undefined, user, 'POST', new URL(`http://local/api/installations/${c.id}/activate`), body);
    const policy = await readPolicy(this.store, c.id);
    return { state: 'succeeded', detail: { by: user.role === 'super_admin' ? 'super_admin' : 'trusted_organization', capability_ceiling: await currentCeiling(this.store, c.id), model_id: policy?.model_id ?? null } };
  }

  /**
   * The conventions as their own section, appended (never replacing anything) to the Manager prompt and to the prompt of each
   * enabled role: the saved dispatch prompt when the project has one, else the preamble of the Manager prompt, which the
   * dispatch prompt starts with. A prompt that has this version's section keeps it.
   */
  private async conventions(c: ItemContext): Promise<Outcome> {
    const version = Number(c.application.version), mark = conventionsMark(version), block = conventionsBlock(c.plan, version, String(c.application.confirmed_at).slice(0, 10));
    const done: Json = { manager: 'present', roles: [] as string[] };
    const currentText = await managerText(this.store, c.id);
    if (!currentText.includes(mark)) {
      const current = await readManagerPrompt(this.store, c.id);
      await this.command(c, 'manager.update', { expected_revision: current.revision, prompt: currentText.trimEnd() + '\n\n' + block }, 0);
      done.manager = 'appended';
    }
    const config = await liveRoleConfiguration(this.store, c.id);
    const roles = config.roles.filter(role => role.enabled && !String(role.persona_prompt).includes(mark));
    if (roles.length) {
      await this.command(c, 'roles.update', { expected_revision: config.revision,
        roles: roles.map(role => {
          const picked = Object.fromEntries(roleKeys.filter(key => key in role).map(key => [key, (role as unknown as Json)[key]]));
          if (Array.isArray(role.skill_refs)) picked.skill_refs = role.skill_refs.map(ref => ({ skill_id: ref.skill_id, version: ref.version }));
          return { ...picked, persona_prompt: role.persona_prompt + '\n\n' + block };
        }) }, 1);
      done.roles = roles.map(role => role.role_id);
    }
    return { state: done.manager === 'present' && !(done.roles as string[]).length ? 'exists' : 'succeeded', detail: done };
  }

  /**
   * Labels on GitHub through github_write (`POST /labels`), as the person who confirmed. A label that exists already stays as
   * it is, colour and description included, and counts as existing; keyed writes are never sent twice.
   */
  private async labels(c: ItemContext): Promise<Outcome> {
    const wanted = (((c.plan.labels as Json).items as Json[]) ?? []).filter(label => label.action === 'create');
    const repository = registeredProject(this.store, c.id)!, redactor = new Redactor();
    const guard = async () => { await this.host.actor(c.base, c.id); };
    const reads = new ServiceRepositories(this.store, redactor, guard, () => repository, () => Object.keys(agentReadPermissions), this.host.service.githubUrl);
    const existing = new Set<string>();
    try {
      for (let page = 1; page <= 10; page++) {
        const read = await reads.execute('github_read', { repository: repository.full_name, path: `/labels?per_page=100&page=${page}` }) as Json;
        // github_read reports its own failures inside the result.
        const failure = read.error ?? (read.result as Json | undefined)?.error;
        if (failure || !Array.isArray(read.result)) return fail(502, 'labels_unreadable', undefined, failure ? { reason: failure } : undefined);
        for (const label of read.result as Json[]) existing.add(String(label.name).toLowerCase());
        if ((read.result as Json[]).length < 100) break;
      }
    } finally { await reads.close(); }
    const results: Json[] = [];
    for (const label of wanted) {
      if (existing.has(String(label.name).toLowerCase())) { results.push({ name: label.name, state: 'exists' }); continue; }
      const sent = await githubWrite({ store: this.store, repository, redactor, guard, apiUrl: this.host.service.githubUrl, scope: `onboarding:${c.application.id}`,
        actor: { kind: 'management', principal_id: c.actor.principal_id, source_message: String(c.application.id) },
        // Only the label route (issue tier): issues is the resource GitHub files labels under.
        tier: () => 'issue', allowed: check => check.resource === 'issues' }, { method: 'POST', path: '/labels', body: { name: label.name, color: label.color, ...(label.description ? { description: label.description } : {}) }, key: 'label:' + String(label.name).toLowerCase() });
      results.push(sent?.error ? { name: label.name, state: 'failed', error: sent.error } : { name: label.name, state: 'created' });
    }
    const failed = results.filter(r => r.state === 'failed');
    if (failed.length) return fail(502, 'labels_failed', undefined, { labels: results });
    return { state: results.every(r => r.state === 'exists') ? 'exists' : 'succeeded', detail: { labels: results } };
  }

  /**
   * Manager checks (#851) as project scheduled tasks. They run as the project's service identity: a project without one gets it
   * here, as the confirming administrator's delegation (shown in the confirmation). Their results stay in the project (#1027).
   */
  private async schedules(c: ItemContext): Promise<Outcome> {
    const named = await this.scheduleNames(c.id);
    const wanted = (c.plan.schedules as Json[]).filter(schedule => !named.has(String(schedule.name)));
    if (!wanted.length) return { state: 'exists' };
    let service = this.servicePrincipal(c.id);
    const created = !service;
    service ??= await createProjectServicePrincipal(this.store, c.actor, c.id, `接入向导第 ${c.application.version} 版的 Manager 定时检查`);
    const done: string[] = [];
    for (const [i, schedule] of wanted.entries()) {
      await this.command(c, 'schedule.register', { plan: { name: schedule.name, kind: 'project', actor_id: service, owner_id: c.actor.principal_id, maintainer_id: c.actor.principal_id,
        workflow: 'manager.check', parameters: { instruction: schedule.instruction }, timezone: schedule.timezone, cron: schedule.cron, start_at: Date.parse(String(c.application.confirmed_at)),
        enabled: true, misfire: 'skip', grace_ms: 60000, limits: defaultLimits } }, i);
      done.push(String(schedule.name));
    }
    return { state: 'succeeded', detail: { schedules: done, service_principal: service, service_principal_created: created } };
  }

  /**
   * The CI suggestion as an ordinary development task whose contract is the suggestion. Its bot branch asks for
   * Workflows permission on demand when `.github/workflows/` changes are pushed, and a person reviews and merges its PR.
   */
  private async ci(c: ItemContext): Promise<Outcome> {
    // An earlier attempt whose task was created before the receipt could say so (a restart in between) is that task.
    const [earlier] = await this.store.pg.sql`SELECT id,result FROM management_commands
      WHERE source_conversation=${'console:onboarding:' + c.id} AND source_message=${String(c.application.id)}
        AND idempotency_key LIKE ${`onboarding:${c.application.id}:ci:%`} AND operation='task.create' AND state='succeeded' ORDER BY created_at,id LIMIT 1`;
    if (earlier) return { state: 'succeeded', detail: { command_id: earlier.id, task_id: JSON.parse(earlier.result).id ?? null } };
    const ci = c.plan.ci as Json, files = (ci.files as string[]).length ? ci.files as string[] : ['.github/workflows/'];
    const created = await this.command(c, 'task.create', { intent: 'development', request: `接入向导第 ${c.application.version} 版确认的 CI 建议：\n\n${ci.summary}`,
      contract: { goal: `按接入向导确认的建议调整本仓库的 CI：${String(ci.summary).slice(0, 2000)}`, scope: files.slice(0, 50),
        criteria: ['改动经 bot PR 交付，由人检视并合并；不直接修改默认分支', '只改建议列出的文件，必要时在 PR 里说明额外改动的原因'], endpoint: 'reviewable_pull_request' } });
    const [receipt] = await this.store.pg.sql`SELECT result FROM management_commands WHERE id=${String((created.detail as Json).command_id)}`;
    const result = receipt ? JSON.parse(receipt.result) : {};
    return { state: 'succeeded', detail: { command_id: (created.detail as Json).command_id, task_id: result.id ?? result.task?.id ?? null } };
  }
}

interface ItemContext { base: ActorContext; actor: ActorContext; id: string; application: Row; plan: Json; attempt: number; item: OnboardingItem }
// The fields roles.update keeps for a role it is given (see roles/definition.ts); a role sent without one loses it.
const roleKeys = ['role_id', 'enabled', 'name', 'responsibility', 'persona_prompt', 'model_profile_ref', 'skill_refs', 'skill_bundle_ref', 'skill_bundle_refs', 'harness_ref', 'permissions', 'environment_profile_ref', 'budget_policy_ref', 'output_schema_ref'];
/** The roles that get the conventions: every enabled role working on the repository. */
const roleTargets = async (store: Store, id: string) => (await liveRoleConfiguration(store, id)).roles.filter(role => role.enabled);
/** The Manager text the dispatch reads: the project's effective unified Manager prompt. */
async function managerText(store: Store, id: string): Promise<string> {
  return (await readEffectiveManagerPrompt(store, id)).content;
}
// Label lists compare as sets.
const normal = (value: unknown) => Array.isArray(value) ? [...value].map(String).sort() : value;
