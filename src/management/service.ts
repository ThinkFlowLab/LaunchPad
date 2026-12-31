import { applyEnvironmentPolicy, lockProjectConfiguration, policyColumns, policyCopyColumns, readPolicy } from '../projects/repo/configuration.js';
import { configuredRedactor } from '../core/redaction.js';
import { authorizeComputerSpec, sanitizeComputerForActor, type Manager } from '../projects/service.js';
import { superAdmin, type Actor } from '../app/auth.js';
import { historyData, logContent, unreadable } from '../storage/payloads.js';
import { oldRow, oldRows } from '../tasks/repo/shape.js';
import type { Store, Row } from '../storage/database.js';
import { assertCurrent, authorize, confinedTenants, effectiveRepositories, listEffectiveScopes, resolvePrincipalActor, type ActorContext } from '../identity/authorization.js';
import { pendingRepositories as administeredRepositories } from '../identity/github-status.js';
import type { DirectoryProject } from '../identity/directory.js';
import { digest, fail, HttpError, randomId, type Json } from '../core/security.js';
import { projectLabels, rulesUpdateRemoved, syncConsoleComputer, type RuleService } from '../rules/service.js';
import { readManagerPrompt } from '../dispatch/settings.js';
import { applyManagerChange, managerView } from '../dispatch/api.js';
import { TaskCommands } from '../tasks/commands.js';
import { TaskRecords } from '../tasks/service.js';
import { taskTrace, traceClean } from '../tasks/trace.js';
import { queries as taskQueries, redactEgress } from '../app/queries.js';
import { updatePolicy } from '../app/management.js';
import { defaultConcurrency, effectiveReviewReservedSlots, platformConcurrency } from '../app/settings.js';
import { autoMergePolicy, directBranchWrites } from '../github/merge-policy.js';
import { botIdentities, resolveBotIdentity } from '../github/identity.js';
import { projectCeiling, type WriteTier } from '../projects/ceiling.js';
import { githubWriteTier, type RolePermissions } from '../roles/permissions.js';
import { managementAssistant, serviceRole } from '../service-roles/roles.js';
import {
  addProjectSecretVariables,
  listProjectSecretEnvironments,
  projectSecretsConsolePath,
  sanitizeProjectSecretsAddArguments,
} from '../projects/secrets.js';
import { secretAccess } from '../projects/secret-access.js';
import { TaskError } from '../agent/common.js';
import { servesProject } from '../agent/model.js';
import { roleApi } from '../roles/api.js';
import {
  createConsoleSkill,
  deleteProjectSkill,
  getSkill,
  importRepositorySkills,
  listSkills,
  listSkillVersions,
  listTrustedCacheRepositorySkills,
  stripSkillVersionContent,
  updateConsoleSkill,
  type SkillOrigin,
} from '../roles/skill-library.js';
import { executionDenials } from '../installations/archive.js';
import { commands, commandSchema, querySchema, queries as queryNames, schedulingQueries, validate } from './catalog.js';
import { configurationPrRemoved } from './configuration-pr.js';
import type { AssistantComputerService } from '../service-roles/assistant-computers.js';
import type { ProjectToolsService } from '../projects/tools.js';
import type { GitCache } from '../agent/git-cache.js';
import { schedulingCommands } from '../schedules/schema.js';
import { sameRepositoryName } from './repository-name.js';
import type { PublicBoards } from '../public-board/service.js';
import {
  CARETAKING_MANAGEMENT_COMMAND_SET,
  CARETAKING_MANAGEMENT_QUERY_SET,
  CARETAKING_METADATA_COMMAND_SET,
  executeCaretakingManagementCommand,
  runCaretakingManagementQuery,
} from '../caretaking/management.js';
import {
  PR_METRICS_MANAGEMENT_COMMAND_SET,
  PR_METRICS_MANAGEMENT_QUERY_SET,
  executePrMetricsManagementCommand,
  runPrMetricsManagementQuery,
} from '../pr-metrics/management.js';
import {
  EVENT_TRIGGER_MANAGEMENT_COMMAND_SET,
  EVENT_TRIGGER_MANAGEMENT_QUERY_SET,
  executeEventTriggerManagementCommand,
  runEventTriggerManagementQuery,
} from '../triggers/service.js';
import {
  UNIFIED_AUTOMATION_COMMAND_SET,
  UNIFIED_AUTOMATION_QUERY_SET,
  executeUnifiedAutomationManagementCommand,
  runUnifiedAutomationManagementQuery,
} from '../triggers/management.js';
import { isDispatchAutomationEvent } from '../triggers/builtin-rules.js';
import type { ActionsScheduleGuard } from '../actions/schedule-guard.js';
import {
  ACTIONS_SCHEDULE_GUARD_MANAGEMENT_COMMAND_SET,
  ACTIONS_SCHEDULE_GUARD_MANAGEMENT_QUERY_SET,
} from '../actions/schedule-guard-storage.js';
import {
  executeActionsScheduleGuardManagementCommand,
  runActionsScheduleGuardManagementQuery,
} from '../actions/schedule-guard-management.js';
import type { DeliveryWeeklyReportWorker } from '../pr-metrics/weekly-report-worker.js';
import {
  DELIVERY_WEEKLY_REPORT_MANAGEMENT_COMMAND_SET,
  DELIVERY_WEEKLY_REPORT_MANAGEMENT_QUERY_SET,
} from '../pr-metrics/weekly-report.js';
import {
  executeDeliveryWeeklyReportManagementCommand,
  runDeliveryWeeklyReportManagementQuery,
} from '../pr-metrics/weekly-report-management.js';
import { boardScriptsRevision } from '../public-board/scripts.js';
import {
  assertHumanBoardAdminActor,
  BOARD_MANAGEMENT_COMMAND_SET,
  BOARD_MANAGEMENT_QUERY_SET,
  BOARD_MANAGEMENT_READ_QUERY_SET,
  executeBoardManagementCommand,
  runBoardManagementQuery,
  sanitizeBoardExtensionCommandArgs,
} from '../public-board/management.js';
import { channelGet } from '../channels/repo.js';

export interface ManagementCommand {
  operation: string; target: {project_id:string;task_id?:string}; arguments: Json; expected_revision: string;
  idempotency_key: string; source_conversation: string; source_message: string;
}
export interface ManagementExtension {
  execute(actor: ActorContext, command: ManagementCommand, effectKey: string): Promise<Json>;
  reconcile(actor: ActorContext, command: ManagementCommand, effectKey: string): Promise<Json | null>;
}
const normalized = (v:any):any => v===undefined?null:Array.isArray(v)?v.map(normalized):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,normalized(v[k])])):v;
const canonical = (v:any):string => JSON.stringify(normalized(v));
export const parameterHash = (v: unknown): string => digest(canonical(v));
const platformComputerOperations = new Set(['computer.update_defaults', 'computer.cancel_build']);
const environmentOperations = new Set(['environment.configure', 'environment.cancel_build', 'environment.lifecycle']);
const asyncComputerOperations = new Set([...platformComputerOperations, ...environmentOperations]);
const now=()=>new Date().toISOString();
export type UnstartedRepository = { id: string; full_name: string; owner_id: string; account_id: string; self_start: boolean };
/** The repository a person named, by numeric id or full_name, among these. */
export const selectRepository = <T extends { id: string; full_name: string }>(repositories: readonly T[], selected: unknown): T | undefined =>
  typeof selected === 'string' && selected ? repositories.find(r => r.id === selected || sameRepositoryName(r.full_name, selected)) : undefined;
export class ManagementService {
  readonly extensions = new Map<string,ManagementExtension>();
  private readonly inFlightImports = new Set<string>();
  // A trusted transport rechecks its persisted source whenever a command executes, including a reconciliation resumed in Web.
  // It reads the transport's tables in PostgreSQL, so it runs at the awaited checkpoints of an execution, not inside authorize.
  sourceGuard?: (command: Row) => void | Promise<void>;
  /** Called inside the creating transaction when a task.create command creates a task. */
  taskCreated?: (command: Row, task: string) => void | Promise<void>;
  knowledgeSearch?: (actor:ActorContext,project:string,query:string,offset:number,limit:number)=>Promise<Json>;
  knowledgeRead?: (actor:ActorContext,project:string,id:string,revision?:number,versions?:boolean,baseline?:string)=>Promise<Json>;
  schedulingQuery?: (actor:ActorContext,operation:string,project:string,args:Json)=>Promise<Json>;
  /** The conversation owners' computers (#457) used by the management assistant and group assistants. */
  assistants?: AssistantComputerService;
  /** Per-project isolated read-only binary tool volume service (#1322). */
  projectTools?: ProjectToolsService;
  /** Shared control-plane bare mirror cache for checkout_repository (#1279). */
  gitCache?: GitCache;
  /** Public board service for extension manifest sync and deterministic dry-run / publish runs (#1541). */
  boards?: PublicBoards;
  actionsScheduleGuard?: ActionsScheduleGuard;
  deliveryWeeklyReportWorker?: DeliveryWeeklyReportWorker;
  /** Reconciles project environments after starting a repository through the management assistant or start requests. */
  reconcileProjects?: () => void;
  constructor(readonly store: Store, readonly rules: RuleService, readonly tasks: TaskCommands, readonly computer?:Manager, readonly githubUrl?:string) {}
  register(operation: string, extension: ManagementExtension): void {
    if(!['configuration.pr','knowledge.revise',...Object.keys(schedulingCommands)].includes(operation)||this.extensions.has(operation))throw new Error('invalid_management_registration');
    this.extensions.set(operation,extension);
  }
  user(actor: ActorContext): Actor {
    assertCurrent(actor);
    const person=this.store.directory.userOfPrincipal(actor.principal_id),row=person?.active?person:undefined;
    // Adapters can use a service principal, but cannot synthesize the legacy super-admin role; a confined actor never holds it.
    return { id:actor.principal_id,username:row?.username??'service',role:row?.role==='super_admin'&&!confinedTenants(actor)?'super_admin':'project_admin',csrf:'',context:actor,repositories:this.projects(actor) };
  }
  projects(actor: ActorContext): string[] {
    assertCurrent(actor);
    return effectiveRepositories(this.store,actor).filter(id=>!actor.project_id||id===actor.project_id);
  }
  /**
   * Unstarted repositories installed in this deployment and not hidden, best first: the accounts' listings (GitHub Apps
   * first, then the newest sync), then the active installations' (the newest revision first). `selected` keeps those whose
   * id or full_name is one of them. One statement.
   */
  private async installedRepositories(selected?: string[]): Promise<Row[]> {
    const sql = this.store.pg.sql;
    return [...await sql`SELECT id,full_name,owner_id,account_id FROM (
        SELECT 0 AS source,row_number() OVER (ORDER BY (a.type='github_app') DESC,i.synced_at DESC) AS rank,
          i.repository_id AS id,i.full_name,i.owner_id,i.account_id
        FROM installed_repositories i JOIN accounts a ON a.id=i.account_id
        WHERE i.installed AND NOT EXISTS(SELECT 1 FROM repository_visibility v WHERE v.repository_id=i.repository_id)
          AND NOT EXISTS(SELECT 1 FROM repositories p WHERE p.id=i.repository_id)
          ${selected ? sql`AND (i.repository_id=ANY(${selected}::text[]) OR i.full_name=ANY(${selected}::text[]))` : sql``}
        UNION ALL
        SELECT 1,row_number() OVER (ORDER BY g.revision DESC),r.repository_id,r.full_name,r.owner_id,g.account_id
        FROM installation_repositories r JOIN github_installations g ON g.ref=r.installation_ref
        WHERE r.present AND g.status='active' AND NOT EXISTS(SELECT 1 FROM repositories p WHERE p.id=r.repository_id)
          AND NOT EXISTS(SELECT 1 FROM installed_repositories h JOIN repository_visibility v ON v.repository_id=h.repository_id WHERE h.repository_id=r.repository_id)
          ${selected ? sql`AND (r.repository_id=ANY(${selected}::text[]) OR r.full_name=ANY(${selected}::text[]))` : sql``}
      ) c ORDER BY source,rank`] as Row[];
  }
  /** An unstarted repository installed in this deployment, matched by numeric id or full_name. */
  async findInstalledRepository(selected: unknown): Promise<Row | undefined> {
    if (typeof selected !== 'string' || !selected) return undefined;
    return (await this.installedRepositories([selected]))[0];
  }
  /** Unstarted installed repositories this actor administers (GitHub repo/org admin or super_admin) within their current scope. */
  async pendingRepositories(actor: ActorContext): Promise<UnstartedRepository[]> {
    assertCurrent(actor);
    if (this.user(actor).role === 'super_admin') {
      // The first (best) row of each repository.
      const seen = new Map<string, UnstartedRepository>();
      for (const row of await this.installedRepositories()) {
        const id = String(row.id), owner = String(row.owner_id);
        if ((actor.project_id && actor.project_id !== id) || (actor.tenant_id && actor.tenant_id !== 'github.com:' + owner) || seen.has(id)) continue;
        seen.set(id, { id, full_name: String(row.full_name), owner_id: owner, account_id: String(row.account_id), self_start: true });
      }
      return [...seen.values()].sort((a, b) => a.full_name.localeCompare(b.full_name) || a.id.localeCompare(b.id));
    }
    if (!actor.capabilities.includes('*') && !actor.capabilities.includes('config.write')) return [];
    const confined = confinedTenants(actor);
    const tenantFilter = actor.tenant_id ?? confined;
    const administered = (await administeredRepositories(this.store, actor.principal_id, tenantFilter, false))
      .filter(repo => !actor.project_id || actor.project_id === repo.id);
    if (!administered.length) return [];
    // Each one's installation as findInstalledRepository picks it, for all of them in one read.
    const installed = await this.installedRepositories(administered.map(repo => repo.id));
    return administered.flatMap(repo => {
      const found = installed.find(row => (row.id === repo.id || row.full_name === repo.id)
        && (!confined || confined.includes('github.com:' + String(row.owner_id))));
      return found ? [{ id: repo.id, full_name: String(found.full_name), owner_id: String(found.owner_id), account_id: String(found.account_id), self_start: repo.self_start }] : [];
    });
  }
  async pendingRepository(actor: ActorContext, selected: unknown): Promise<UnstartedRepository | undefined> {
    if (typeof selected !== 'string' || !selected) return undefined;
    return selectRepository(await this.pendingRepositories(actor), selected);
  }
  /** scope's checks that read nothing: the actor's project and its capability there. */
  private permit(actor:ActorContext,project:string,capability:string): void {
    if(actor.project_id&&actor.project_id!==project)fail(403,'project_scope_mismatch');
    authorize(actor,capability,{project_id:project});
  }
  /** The project the actor may act on with this capability: its repository row and whether it is enabled, from PostgreSQL. */
  async scope(actor:ActorContext,project:string,capability='tasks.read'): Promise<Row> {
    this.permit(actor,project,capability);
    const [row]=await this.store.pg.sql`SELECT r.id,r.full_name,r.owner_id,r.account_id,p.enabled FROM repositories r JOIN policies p ON p.repository_id=r.id WHERE r.id=${project}`;
    return row?oldRow(row) as Row:fail(404,'repository_not_found');
  }
  /**
   * scope for a synchronous callback that cannot wait for a read (a provider's resolve, a computer's eligibility): the same
   * checks, with the project as the in-memory directory holds it.
   */
  authorizedProject(actor:ActorContext,project:string,capability='tasks.read'): DirectoryProject {
    this.permit(actor,project,capability);
    return this.store.directory.project(project)??fail(404,'repository_not_found');
  }
  /**
   * A project's revision, read from PostgreSQL in one statement (one round trip). Inside a transaction (withConfigurationRevision,
   * after lockProjectConfiguration) it reads that transaction's snapshot.
   */
  async revision(target:ManagementCommand['target']): Promise<string> {
    if(target.project_id==='platform')throw new Error('the platform revision is read with platformRevision()');
    // Task commands are the only ones with a task target (check()); their revision is read from PostgreSQL.
    if(target.task_id!)throw new Error('a task revision is read with taskRevision()');
    // A project's revision covers its configuration only (#1361). Of the computer, only its generation (a reset) and desired
    // state count: a person sets desired by starting or stopping it, and the manager sets it to stopped when recovery fails,
    // which moves the revision once. state and revision are what the manager reports as the computer works; a busy computer
    // changes them every few seconds, so no read-then-submit caller could ever match them.
    const id=target.project_id,sql=this.store.pg.sql;
    const [row]=await sql`SELECT
      (SELECT to_jsonb(p) FROM policies p WHERE p.repository_id=${id}) AS policy,
      (SELECT json_build_array(e.generation,e.desired) FROM project_environments e WHERE e.repository_id=${id}) AS environment,
      (SELECT c.spec FROM computer_console_specs c WHERE c.repository_id=${id}) AS console_spec,
      (SELECT json_agg(json_build_array(s.id,s.revision) ORDER BY s.id) FROM schedules s WHERE s.project_id=${id}) AS schedules,
      (SELECT json_agg(json_build_array(sub.id,sub.revision) ORDER BY sub.id) FROM (
        SELECT c.id, c.revision FROM channel_event_subscriptions c WHERE c.project_ids @> ARRAY[${id}]::text[] AND c.state <> 'deleted'
        UNION ALL
        SELECT n.id, n.revision FROM notification_subscriptions n
        WHERE n.project_id=${id}
          AND NOT EXISTS (SELECT 1 FROM channel_event_subscriptions c WHERE c.id = n.id)
          AND NOT EXISTS (SELECT 1 FROM notification_subscription_migrations m WHERE m.subscription_id = n.id)
      ) sub) AS subscriptions,
      (SELECT coalesce(max(m.revision),0) FROM manager_revisions m WHERE m.repository_id=${id}) AS manager,
      (SELECT json_build_array(l.review_label,l.development_label,l.developing_label,l.needs_human_label) FROM project_labels l WHERE l.repository_id=${id}) AS labels,
      (SELECT h.config FROM role_config_heads h WHERE h.repository_id=${id}) AS roles,
      (SELECT json_agg(json_build_array(k.id,k.latest_version) ORDER BY k.id) FROM skills k WHERE k.repository_id=${id}) AS skills,
      (SELECT json_agg(json_build_array(e.id,e.version) ORDER BY e.id) FROM project_secret_environments e WHERE e.repository_id=${id}) AS secrets,
      (SELECT json_build_array(default_branch,release_cadence_days,next_planned_release_at,merge_p90_target_hours,
        conflict_ratio_target_pct,high_risk_sla_hours,main_ci_red_sla_hours,high_risk_patterns)
        FROM repository_delivery_health WHERE repository_id=${id}) AS pr_metrics_settings,
      (SELECT json_agg(json_build_array(workflow_path,workflow_name,is_primary,enabled) ORDER BY workflow_path)
        FROM repository_nightly_health WHERE repository_id=${id}) AS pr_metrics_nightly,
      (SELECT b.revision FROM public_board_settings b WHERE b.repository_id=${id}) AS board_settings,
      (SELECT json_agg(json_build_array(x.slug,x.revision) ORDER BY x.slug) FROM public_board_extensions x WHERE x.repository_id=${id}) AS board_extensions,
      (SELECT brs.revision FROM public_board_report_settings brs WHERE brs.repository_id=${id}) AS board_report_settings,
      (SELECT coalesce(json_agg(json_build_array(br.period_key,br.revision) ORDER BY br.period_key),'[]') FROM public_board_reports br WHERE br.repository_id=${id}) AS board_reports,
      (SELECT json_build_array(c.revision,c.goals_revision) FROM project_caretaking_settings c WHERE c.repository_id=${id}) AS caretaking_settings,
      (SELECT json_build_array(r.sha,r.files) FROM repository_rule_sources r WHERE r.repository_id=${id}) AS sources,
      (SELECT json_agg(json_build_array(m.id,m.version,m.model_name,m.api_url,m.api_key) ORDER BY m.id) FROM models m WHERE ${servesProject(sql,id)}) AS models,
      (SELECT coalesce(json_agg(json_build_object('id',t.id,'revision',t.revision) ORDER BY t.id),'[]') FROM project_event_triggers t WHERE t.project_id=${id}) AS event_triggers,
      (SELECT json_build_object('enabled',g.enabled,'grace_minutes',g.grace_minutes,'cancel_late_duplicate',g.cancel_late_duplicate,
        'excluded_workflows',g.excluded_workflows,'revision',g.revision) FROM actions_schedule_guard_settings g WHERE g.repository_id=${id}) AS actions_schedule_guard,
      (SELECT coalesce(json_agg(json_build_object('id',o.id,'updated_at',o.updated_at) ORDER BY o.id),'[]') FROM public_board_oidc_rules o WHERE o.repository_id=${id}) AS board_oidc_rules,
      (SELECT coalesce(json_agg(json_build_object('id',d.id,'updated_at',d.updated_at) ORDER BY d.id),'[]') FROM public_board_task_data_rules d WHERE d.repository_id=${id}) AS board_task_data_rules`;
    // Only the columns the policy copy had count, so a bookkeeping column (test_command, automation...) does not move it.
    const policy=row!.policy&&Object.fromEntries(policyCopyColumns.map(column=>[column,row!.policy[column]]));
    return parameterHash({...row,policy,manager:Number(row!.manager),board_scripts:boardScriptsRevision(this.store,id)});
  }
  private async withConfigurationRevision<T>(command: ManagementCommand, work: () => Promise<T>): Promise<T> {
    return this.store.pg.transaction(async sql => {
      await lockProjectConfiguration(sql, command.target.project_id);
      this.expectRevision(command.target, command.expected_revision, await this.revision(command.target));
      return await work();
    });
  }
  /** Checks a command against its target's revision now: the one submit checked, else read again (a resumed command). */
  private async expectCurrent(command: ManagementCommand, checked?: string): Promise<string> {
    return this.expectRevision(command.target, command.expected_revision, checked ?? await this.revisionOf(command.target));
  }

  /**
   * A task's revision: its row, its record and its latest supplemental instruction, read in one statement. The run clock
   * (runtime_*, active_since) are bookkeeping, not what a
   * person reads and acts on, so they do not move it.
   */
  async taskRevision(target:ManagementCommand['target']):Promise<string>{
    const [row]=await this.store.pg.sql`SELECT to_jsonb(t)-'runtime_ms'-'active_since'-'runtime_complete' AS task,
      (SELECT to_jsonb(r) FROM task_records r WHERE r.task_id=t.id) AS record,
      (SELECT max(h.id) FROM task_history h WHERE h.task_id=t.id AND h.type='supplemental_instruction') AS instructions
      FROM tasks t WHERE t.id=${target.task_id!} AND t.repository_id=${target.project_id}`;
    if(!row)fail(404,'task_not_found');
    return parameterHash({task:row!.task,record:row!.record,instructions:row!.instructions});
  }
  /**
   * The platform's revision, read from PostgreSQL: the changes of the computer defaults (their audit rows, which this
   * process may still be writing) and the platform commands that succeeded.
   */
  async platformRevision():Promise<string>{
    await this.store.auditWritten();
    const [row]=await this.store.pg.sql`SELECT
      (SELECT json_build_object('n',count(*),'t',max(created_at)) FROM audit WHERE action='settings.updated' AND resource_id LIKE 'computer.defaults%') AS audit,
      (SELECT json_build_object('n',count(*),'t',max(created_at)) FROM management_commands WHERE project_id='platform' AND state='succeeded') AS cmd`;
    return parameterHash({scope:'platform',audit:row!.audit,cmd:row!.cmd});
  }
  /** The revision of any target: a project's (revision), the platform's (platformRevision) or a task's (taskRevision). */
  async revisionOf(target:ManagementCommand['target']):Promise<string>{
    return target.task_id?this.taskRevision(target):target.project_id==='platform'?this.platformRevision():this.revision(target);
  }
  /**
   * Refuses a command read against an older revision; the refusal names the current one, so the caller can check and retry
   * once. The current revision is read beforehand (revisionOf) and given.
   */
  expectRevision(target:ManagementCommand['target'],expected:string,current:string):string{
    if(current!==expected)fail(409,'management_revision_conflict','expected_revision',{current_revision:current});
    return current;
  }
  private async policy(actor:ActorContext,project:string): Promise<Row|undefined> {
    const tenant=this.store.directory.project(project)?.tenant_id;
    const [row]=await this.store.pg.sql`SELECT tenant_id,revision,approval_operations,role_fields FROM management_policies WHERE tenant_id=${tenant??actor.tenant_id??''}`;
    return row;
  }
  private async fence(actor:ActorContext,project:string):Promise<string>{
    if(project==='platform')return parameterHash({scope:'platform',principal:actor.principal_id,auth:actor.authorization_revision});
    // Keep the pre-cutover canonical shape: integer flags, absent accounts and binary reference order.
    const [p]=await this.store.pg.sql`SELECT r.account_id,r.owner_id,
      (SELECT json_build_object('type',a.type,'app_id',a.app_id,'credentials',a.credentials) FROM accounts a WHERE a.id=r.account_id) AS account,
      (SELECT json_agg(json_build_object('ref',g.ref,'revision',g.revision,'status',g.status,'scope_pending',g.scope_pending::int,'present',ir.present::int) ORDER BY g.ref COLLATE "C")
        FROM github_installations g JOIN installation_repositories ir ON ir.installation_ref=g.ref WHERE g.account_id=r.account_id AND ir.repository_id=r.id) AS installations
      FROM repositories r WHERE r.id=${project}`;
    return parameterHash({project:{account_id:p!.account_id,owner_id:p!.owner_id},account:p!.account??undefined,installations:p!.installations??[],policy:await this.policy(actor,project)});
  }
  // Project secrets and board scripts are for a person's own session or assistant only: never a service principal, and
  // never a Feishu group's binding. Its principal is read in PostgreSQL, so that half is asynchronous.
  private assertHumanActor(actor:ActorContext): void {
    const principal=this.store.directory.principal(actor.principal_id);
    if(!principal||principal.kind!=='human')fail(403,'capability_forbidden');
  }
  /**
   * The operations a Feishu group's binding may never run, whatever its level grants: project secrets, the public board and
   * the delivery weekly report (#195). A group would otherwise be able to reconfigure the report and send its own card with
   * no console rate limit. Reading and writing it stays open to a person's own session and to their personal assistant.
   */
  private async refuseGroupBinding(actor:ActorContext,operation:string): Promise<void> {
    if(operation!=='project_secrets.add'&&!BOARD_MANAGEMENT_COMMAND_SET.has(operation)&&!DELIVERY_WEEKLY_REPORT_MANAGEMENT_COMMAND_SET.has(operation))return;
    if(await channelGet(this.store, 'SELECT 1 FROM channel_service_bindings WHERE principal_id=?',actor.principal_id))fail(403,'capability_forbidden');
  }
  private async assertHumanProjectSecretsActor(actor:ActorContext): Promise<void> {
    this.assertHumanActor(actor);
    await this.refuseGroupBinding(actor,'project_secrets.add');
  }
  async check(actor:ActorContext,command:Pick<ManagementCommand,'operation'|'target'|'arguments'>): Promise<void> {
    await this.checkNow(actor,command);
    await this.refuseGroupBinding(actor,command.operation);
  }
  /** check without the group binding's refusal: submit runs it before reading the project's revision. */
  private async checkNow(actor:ActorContext,command:Pick<ManagementCommand,'operation'|'target'|'arguments'>): Promise<void> {
    const {operation,target}=command,capability=commands[operation]?.capability??(operation==='configuration.pr'?'config.write':undefined);
    if(!capability)fail(400,'invalid_management_arguments');
    if(platformComputerOperations.has(operation)){
      if(target.project_id!=='platform'||target.task_id)fail(400,'invalid_management_target');
      if(actor.project_id||confinedTenants(actor))fail(403,'forbidden');
      superAdmin(this.user(actor));
      if(!this.computer)fail(503,'manager_not_configured');
      return;
    }
    if(operation==='project_secrets.add'||BOARD_MANAGEMENT_COMMAND_SET.has(operation))this.assertHumanActor(actor);
    const sql=this.store.pg.sql;
    // The project and the task, read at once; a refused or missing project is reported first.
    const [project,task]=await Promise.all([this.scope(actor,target.project_id,capability),
      target.task_id?sql`SELECT 1 FROM tasks WHERE id=${target.task_id} AND repository_id=${target.project_id}`:undefined]);
    if(task&&!task.length)fail(404,'task_not_found');
    if(operation.startsWith('task.')&&operation!=='task.create'&&!target.task_id!)fail(400,'task_target_required');
    if(!operation.startsWith('task.')&&target.task_id)fail(400,'invalid_management_target');
    if(operation==='task.create'&&target.task_id!)fail(400,'invalid_management_target');
    if(operation==='project_secrets.add')return;
    if(BOARD_MANAGEMENT_COMMAND_SET.has(operation)){
      if(['board.extension.run','board.script.save','board.script.delete','board.data.save','board.data.delete'].includes(operation)&&!this.boards)fail(503,'board_service_unavailable');
      return;
    }
    if(CARETAKING_METADATA_COMMAND_SET.has(operation))return;
    if(PR_METRICS_MANAGEMENT_COMMAND_SET.has(operation))return;
    if(operation==='actions_schedule_guard.update')return;
    if(environmentOperations.has(operation)){
      if(!this.computer)fail(503,'manager_not_configured');
      if(operation==='environment.configure')authorizeComputerSpec(this.user(actor),command.arguments);
      return;
    }
    // Stop/cancel remains available while disabled. Project defaults only persist configuration;
    // their switches take effect after an explicit enable. Execution commands still require an active project.
    if(!['task.pause','task.cancel','schedule.pause','schedule.delete','subscription.pause','subscription.delete'].includes(operation)){
      if(!project.enabled&&operation!=='project.update')fail(409,'project_disabled');
      // The installation's denial, the account's listing of the repository and the account, read at once and checked in order.
      const account=String(project.account_id);
      const [denied,[state]]=await Promise.all([executionDenials(this.store,[{account_id:account,repository_id:target.project_id}]),
        sql`SELECT EXISTS(SELECT 1 FROM installed_repositories WHERE repository_id=${target.project_id} AND account_id=${account} AND installed) AS installed,
          (SELECT credentials FROM accounts WHERE id=${account}) AS credentials`]);
      if(denied.size)fail(409,'installation_unavailable');
      if(!state!.installed)fail(409,'installation_scope_changed');
      // credentials is NOT NULL: none means no account.
      if(state!.credentials===null)fail(409,'account_unavailable');
      const credentials=this.store.secrets.open(state!.credentials,'account:'+account);
      if(!credentials.token&&!credentials.private_key)fail(409,'account_credentials_revoked');
    }
  }

  async effective(actor:ActorContext,project:string):Promise<Json>{
    await this.scope(actor,project);
    const rules=await this.rules.view(project),manager=await managerView(this.store,this.rules,project);
    const sources={sha:rules.sha,updated_at:rules.updated_at,needs_refresh:rules.needs_refresh};
    await this.scope(actor,project);
    let taskCreation:{allowed:boolean;reason:string|null}={allowed:true,reason:null};
    try{await this.check(actor,{operation:'task.create',target:{project_id:project},arguments:{}});}
    catch(error){if(!(error instanceof HttpError||error instanceof TaskError))throw error;taskCreation={allowed:false,reason:error.code};}
    const { role_templates: _roleTemplates, ...roles } = await roleApi(this.store,this.user(actor),'GET',new URL('http://local/api/repositories/'+project+'/roles'),{}) as {configuration:any;preview:{error?:string}[];role_templates?:unknown};
    const policy=await readPolicy(this.store,project);
    const effectiveTaskConcurrency=policy?.task_concurrency==null?defaultConcurrency(this.store):Number(policy.task_concurrency);
    return traceClean({project_id:project,revision:await this.revision({project_id:project}),bot_identity:await resolveBotIdentity(this.store,project),task_creation:taskCreation,auto_merge_policy:autoMergePolicy(this.store,project,policy),direct_branch_writes:directBranchWrites(this.store,project,policy),review_learning_mode:policy?.review_learning_mode==='direct'?'direct':'confirm',
      task_concurrency:policy?.task_concurrency==null?null:Number(policy.task_concurrency),task_concurrency_default:defaultConcurrency(this.store),review_reserved_slots:policy?.review_reserved_slots==null?null:Number(policy.review_reserved_slots),effective_review_reserved_slots:effectiveReviewReservedSlots(policy?.review_reserved_slots,effectiveTaskConcurrency),platform_task_concurrency:platformConcurrency(this.store),
      manager:{capability_ceiling:manager.capability_ceiling,prompt:manager.prompt,standing_rules:manager.standing_rules,events:manager.events,rules:manager.rules,migration:manager.migration},
      roles:{...roles,version:parameterHash(roles.configuration),roles:roles.configuration.roles.map((r:any)=>({...r,source:roles.configuration.follows_default?'builtin':'console'}))},
      skills:rules.files.filter((f:any)=>f.path.startsWith('.agents/skills/')).map((f:any)=>({path:f.path,source:f.source,version:sources.sha,content:f.effective})),
      skill_library:(await listSkills(this.store,project,{limit:100})).skills.map(({id,slug,origin,latest_version})=>({id,slug,origin,latest_version})),
      sources,capability_gaps:[...new Set(roles.preview.filter(r=>r.error).map(r=>r.error))],semantics:{defaults:'只影响之后新建的任务。',instructions:'追加记录，不改写旧 run 快照；后续步骤读取。',contract:'增加合同 revision，清除旧候选和验收。',adopt_config:'先暂停并等待旧执行结束，再显式采用新配置 revision。'}});
  }
  private async nextSteps(actor:ActorContext,target:ManagementCommand['target']):Promise<string[]>{
    try{authorize(actor,'tasks.write',{project_id:target.project_id});}catch{return [];}
    const [task]=await this.store.pg.sql`SELECT id,status FROM tasks WHERE id=${target.task_id!}`;if(!task)return [];
    if(['completed','succeeded','pr_opened','cancelled','superseded'].includes(task.status))return [];
    const result=['task.pause','task.cancel','task.instructions'];
    const active=this.tasks.hooks.active?.(task.id)||task.status==='running';
    if(!active&&['paused','failed','waiting_configuration','waiting_environment','waiting_permission','waiting_publication','waiting_pr_head','retry_wait','needs_replan','needs_help'].includes(task.status))result.push('task.retry');
    if(!active&&!(await this.store.pg.sql`SELECT 1 FROM github_effects WHERE task_id=${String(task.id)} AND state<>'pending' LIMIT 1`).length)result.push('task.contract','task.adopt-config');
    result.push('task.priority','task.relate');
    const allowed:string[]=[];
    for(const operation of result){try{await this.check(actor,{operation,target,arguments:{}});allowed.push(operation);}catch{/* not offered */}}
    return allowed;
  }
  async query(actor:ActorContext,input:Json):Promise<Json>{
    validate(querySchema,input);assertCurrent(actor);
    const operation=String(input.operation),target=input.target as ManagementCommand['target'],args=input.arguments as any;
    if(target.project_id)await this.scope(actor,target.project_id,['search_knowledge','read_knowledge','knowledge_versions'].includes(operation)?'knowledge.read':'tasks.read');
    const ids=target.project_id?[target.project_id]:this.projects(actor),offset=args.offset??0,limit=args.limit??20;
    if(schedulingQueries.includes(operation)){
      if(!this.schedulingQuery)fail(409,'scheduling_not_registered');
      return this.schedulingQuery!(actor,operation,target.project_id,args);
    }
    if(operation==='get_capabilities'){
      const confined=confinedTenants(actor);
      return {queries:queryNames,commands:Object.entries(commands).map(([operation,c])=>({operation,...c,available:!['knowledge.revise',...Object.keys(schedulingCommands)].includes(operation)||this.extensions.has(operation)})),scopes:listEffectiveScopes(this.store,actor.principal_id).filter(s=>s.state==='active'&&(!confined||s.scope!=='platform'&&s.tenant_id!==null&&confined.includes(s.tenant_id))&&(!actor.tenant_id||!s.tenant_id||s.tenant_id===actor.tenant_id)&&(!actor.project_id||s.scope!=='project'||s.project_id===actor.project_id))};
    }
    if(operation==='list_projects'){
      // scope for each project on the page: its checks, then the page's rows with their policies in one statement, read with
      // the bot identities (and the pending repositories on the first page of all projects); then the installations' denials.
      const page=ids.slice(offset,offset+limit),sql=this.store.pg.sql;
      for(const id of page)this.permit(actor,id,'tasks.read');
      const [rows,identities,pending]=await Promise.all([
        sql`SELECT r.full_name,r.account_id,${sql(policyColumns.map(column=>'p.'+column))} FROM repositories r JOIN policies p ON p.repository_id=r.id WHERE r.id=ANY(${page}::text[])`,
        botIdentities(this.store,page),
        !target.project_id&&offset===0?this.pendingRepositories(actor):undefined]);
      const projects=new Map(rows.map(row=>[String(row.repository_id),oldRow(row)]));
      if(page.some(id=>!projects.has(id)))fail(404,'repository_not_found');
      const denied=await executionDenials(this.store,page.map(id=>({account_id:String(projects.get(id)!.account_id),repository_id:id})));
      return {projects:page.map(id=>{
      const {full_name,account_id,...policy}=projects.get(id)!;
      return {id,tenant_id:this.store.directory.project(id)?.tenant_id,full_name,enabled:!!policy.enabled,capability_ceiling:projectCeiling(this.store,id,policy),...identities.get(id),configuration_gaps:[...(!policy.model_id?['model_not_configured']:[]),...(denied.has(account_id+'\n'+id)?['installation_unavailable']:[])],url:'#/projects/'+id+'/basic'};
    }),total:ids.length,next_offset:offset+limit<ids.length?offset+limit:null,
      ...(pending?{pending_repositories:pending.map(r=>({id:r.id,full_name:r.full_name,started:false,self_start:r.self_start,tenant_id:'github.com:'+r.owner_id}))}:{})};
    }
    if(operation==='get_effective_config'){if(!target.project_id)fail(400,'project_target_required');return this.effective(actor,target.project_id);}
    if(operation==='list_skills'){
      if(!target.project_id)fail(400,'project_target_required');
      const page=await listSkills(this.store,target.project_id,{
        origin:args.origin as SkillOrigin|undefined,
        query:typeof args.query==='string'?args.query:undefined,
        include_builtin:args.include_builtin,
        offset,
        limit,
      });
      return traceClean({...page,project_id:target.project_id,revision:await this.revision({project_id:target.project_id}),repository_sources:await listTrustedCacheRepositorySkills(this.store,target.project_id)});
    }
    if(operation==='get_skill'){
      if(!target.project_id)fail(400,'project_target_required');
      if(typeof args.id!=='string'||!args.id)fail(400,'invalid_management_arguments');
      return traceClean({...await getSkill(this.store,target.project_id,args.id,{version:args.version,include_content:args.include_content}),project_id:target.project_id,revision:await this.revision({project_id:target.project_id})});
    }
    if(operation==='list_skill_versions'){
      if(!target.project_id)fail(400,'project_target_required');
      if(typeof args.id!=='string'||!args.id)fail(400,'invalid_management_arguments');
      return traceClean({...await listSkillVersions(this.store,target.project_id,args.id,{offset,limit}),project_id:target.project_id});
    }
    if(operation==='list_project_secrets'){
      if(!target.project_id||target.project_id==='platform')fail(400,'project_target_required');
      await this.assertHumanProjectSecretsActor(actor);
      const repo=await this.scope(actor,target.project_id,'config.write');
      const envFilter=typeof args.environment==='string'&&args.environment.trim()?args.environment.trim():undefined;
      return traceClean({
        project_id:repo.id,
        project_name:repo.full_name,
        revision:await this.revision({project_id:repo.id}),
        console_path:projectSecretsConsolePath(repo.id),
        environments:await listProjectSecretEnvironments(this.store,repo.id,{trusted:true,environment:envFilter}),
      });
    }
    if(BOARD_MANAGEMENT_QUERY_SET.has(operation)){
      if(!target.project_id||target.project_id==='platform')fail(400,'project_target_required');
      await assertHumanBoardAdminActor(this.store,actor);
      await this.scope(actor,target.project_id,BOARD_MANAGEMENT_READ_QUERY_SET.has(operation)?'tasks.read':'config.write');
      return traceClean(await runBoardManagementQuery(this.store,actor,this.user(actor),operation,target.project_id,args,await this.revision({project_id:target.project_id}),this.boards));
    }
    if(CARETAKING_MANAGEMENT_QUERY_SET.has(operation)){
      if(!target.project_id||target.project_id==='platform')fail(400,'project_target_required');
      await this.scope(actor,target.project_id,'tasks.read');
      return traceClean(await runCaretakingManagementQuery(this.store,actor,operation,target.project_id,args,await this.revision({project_id:target.project_id})));
    }
    if(PR_METRICS_MANAGEMENT_QUERY_SET.has(operation)){
      const rev = target.project_id && target.project_id !== 'platform' ? await this.revision({ project_id: target.project_id }) : undefined;
      return traceClean(await runPrMetricsManagementQuery(this.store,actor,operation,target.project_id,ids,args,rev));
    }
    if(EVENT_TRIGGER_MANAGEMENT_QUERY_SET.has(operation)){
      if((operation==='describe_event_schemas'||operation==='describe_automation_script_sdk')&&(!target.project_id||target.project_id==='platform')){
        return traceClean(await runEventTriggerManagementQuery(this.store,actor,operation,'platform',args,'platform'));
      }
      if(!target.project_id||target.project_id==='platform')fail(400,'project_target_required');
      await this.scope(actor,target.project_id,'tasks.read');
      if(operation==='preview_event_trigger_script'&&typeof args.event==='string'&&isDispatchAutomationEvent(args.event.trim())){
        return traceClean(await runUnifiedAutomationManagementQuery(this.store,actor,operation,target.project_id,args,await this.revision({project_id:target.project_id})));
      }
      return traceClean(await runEventTriggerManagementQuery(this.store,actor,operation,target.project_id,args,await this.revision({project_id:target.project_id})));
    }
    if(UNIFIED_AUTOMATION_QUERY_SET.has(operation)){
      if(!target.project_id||target.project_id==='platform')fail(400,'project_target_required');
      await this.scope(actor,target.project_id,'tasks.read');
      return traceClean(await runUnifiedAutomationManagementQuery(this.store,actor,operation,target.project_id,args,await this.revision({project_id:target.project_id})));
    }
    if(ACTIONS_SCHEDULE_GUARD_MANAGEMENT_QUERY_SET.has(operation)){
      if(!target.project_id||target.project_id==='platform')fail(400,'project_target_required');
      await this.scope(actor,target.project_id,'tasks.read');
      return traceClean(await runActionsScheduleGuardManagementQuery(this.store,actor,operation,target.project_id,args,await this.revision({project_id:target.project_id})));
    }
    if(DELIVERY_WEEKLY_REPORT_MANAGEMENT_QUERY_SET.has(operation)){
      if(!target.project_id||target.project_id==='platform')fail(400,'project_target_required');
      await this.scope(actor,target.project_id,'config.write');
      return traceClean(await runDeliveryWeeklyReportManagementQuery(this.store,actor,operation,target.project_id,args,await this.revision({project_id:target.project_id}),this.deliveryWeeklyReportWorker));
    }
    if(operation==='search_knowledge'){if(!target.project_id)fail(400,'project_target_required');if(!this.knowledgeSearch)fail(409,'knowledge_not_registered');return this.knowledgeSearch!(actor,target.project_id,args.query??'',offset,limit);}
    if(['read_knowledge','knowledge_versions'].includes(operation)){if(!target.project_id||typeof args.id!=='string')fail(400,'knowledge_target_required');if(!this.knowledgeRead)fail(409,'knowledge_not_registered');return this.knowledgeRead!(actor,target.project_id,args.id,args.revision,operation==='knowledge_versions',args.baseline);}
    if(operation==='list_tasks'){
      const rows=[...await this.store.pg.sql`SELECT id,repository_id FROM tasks WHERE repository_id=ANY(${ids}) ORDER BY created_at DESC,id DESC LIMIT ${limit+1} OFFSET ${offset}`],more=rows.length>limit;rows.splice(limit);
      return {tasks:await Promise.all(rows.map(t=>this.query(actor,{operation:'get_task',target:{task_id:t.id,project_id:t.repository_id},arguments:{}}))),next_offset:more?offset+limit:null};
    }
    if(operation==='get_task'){
      if(!target.task_id||!target.project_id)fail(400,'task_target_required');
      if(!(await this.store.pg.sql`SELECT 1 FROM tasks WHERE id=${target.task_id!} AND repository_id=${target.project_id}`).length)fail(404,'task_not_found');
      const section=args.section??'detail',base='/api/tasks/'+target.task_id;
      if(section==='logs'){
        const rows=oldRows(await this.store.pg.sql`SELECT id,content,content_ref,created_at FROM task_logs WHERE task_id=${target.task_id!} ORDER BY seq LIMIT ${limit+1} OFFSET ${offset}`),more=rows.length>limit;rows.splice(limit);
        const text=async(r:Record<string,any>)=>{try{return await logContent(this.store,r);}catch(error){return JSON.stringify({type:'log_unreadable',...unreadable(error)});}};
        return traceClean({logs:await Promise.all(rows.map(async({content_ref,...r})=>({...r,source_ref:'task_logs:'+r.id,content:String(await text({...r,content_ref})).slice(0,24000)}))),next_offset:more?offset+limit:null});
      }
      if(section==='roles')return traceClean((await roleApi(this.store,this.user(actor),'GET',new URL('http://local'+base+'/roles?after='+offset+'&limit='+limit),{}))!);
      if(section!=='detail'){
        // Knowledge records have their own ACL. A trace source must not turn into a knowledge reader.
        if(section==='source'&&!/^(task_runs:|task_history:|task_logs:|task_tools:|role_snapshots:|github_effects:|model_requests:|project_memories:|contract:revision:|task:)/.test(args.source??''))fail(403,'trace_source_forbidden');
        if(section==='source')authorize(actor,'knowledge.read',{project_id:target.project_id});
        return traceClean(await taskTrace(this.store,target.task_id!,new URL('http://local'+base+'/'+section+'?after='+offset+'&limit='+limit+'&ref='+encodeURIComponent(args.source??'')),section,{actor}));
      }
      const result=(await taskQueries(this.store,this.user(actor),new URL('http://local'+base)))!;
      return traceClean({...result,revision:await this.taskRevision(target),allowed_next_steps:await this.nextSteps(actor,target),url:'#/projects/'+target.project_id+'/activity',logs_url:base+'/logs',runs_url:base+'/runs'});
    }
    if(operation==='get_usage'){
      // count and sums as numbers, as SQLite returned them.
      const rows=(await this.store.pg.sql`SELECT repository_id,currency,count(*)::int requests,sum(input_tokens)::float8 input_tokens,sum(output_tokens)::float8 output_tokens,sum(cost)::float8 cost,count(*) FILTER (WHERE cost IS NULL)::int unpriced_requests FROM model_requests WHERE repository_id=ANY(${ids}) GROUP BY repository_id,currency ORDER BY repository_id,currency LIMIT ${limit+1} OFFSET ${offset}`).map(row=>({...row})),more=rows.length>limit;rows.splice(limit);
      return {usage:rows,next_offset:more?offset+limit:null};
    }
    if(operation==='get_computer_defaults'){
      if(!this.computer)fail(503,'manager_not_configured');
      const view=await this.computer!.call('GET','/v1/defaults');
      const isSuper=this.user(actor).role==='super_admin'&&!actor.project_id&&!confinedTenants(actor);
      if(isSuper)return traceClean({...view,revision:await this.platformRevision()});
      const envView=view?.environment&&typeof view.environment==='object'?view.environment:{};
      return traceClean({defaults:view?.defaults??null,
        environment:{egress:envView.egress,packages:envView.packages??[],has_setup_script:typeof envView.setup_script==='string'&&envView.setup_script.trim().length>0,env_keys:envView.env&&typeof envView.env==='object'?Object.keys(envView.env).sort():[]},
        toolchain:view?.toolchain??null,global_image:view?.global_image??null,
        build:view?.build?{state:view.build.state,tag:view.build.tag??null,finished_at:view.build.finished_at??null}:null,read_only:true});
    }
    if(operation==='get_environment'){
      if(!target.project_id)fail(400,'project_target_required');
      if(!this.computer)fail(503,'manager_not_configured');
      const live=await this.computer!.call('GET','/v1/projects/'+target.project_id).catch(()=>null);
      if(live?.computer)await syncConsoleComputer(this.store,target.project_id,live.computer);
      const user=this.user(actor);
      const safeLive=live?.computer?{...live,computer:sanitizeComputerForActor(user,live.computer)}:live;
      const projectTools=this.projectTools?await this.projectTools.view(target.project_id,{includeFiles:false}).catch(()=>null):null;
      return traceClean({project_id:target.project_id,revision:await this.revision({project_id:target.project_id}),environment:safeLive,...(projectTools?{project_tools:projectTools}:{}),url:'#/projects/'+target.project_id+'/machine'});
    }
    if(operation==='list_precompiled_images'){
      if(actor.project_id||confinedTenants(actor))fail(403,'forbidden');
      superAdmin(this.user(actor));
      if(!this.computer)fail(503,'manager_not_configured');
      return traceClean(await this.computer!.call('GET','/v1/precompiled-images'));
    }
    if(operation==='list_audit'){
      const rows=oldRows(await this.store.pg.sql`SELECT * FROM management_commands WHERE project_id=ANY(${ids}) ORDER BY created_at DESC,id DESC LIMIT ${limit+1} OFFSET ${offset}`),more=rows.length>limit;rows.splice(limit);
      return {audit:rows.map(r=>this.receipt(r)),next_offset:more?offset+limit:null};
    }
    return fail(400,'unknown_management_query');
  }
  receipt(row:Row):Json {
    const {arguments:args,result,target,...safe}=row;
    if(row.operation==='project_secrets.add')delete safe.parameter_hash;
    return redactEgress(traceClean({...safe,target:JSON.parse(target),arguments:JSON.parse(args),result:result?JSON.parse(result):null}));
  }
  /** A command row in its SQLite shape, from PostgreSQL. */
  private async row(id:string):Promise<Row|undefined>{
    const [row]=await this.store.pg.sql`SELECT * FROM management_commands WHERE id=${id}`;
    return row?oldRow(row):undefined;
  }
  async read(actor:ActorContext,id:string):Promise<Json> {
    const row=await this.row(id);if(!row)fail(404,'management_command_not_found');
    if(row!.project_id==='platform'){superAdmin(this.user(actor));}else await this.scope(actor,row!.project_id);return this.receipt(row!);
  }
  async submit(actor:ActorContext,input:Json,consolePolicyPatch=false):Promise<Json>{
    // The rule files' console layer is gone (#935): an old client learns what replaces it instead of a schema error.
    if(input?.operation==='rules.update')throw Object.assign(new HttpError(410,'rules_update_removed'),{detail:rulesUpdateRemoved});
    if(input?.operation==='workflow.update')throw Object.assign(new HttpError(410,'workflow_update_removed'),{detail:'固定工作类型已退役（#1122）：请用 manager.update 修改统一 Manager 提示词与事件规则，或用 roles.update 修改角色提示词与权限。'});
    if(input?.operation==='configuration.pr')throw Object.assign(new HttpError(410,'configuration_pr_removed'),{detail:configurationPrRemoved});
    // Deprecated compatibility field (#1269): accept legacy boolean workflow_changes on task.create and strip it cleanly.
    const normalizedInput=input?.operation==='task.create'&&input?.arguments&&typeof input.arguments==='object'&&!Array.isArray(input.arguments)&&typeof (input.arguments as Json).workflow_changes==='boolean'
      ? {...input,arguments:Object.fromEntries(Object.entries(input.arguments as Json).filter(([k])=>k!=='workflow_changes'))}
      : input;
    validate(commandSchema,normalizedInput);const submitted=normalizedInput as unknown as ManagementCommand,entry=commands[submitted.operation]!;
    validate(entry.arguments,submitted.arguments);
    if(submitted.operation==='project_secrets.add'||BOARD_MANAGEMENT_COMMAND_SET.has(submitted.operation))this.assertHumanActor(actor);
    if(!platformComputerOperations.has(submitted.operation))await this.scope(actor,submitted.target.project_id,entry.capability);
    const usesRawBoardFiles=submitted.operation==='board.script.save'||submitted.operation==='board.data.save'||submitted.operation==='board.extension.save'||submitted.operation==='board.report.roadmap.save'||submitted.operation==='board.report.period.save'||(submitted.operation==='board.extension.run'&&submitted.arguments.draft!==undefined);
    const cleanedArgs=configuredRedactor(this.store).clean(submitted.arguments);
    const persistedArgs=submitted.operation==='project_secrets.add'
      ? sanitizeProjectSecretsAddArguments(cleanedArgs)
      : usesRawBoardFiles
        ? sanitizeBoardExtensionCommandArgs(this.store,submitted.target.project_id,submitted.operation,cleanedArgs,submitted.arguments)
        : cleanedArgs;
    const command={...submitted, arguments:persistedArgs};
    const hash=parameterHash(command);
    // One command per principal and idempotency key (#312): the same parameters replay its receipt, different ones are
    // refused. The unique key decides between two submits of it at once; the one that did not insert replays.
    const replay=async()=>{
      const [previous]=await this.store.pg.sql`SELECT * FROM management_commands WHERE principal_id=${actor.principal_id} AND idempotency_key=${command.idempotency_key}`;
      if(!previous)return null;
      if(previous.parameter_hash!==hash)fail(409,'idempotency_conflict');
      return this.receipt(oldRow(previous));
    };
    // A project's or the platform's revision is checked before the replay is looked up; a replay still wins over the refusal.
    let projectRevision:string|undefined,refused:unknown;
    if(!command.target.task_id){try{await this.checkNow(actor,command);projectRevision=this.expectRevision(command.target,command.expected_revision,await this.revisionOf(command.target));await this.refuseGroupBinding(actor,command.operation);}catch(error){refused=error;}}
    const earlier=await replay();if(earlier)return earlier;
    if(refused)throw refused;
    // A task's revision is read from PostgreSQL.
    const taskRevision=command.target.task_id?(await this.check(actor,command),await this.taskRevision(command.target)):undefined;
    const fence=await this.fence(actor,command.target.project_id);
    await this.check(actor,command);const current=projectRevision??this.expectRevision(command.target,command.expected_revision,taskRevision!);
    // Authorized commands execute directly: what an actor may do is configured in the console, with no approval step.
    const id=randomId(),time=now();
    const tenantId=command.target.project_id==='platform'?'':this.store.directory.project(command.target.project_id)!.tenant_id;
    // A command of a management conversation that was deleted (#56) is not inserted: a tool that was already running
    // would otherwise write its arguments after the purge emptied them. The conversation is locked for share in the
    // transaction that inserts, so this either precedes the deletion (whose purge then empties the arguments) or waits
    // for it and finds the tombstone. Both forms of a console conversation's source name the same conversation.
    const source=String(command.source_conversation??''),sourceId=source.startsWith('console:conversation:')?source.slice('console:conversation:'.length):source;
    const [inserted]=await this.store.pg.transaction(async sql=>{
      const deleted=sourceId?(await sql`SELECT deleted_at FROM management_conversations WHERE id=${sourceId} FOR SHARE`)[0]?.deleted_at:null;
      // A command that was inserted before the deletion still replays: the replay looked up above found none, one that
      // raced it in may have inserted by now.
      if(deleted&&!(await sql`SELECT 1 FROM management_commands WHERE principal_id=${actor.principal_id} AND idempotency_key=${command.idempotency_key}`).length)fail(409,'conversation_deleted');
      return await sql`INSERT INTO management_commands(id,principal_id,tenant_id,project_id,channel,operation,target,arguments,expected_revision,idempotency_key,parameter_hash,authorization_revision,execution_fence,source_conversation,source_message,state,before_revision,created_at,updated_at)
        VALUES(${id},${actor.principal_id},${tenantId},${command.target.project_id},${actor.channel},${command.operation},${JSON.stringify(command.target)},${JSON.stringify(command.arguments)},${command.expected_revision},${command.idempotency_key},${hash},${actor.authorization_revision},${fence},${command.source_conversation},${command.source_message},'pending',${current},${time},${time})
        ON CONFLICT (principal_id,idempotency_key) DO NOTHING RETURNING id`;
    });
    if(!inserted)return (await replay())!;
    const row={id};
    return this.execute(actor,row.id,command,(submitted.operation==='project_secrets.add'||usesRawBoardFiles)?submitted:undefined,taskRevision??projectRevision,consolePolicyPatch);
  }
  private command(row:Row):ManagementCommand{return {operation:row.operation,target:JSON.parse(row.target),arguments:JSON.parse(row.arguments),expected_revision:row.expected_revision,idempotency_key:row.idempotency_key,source_conversation:row.source_conversation,source_message:row.source_message};}
  async resume(actor:ActorContext,id:string):Promise<Json>{
    const row=await this.row(id);if(!row)fail(404,'management_command_not_found');
    if(row!.principal_id!==actor.principal_id)fail(403,'command_operator_required');
    await this.check(actor,this.command(row!));
    if(this.inFlightImports.has(id))return this.receipt(row!);
    if(['pending','unknown','executing'].includes(row!.state))return this.execute(actor,id,this.command(row!));
    return this.receipt(row!);
  }
  /**
   * checked is the revision submit has just checked (a task's, or a project's before anything was awaited, as its caller read
   * it): a command is held to the revision it was submitted against. A resumed command reads it again.
   */
  private async execute(actor:ActorContext,id:string,command:ManagementCommand,rawCommand?:ManagementCommand,checked?:string,consolePolicyPatch=false):Promise<Json>{
    const extension=this.extensions.get(command.operation);
    try{
      const row=(await this.row(id))!;
      await this.sourceGuard?.(row);
      if(row.principal_id!==actor.principal_id||row.authorization_revision!==actor.authorization_revision)fail(409,'authorization_changed');
      await this.check(actor,command);
      if(row.execution_fence!==await this.fence(actor,command.target.project_id))fail(409,'execution_context_changed');
      if(extension){
        // Any uncertain external response is reconciled using the persisted effect key, never blindly retried.
        if(['executing','unknown'].includes(row.state)){
          const found=await extension.reconcile(actor,command,id);await this.sourceGuard?.(row);await this.check(actor,command);
          if(found)await this.finish(id,'succeeded',found);else await this.finish(id,'unknown',{error:'external_result_unknown',reconcile_required:true});
        }else{
          await this.expectCurrent(command,checked);
          await this.executing(id);
          const result=await extension.execute(actor,command,id);await this.sourceGuard?.(row);await this.check(actor,command);await this.finish(id,'succeeded',result);
        }
      }else if(BOARD_MANAGEMENT_COMMAND_SET.has(command.operation)){
        const needsRaw=(command.operation==='board.script.save'||command.operation==='board.data.save'||command.operation==='board.extension.save'||command.operation==='board.report.roadmap.save'||command.operation==='board.report.period.save'||(command.operation==='board.extension.run'&&command.arguments.draft!==undefined));
        if(needsRaw&&!rawCommand)fail(409,'board_extension_command_not_resumable');
        await this.expectCurrent(command,checked);
        await this.executing(id);
        const repoRedactor=configuredRedactor(this.store,command.target.project_id);
        try{
          const result=await executeBoardManagementCommand(
            this.store,
            actor,
            this.user(actor),
            command.operation,
            command.target.project_id,
            needsRaw?rawCommand!.arguments:command.arguments,
            this.boards,
          );
          await this.finish(id,'succeeded',repoRedactor.clean(result) as Json);
        }catch(error){
          await this.finish(id,'failed',repoRedactor.clean({error:error instanceof HttpError||error instanceof TaskError?error.code:'management_tool_failed',http_status:error instanceof HttpError?error.status:503,...(error instanceof HttpError&&error.field?{field:error.field}:{}),...(error instanceof HttpError&&error.detail?{detail:error.detail}:{})}) as Json);
        }
      }else if(CARETAKING_MANAGEMENT_COMMAND_SET.has(command.operation)){
        await this.expectCurrent(command,checked);
        await this.executing(id);
        const repoRedactor=configuredRedactor(this.store,command.target.project_id);
        try{
          const result=await executeCaretakingManagementCommand(
            this.store,
            actor,
            command.operation,
            command.target.project_id,
            command.arguments,
          );
          await this.finish(id,'succeeded',repoRedactor.clean(result) as Json);
        }catch(error){
          await this.finish(id,'failed',repoRedactor.clean({error:error instanceof HttpError||error instanceof TaskError?error.code:'management_tool_failed',http_status:error instanceof HttpError?error.status:503,...(error instanceof HttpError&&error.field?{field:error.field}:{}),...(error instanceof HttpError&&error.detail?{detail:error.detail}:{})}) as Json);
        }
      }else if(PR_METRICS_MANAGEMENT_COMMAND_SET.has(command.operation)){
        await this.expectCurrent(command,checked);
        await this.executing(id);
        const repoRedactor=configuredRedactor(this.store,command.target.project_id);
        try{
          const result=await executePrMetricsManagementCommand(
            this.store,
            actor,
            command.operation,
            command.target.project_id,
            command.arguments,
          );
          await this.finish(id,'succeeded',repoRedactor.clean(result) as Json);
        }catch(error){
          await this.finish(id,'failed',repoRedactor.clean({error:error instanceof HttpError||error instanceof TaskError?error.code:'management_tool_failed',http_status:error instanceof HttpError?error.status:503,...(error instanceof HttpError&&error.field?{field:error.field}:{}),...(error instanceof HttpError&&error.detail?{detail:error.detail}:{})}) as Json);
        }
      }else if(EVENT_TRIGGER_MANAGEMENT_COMMAND_SET.has(command.operation)||UNIFIED_AUTOMATION_COMMAND_SET.has(command.operation)){
        await this.expectCurrent(command,checked);
        await this.executing(id);
        const repoRedactor=configuredRedactor(this.store,command.target.project_id);
        try{
          let callerTier: WriteTier | null = null;
          if((command.operation==='event_trigger.save'||command.operation==='automation_rule.save'||command.operation==='rule_suggestion.adopt')&&command.source_conversation){
            const [conv]=await this.store.pg.sql`SELECT 1 FROM management_conversations WHERE id=${command.source_conversation} LIMIT 1`;
            if(conv){
              const role=serviceRole(this.store,managementAssistant);
              if(role){
                try{ callerTier=githubWriteTier(JSON.parse(String(role.permissions||'{}')) as RolePermissions,'assistant'); }catch{ callerTier='read'; }
              }
            }
          }
          const result=UNIFIED_AUTOMATION_COMMAND_SET.has(command.operation)
            ? await executeUnifiedAutomationManagementCommand(
                this.store,
                actor,
                command.operation,
                command.target.project_id,
                command.arguments,
                { callerTier, githubUrl: this.githubUrl },
              )
            : await executeEventTriggerManagementCommand(
                this.store,
                actor,
                command.operation,
                command.target.project_id,
                command.arguments,
                { callerTier },
              );
          await this.finish(id,'succeeded',repoRedactor.clean(result) as Json);
        }catch(error){
          await this.finish(id,'failed',repoRedactor.clean({error:error instanceof HttpError||error instanceof TaskError?error.code:'management_tool_failed',http_status:error instanceof HttpError?error.status:503,...(error instanceof HttpError&&error.field?{field:error.field}:{}),...(error instanceof HttpError&&error.detail?{detail:error.detail}:{})}) as Json);
        }
      }else if(ACTIONS_SCHEDULE_GUARD_MANAGEMENT_COMMAND_SET.has(command.operation)){
        await this.expectCurrent(command,checked);
        await this.executing(id);
        const repoRedactor=configuredRedactor(this.store,command.target.project_id);
        try{
          const result=await executeActionsScheduleGuardManagementCommand(
            this.store,
            actor,
            command.operation,
            command.target.project_id,
            command.arguments,
            this.actionsScheduleGuard,
          );
          await this.finish(id,'succeeded',repoRedactor.clean(result) as Json);
        }catch(error){
          await this.finish(id,'failed',repoRedactor.clean({error:error instanceof HttpError||error instanceof TaskError?error.code:'management_tool_failed',http_status:error instanceof HttpError?error.status:503,...(error instanceof HttpError&&error.field?{field:error.field}:{}),...(error instanceof HttpError&&error.detail?{detail:error.detail}:{})}) as Json);
        }
      }else if(DELIVERY_WEEKLY_REPORT_MANAGEMENT_COMMAND_SET.has(command.operation)){
        await this.expectCurrent(command,checked);
        await this.executing(id);
        const repoRedactor=configuredRedactor(this.store,command.target.project_id);
        try{
          const result=await executeDeliveryWeeklyReportManagementCommand(
            this.store,
            actor,
            command.operation,
            command.target.project_id,
            command.arguments,
            this.deliveryWeeklyReportWorker,
          );
          await this.finish(id,'succeeded',repoRedactor.clean(result) as Json);
        }catch(error){
          await this.finish(id,'failed',repoRedactor.clean({error:error instanceof HttpError||error instanceof TaskError?error.code:'management_tool_failed',http_status:error instanceof HttpError?error.status:503,...(error instanceof HttpError&&error.field?{field:error.field}:{}),...(error instanceof HttpError&&error.detail?{detail:error.detail}:{})}) as Json);
        }
      }else if(asyncComputerOperations.has(command.operation)){
        await this.expectCurrent(command,checked);
        await this.executing(id);
        const result=await this.executeComputerCommand(actor,command);
        await this.finish(id,'succeeded',result);
      }else if(command.operation==='skill.import'){
        await this.expectCurrent(command,checked);
        await this.executing(id);
        this.inFlightImports.add(id);
        const user=this.user(actor);
        try{
          const imported=await importRepositorySkills(
            this.store,
            command.target.project_id,
            command.arguments,
            user.id,
            {
              githubUrl:this.githubUrl,
              // Inside the import's transaction, after the project configuration lock: the revision is read again there.
              beforeCommit:async()=>{
                await this.sourceGuard?.(row);
                await this.check(actor,command);
                await this.expectCurrent(command);
              },
            },
          );
          await this.finish(id,'succeeded',{...imported,imported:imported.imported.map(entry=>({...entry,version:stripSkillVersionContent(entry.version)})),effect:'future_tasks'});
        }catch(error){
          // importRepositorySkills validates all inputs before its atomic transaction commit;
          // any throw before returning leaves the skill library unchanged, so record failed rather than unknown.
          await this.finish(id,'failed',{error:error instanceof HttpError||error instanceof TaskError?error.code:'management_tool_failed',http_status:error instanceof HttpError?error.status:503,...(error instanceof HttpError&&error.field?{field:error.field}:{}),...(error instanceof HttpError&&error.detail?{detail:error.detail}:{})});
        }finally{
          this.inFlightImports.delete(id);
        }
      }else if(command.operation.startsWith('task.')){
        // Task commands commit in PostgreSQL; the command row records the outcome after.
        await this.check(actor,command);
        await this.expectCurrent(command,checked);
        const user=this.user(actor),{operation,target,arguments:args}=command;
        const action=operation.slice(5),url=action==='create'?'/api/tasks':'/api/tasks/'+target.task_id+'/'+action;
        const body=action==='create'?{repository_id:target.project_id,...args}:action==='contract'?{...args,expected_revision:(await new TaskRecords(this.store).get(target.task_id!)).revision}:args;
        let result=(await this.tasks.api(user,action==='contract'?'PATCH':'POST',new URL('http://local'+url),body))!;
        if(!result)fail(409,'task_operation_unavailable');
        result={...result,task_url:result.id?'/api/tasks/'+result.id:'/api/tasks/'+target.task_id};
        if(action==='create'&&result.id)await this.taskCreated?.(row,String(result.id));
        await this.finish(id,'succeeded',result,await this.revisionOf(target));
      }else if(command.operation==='roles.update'){
        // The roles API reads task state in PostgreSQL, so it runs outside the command's PostgreSQL transaction and saves the
        // roles in its own; the roles' own expected revision still guards that save.
        await this.check(actor,command);
        await this.expectCurrent(command,checked);
        const user=this.user(actor),{target,arguments:args}=command;
        const allowed=JSON.parse((await this.policy(actor,target.project_id))?.role_fields??'["enabled","controller","roles","skills"]');
        // Deleting roles and restoring the defaults (#1068) both rewrite the roles.
        if(Object.keys(args).some(k=>k!=='expected_revision'&&!allowed.includes(['deleted_roles','follow_default'].includes(k)?'roles':k)))fail(403,'role_setting_forbidden');
        const result=(await this.withConfigurationRevision(command, () => roleApi(this.store,user,'PUT',new URL('http://local/api/repositories/'+target.project_id+'/roles'),args)))!;
        await this.finish(id,'succeeded',{...result,effect:'future_tasks'});
      }else {
        await this.check(actor,command);
        await this.expectCurrent(command,checked);
        const user=this.user(actor),{operation,target,arguments:args}=command;
        let result:Json;
        if(operation==='project.update'){
          const patch=()=>updatePolicy(this.store,user,target.project_id,args);
          // The console PATCH has no caller-supplied aggregate revision. It merges fields under the policy writer's lock.
          result=consolePolicyPatch?await patch():await this.withConfigurationRevision(command,patch);
          result.policy = { ...(result.policy as Json), ...await projectLabels(this.store, target.project_id) };
        }else if(operation==='manager.update'){
          const { before, saved } = await this.withConfigurationRevision(command, async () => {
            const before = await readManagerPrompt(this.store, target.project_id);
            return { before, saved: await applyManagerChange(this.store, target.project_id, args, user.id) };
          });
          const after=saved;
          const hasPromptChange=args.prompt!==undefined||args.content!==undefined;
          const managerConfigUrl='#/projects/'+target.project_id+'/automation';
          result={saved:true,effective:true,source:'console',manager_revision:saved.revision,effect:'future_tasks',diff:{before:{revision:before.revision,prompt:before.content},after:{revision:saved.revision,prompt:after.content}},
            ...(hasPromptChange?{rollback:{operation:'manager.update',target:{project_id:target.project_id},arguments:{prompt:before.content},expected_revision:await this.revision(target)}}:{}),
            configuration_url:managerConfigUrl,
            notice:'自动化规则与 AI 分派配置已保存为第 '+saved.revision+' 版，只影响之后的分派和新建任务；已有 run 保留原配置。'};
        }else if(operation==='skill.save'){
          const hasId=typeof args.id==='string'&&args.id.length>0,hasSlug=typeof args.slug==='string'&&args.slug.length>0;
          if((hasId&&hasSlug)||(!hasId&&!hasSlug))fail(400,'invalid_management_arguments');
          const saved=await this.withConfigurationRevision(command, () => hasId
            ? updateConsoleSkill(this.store,target.project_id,String(args.id),{expected_version:args.expected_version,files:args.files},user.id)
            : (args.expected_version!==undefined?fail(400,'invalid_management_arguments'):createConsoleSkill(this.store,target.project_id,{slug:args.slug,files:args.files},user.id)));
          result={...saved,version:stripSkillVersionContent(saved.version),effect:'future_tasks'} as unknown as Json;
        }else if(operation==='skill.delete'){
          result={...await this.withConfigurationRevision(command, () => deleteProjectSkill(this.store,target.project_id,String(args.id),args.expected_version,user.id)),effect:'future_tasks'} as unknown as Json;
        }else if(operation==='project_secrets.add'){
          if(!rawCommand)throw fail(409,'secret_command_not_resumable');
          await this.assertHumanProjectSecretsActor(actor);
          const added=await addProjectSecretVariables(this.store,target.project_id,rawCommand.arguments,user.id);
          result={
            ...added,
            saved:true,
            effective:true,
            configuration_url:added.console_path,
            notice:added.pending_variables.length
              ? `环境 ${added.environment.name} 已更新；以下变量待人工补填：${added.pending_variables.join('、')}，请前往 ${added.console_path} 填写。`
              : `环境 ${added.environment.name} 已保存并立即生效（管理页：${added.console_path}）。`,
          } as unknown as Json;
          await this.store.pg.afterCommit(() => secretAccess.reconcile());
        }else return fail(409,operation.replaceAll('.','_')+'_not_registered');
        await this.finish(id,'succeeded',result);
      }
    }catch(error){
      const row=await this.row(id);
      await this.finish(id,row?.state==='executing'?'unknown':'failed',{error:error instanceof HttpError||error instanceof TaskError?error.code:'management_tool_failed',http_status:error instanceof HttpError?error.status:503,...(error instanceof HttpError&&error.field?{field:error.field}:{}),...(error instanceof HttpError&&error.detail?{detail:error.detail}:{}),...(row?.state==='executing'?{reconcile_required:true}:{})},
        command.target.task_id?await this.taskRevision(command.target):undefined);
    }
    return this.receipt((await this.row(id))!);
  }
  private async executeComputerCommand(actor:ActorContext,command:ManagementCommand):Promise<Json>{
    const user=this.user(actor),{operation,target,arguments:args}=command,manager=this.computer!;
    if(operation==='computer.update_defaults'){
      const updated=await manager.call('PUT','/v1/defaults',args);
      this.store.audit(user.id,'settings.updated','computer.defaults');
      this.reconcileProjects?.();
      return {computer_defaults:updated,configuration_url:'#/settings/computers'};
    }
    if(operation==='computer.cancel_build'){
      const cancelled=await manager.call('POST','/v1/defaults/build/cancel',{});
      this.store.audit(user.id,'settings.updated','computer.defaults.build_cancel');
      return {...cancelled,configuration_url:'#/settings/computers'};
    }
    const repoId=target.project_id;
    if(operation==='environment.cancel_build'){
      const cancelled=await manager.call('POST',`/v1/projects/${repoId}/build/cancel`,{});
      this.store.audit(user.id,'environment.build_cancelled',repoId,repoId);
      return {...cancelled,configuration_url:`#/projects/${repoId}/machine`};
    }
    const live=await manager.call('GET','/v1/projects/'+repoId) ?? await manager.call('PUT','/v1/projects/'+repoId);
    const opId=randomId();
    if(operation==='environment.configure'){
      const result=await manager.call('POST',`/v1/projects/${repoId}/configure`,{operation_id:opId,generation:live.generation,request:args});
      if(result?.computer)await syncConsoleComputer(this.store,repoId,result.computer);
      this.store.audit(user.id,'environment.configure',opId,repoId);
      const safeResult=result?.computer?{...result,computer:sanitizeComputerForActor(user,result.computer)}:result;
      return {environment:safeResult,configuration_url:`#/projects/${repoId}/machine`};
    }
    if(operation==='environment.lifecycle'){
      const action=String(args.action);
      const result=await manager.call('POST',`/v1/projects/${repoId}/${action}`,{operation_id:opId,generation:live.generation},action==='stop'?90000:35*60000);
      if (action === 'start' || action === 'reset' || action === 'stop') await applyEnvironmentPolicy(this.store, repoId, opId, action !== 'stop');
      this.store.audit(user.id,'environment.'+action,opId,repoId);
      return {environment:result,configuration_url:`#/projects/${repoId}/machine`};
    }
    return fail(409,operation.replaceAll('.','_')+'_not_registered');
  }
  /** Records the command's outcome; `after` is the target's revision now, which the caller reads for a task target. */
  private async executing(id:string):Promise<void>{
    await this.store.pg.sql`UPDATE management_commands SET state='executing',updated_at=now() WHERE id=${id}`;
  }
  private async finish(id:string,state:string,result:Json,after?:string):Promise<void>{
    const row=(await this.row(id))!;
    const revision=after??await this.revisionOf(JSON.parse(String(row.target)));
    await this.store.pg.sql`UPDATE management_commands SET state=${state},result=${JSON.stringify(traceClean(result))},after_revision=${revision},updated_at=now() WHERE id=${id}`;
    this.store.audit(row.principal_id,'management.'+state,id,row.project_id);
  }
}
