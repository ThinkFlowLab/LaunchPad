import {serviceHarnessTurn,type ServiceTurnControl} from '../harness/service-session.js';
import {steersServiceTurns} from '../roles/harness.js';
import {CallIdentities,piNativeTools,ProgressBudget,unexpectedErrorSummary,type ServiceProgress} from '../harness/service-progress.js';
import { ResultSession, assistantResultOwner, resultScope } from '../agent/tool-results.js';
import { serviceToolResultInlineBytes } from '../agent/tool-context.js';
import type { Store, Row } from '../storage/database.js';
import { digest, fail, fields, HttpError, randomId, text, type Json } from '../core/security.js';
import { runAgent } from '../agent/runtime.js';
import { Redactor, TaskError } from '../agent/common.js';
import { isPaused, maintenanceResumeMessage, safeShutdown } from '../maintenance/safe-shutdown.js';
import { RepositoryExplorer } from '../agent/exploration.js';
import { ReadTokens } from '../agent/read-token.js';
import { conversationHistoryTools } from '../roles/conversation.js';
import { permitsTool, githubReadScopes, githubWriteTier, type RolePermissions } from '../roles/permissions.js';
import { githubWrite } from '../github/write.js';
import { botIdentities } from '../github/identity.js';
import { collectAssistantMedia } from '../github/pull-request-media.js';
import { projectMergePolicies } from '../github/merge-policy.js';
import { projectCeilings, type Ceiling } from '../projects/ceiling.js';
import { groupAssistant, groupBindingModel, modelGaps } from '../service-roles/roles.js';
import type { ManagementService } from '../management/service.js';
import { pausedGroupNotice } from '../management/presentation.js';
import { assistantComputerNames, ownerId } from '../service-roles/assistant-computers.js';
import { checkoutRepositoryName, checkoutRepositoryTool, executeCheckoutRepository } from '../service-roles/checkout.js';
import { commands } from '../management/catalog.js';
import { OwnTasks, ownTaskTools, type OwnTaskHost } from '../service-roles/own-tasks.js';
import { ownTaskStopped } from '../service-roles/view.js';
import { bindingScope, bindingWebSearch, groupBindingAllowsManagementOp, groupRepositoryTier, scopeProjects, type ChannelServiceBindings } from './service-bindings.js';
import { searchServiceUrl, WebSearchTurn, webSearchName } from '../service-roles/web-search.js';
import { webReadName, webReadService, WebReadTurn } from '../service-roles/web-read.js';
import { feishuPrincipal } from './binding.js';
import type { ChannelLedger } from './ledger.js';
import { queryTopicSummaries, recentTopicSummaryIndex } from './topic-summaries.js';
import type { ChannelEvent, ChannelMention } from './types.js';
import { ChannelMedia, MediaTurn, mediaViewTools, mediaWriteTools } from './media.js';
import { createStageMessageQueue, feishuSendMessageTool, scheduledSendMessageTool, sendMessageTool, stageMessageAtomic, stageMessageLimit } from '../service-roles/stage-messages.js';
import { staySilent, staySilentName, staySilentTool } from '../service-roles/stay-silent.js';
import { directMention, type TurnMessages } from './turn-messages.js';
import type { ChannelMembers } from './members.js';
import { conversationScheduleName, conversationScheduleTool, type ChannelSchedules } from './schedules.js';
import { eventFilterScriptAssistTool, groupConversationSubscriptionTool } from './event-catalog.js';
import type { ChannelEventSubscriptions } from './event-subscriptions.js';
import { makeReadSkillTool, parseStoredServiceSkillIds, readSkill, readSkillName, resolveServiceRoleSkills } from '../service-roles/skills.js';
import { materializeSkillSet, NATIVE_SKILL_HARNESSES, resolveSkillStoreRoot, serviceSkillScope } from '../roles/skill-store.js';
import { FeishuCardTurn, makeFeishuCardTool, type StagedFeishuCard } from './cards.js';
import { makeReplyTargetTool, messageRelationFields, ReplyTargetTurn, type ResolvedReplyTarget } from './reply-target.js';
import { configuredRedactor, publicContent, publicText } from '../core/redaction.js';
import { activeProjectToolsForProjects } from '../projects/tools.js';
import { executeSubmitFeedback, isFeedbackEnabled, makeCompactFeedbackGuidance, submitFeedbackTool } from '../feedback/tool.js';
import { RecentToolTracker } from '../feedback/snapshot.js';
import { sshAccess, toAssistantSshTarget, type AssistantSshProvider, type SshGrantPayload } from '../projects/ssh-access.js';
import { groupSystemPrompt } from './service-prompt.js';
import { computerTool, createProjectTaskTool, GROUP_PLATFORM_ENDPOINT_EXAMPLES, listChatMembers, manageProjectTaskTool, offered, serviceTools } from './service-tool-catalog.js';
import { LIST_OPEN_PULL_REQUESTS_TOOL_NAME } from '../github/open-prs.js';
import { scopedGithubWriteTool } from '../github/write-tools.js';
import {
  executePreparePersonalPrMerge,
  preparePersonalPrMergeTool,
} from '../personal-delegates/feishu-merge.js';
import {
  buildManagementPlatformEndpoints,
  PLATFORM_CALL_TOOL_NAME,
  isPlatformCallMetadataCall,
  PlatformCallDispatcher,
  shortToolSummary,
} from '../service-roles/platform-call.js';
import { channelAll, channelGet, channelRun, channelTransaction, lockChannelKey } from './repo.js';
import { registeredProject } from '../projects/registry.js';

export { serviceTools } from './service-tool-catalog.js';

/** Strict allowlist of tools permitted in read-only event subscription callback turns (anti-prompt-injection boundary).
 * `platform_call` enforces the matching read-only endpoint allowlist live across `list`, `describe`, and `call`
 * (only permitted `query/*`, `feishu/card`, `feishu/script_assist` when active, and `own_tasks/*`). */
export const READ_ONLY_GROUP_SUBSCRIPTION_TOOLS: ReadonlySet<string> = new Set([
  'read_tool_result',
  'list_projects',
  'list_chat_members',
  'search_conversation_history',
  'read_conversation_summary',
  'read_conversation_message',
  'github_read',
  'github_search',
  'read_job_log',
  LIST_OPEN_PULL_REQUESTS_TOOL_NAME,
  'list_project_tasks',
  'read_project_task',
  readSkillName,
  PLATFORM_CALL_TOOL_NAME,
]);

/** Tools whose explicit pagination or curated built-in skill payloads bypass the tighter 8 KiB group inline cap. */
export const GROUP_TOOL_RESULT_PASSTHROUGH_TOOLS: ReadonlySet<string> = new Set([
  'read_tool_result',
  readSkillName,
  'read_conversation_message',
  'read_message_text',
  'read_message_resource',
  webReadName,
]);

// Cold-start & incremental prompt window bounds (#1508). Synchronous pre-reply folding is retired in favor of
// Pi native compaction + asynchronous background topic summaries.
const COLD_START_RECENT_LIMIT = 120;
const INCREMENTAL_NEW_LIMIT = 120;
const PROMPT_MESSAGES_MAX_BYTES = 384 * 1024;
const MAX_DELIVERED_IDS = 128;

interface GroupSessionCursor {
  last_message_created_at: number;
  last_message_id: string;
  last_source_revision: number;
  delivered_message_ids?: string[];
}

function parseGroupCursor(value: unknown): GroupSessionCursor | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!Number.isSafeInteger(raw.last_message_created_at) || Number(raw.last_message_created_at) < 0) return null;
  if (typeof raw.last_message_id !== 'string') return null;
  if (!Number.isSafeInteger(raw.last_source_revision) || Number(raw.last_source_revision) < 0) return null;
  const delivered = Array.isArray(raw.delivered_message_ids)
    ? raw.delivered_message_ids.filter((id): id is string => typeof id === 'string' && id.length > 0).slice(-MAX_DELIVERED_IDS)
    : [];
  return {
    last_message_created_at: Number(raw.last_message_created_at),
    last_message_id: raw.last_message_id,
    last_source_revision: Number(raw.last_source_revision),
    delivered_message_ids: delivered,
  };
}

function boundMessagesTail(items: Json[], maxBytes: number): { kept: Json[]; trimmed: number } {
  if (!items.length) return { kept: [], trimmed: 0 };
  const keptReversed: Json[] = [];
  let bytes = 2;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    const size = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (keptReversed.length > 0 && bytes + size > maxBytes) break;
    keptReversed.push(item);
    bytes += size;
  }
  keptReversed.reverse();
  return { kept: keptReversed, trimmed: items.length - keptReversed.length };
}

const afterCursor = (a: { created_at: number; message_id: string }, b: { created_at: number; message_id: string }) =>
  a.created_at > b.created_at || (a.created_at === b.created_at && a.message_id > b.message_id);

const excerpt = (m: Json, limit: number): Json => { const { resources, ...rest } = m; return { ...rest, content: String(m.content ?? '').slice(0, limit),
  truncated: String(m.content ?? '').length > limit, resource_references_available: !!resources }; };
const compactTask = (t: Json): Json => {
  const task = (t.task ?? {}) as Json;
  return { task_id: task.id, summary: task.summary, kind: task.kind, status: task.status, phase: task.phase, priority: task.priority ?? null, error_code: task.error_code ?? null,
    created_at: task.created_at, updated_at: task.updated_at, revision: t.revision, allowed_next_steps: t.allowed_next_steps };
};

/** A group turn answers a message (event), runs one of the group's timers (schedule, #330), or reports a delegated project
 * task result (taskResult, #1544). `stage` queues a staged message (#435, #379) to the group for interactive and group-timer
 * turns and returns the outbox id; read-only event-subscription and task-result turns omit it (#1544). */
export interface ServiceTurn { chat: Row; binding: Row; source_message: string; event?: ChannelEvent; request: string; allowSilence: boolean;
  schedule?: { name: string; guard: () => Promise<void> };
  eventSubscription?: { subscription_id: string; delivery_id: string; name: string; readOnly: true; guard: () => Promise<void>; scriptAssist?: (args: Json) => Promise<Json> };
  taskResult?: { event_id: number; task_id: string; repository: string; guard: () => Promise<void>; requester?: { id: string; tenant: string } };
  stage?: (message: { turn_id: string; fence: string; text: string; sequence: number; reply_target?: ResolvedReplyTarget }) => Promise<string> }
/** One group chat turn of a bound service role: its own model, budget and usage ledger, tools limited to the binding's scope. */
export class ChannelServiceSessions {
  incomingMessages?: (turn: ServiceTurn, id: string) => Promise<TurnMessages>;
  members?: ChannelMembers;
  private readonly active = new Map<string, AbortController>();
  /** The chat timers' service (#851), set by the channel service that owns both. */
  schedules?: Pick<ChannelSchedules, 'conversation'>;
  /** The chat event subscriptions service (#159), set by the channel service that owns both. */
  eventSubscriptions?: Pick<ChannelEventSubscriptions, 'conversation'>;
  /** Sends a platform-managed interactive card directly to this Feishu chat (e.g. personal PR merge confirmation). */
  deliverDirectCard?: (chat: Row, card: Json, idempotencyKey: string) => Promise<void>;
  private stopped = false;
  readonly own: OwnTasks;
  constructor(readonly store: Store, readonly bindings: ChannelServiceBindings, readonly ledger: ChannelLedger, readonly management: ManagementService, readonly githubUrl?: string, readonly media?: ChannelMedia, readonly origin = '') {
    this.own = new OwnTasks(store);
    // Safe shutdown (#1463): the group turns still running are what a pause waits for.
    safeShutdown.provide('group', () => [...this.active.keys()].map(id => ({ kind: 'group_turn', id })));
  }
  stop(): void { this.stopped = true; for (const controller of this.active.values()) controller.abort(new HttpError(409, 'conversation_stopped')); sshAccess.reconcile(); }
  /** Stops a running turn from the console (#435). It sends nothing more; its progress messages already sent stay. */
  /** A restarted process cannot resume a running turn: it ends interrupted (Store start, before turns run). */
  static async interruptRunning(store: Store): Promise<void> {
    await channelRun(store, "UPDATE channel_service_turns SET state='interrupted',error='conversation_interrupted',updated_at=? WHERE state='running'", Date.now());
  }
  async cancel(id: string): Promise<boolean> {
    const stopped = (await channelRun(this.store, "UPDATE channel_service_turns SET state='stopped',error='conversation_stopped',updated_at=? WHERE id=? AND state='running'", Date.now(), id)).changes > 0;
    if (stopped) { this.active.get(id)?.abort(new HttpError(409, 'conversation_stopped')); sshAccess.reconcile(); }
    return stopped;
  }
  /** A turn's progress messages, oldest first. */
  async messages(turn: string): Promise<Json[]> {
    return (await channelAll(this.store, 'SELECT * FROM channel_service_turn_messages WHERE turn_id=? ORDER BY sequence', turn)).map(row => {
      const opened = this.store.secrets.open(row.payload, 'service-turn-message:' + turn + ':' + row.sequence);
      return { sequence: row.sequence, text: String(opened.text), ...(opened.reply_target ? { reply_target: opened.reply_target } : {}), outbox_id: row.outbox_id, created_at: row.created_at };
    });
  }
  private async summary(chat: Row, fence: string, input: Json = {}): Promise<Json> {
    return queryTopicSummaries(
      this.store,
      String(chat.id),
      {
        from: input.from as number | string | undefined,
        to: input.to as number | string | undefined,
        participant: input.participant as string | undefined,
        keyword: input.keyword as string | undefined,
        cursor: input.cursor as string | undefined,
        limit: input.limit as number | undefined,
      },
      { fence, namer: await this.members?.namer(chat) },
    );
  }
  async run(turn: ServiceTurn): Promise<{ id: string; message: string; fence: string; card?: StagedFeishuCard; reply_target?: ResolvedReplyTarget; attachments?: string[]; silent?: boolean; replayed?: boolean }> {
    const { chat, binding } = turn, scope = [bindingScope(binding.id)];
    // The binding row as last read; the synchronous SSH checks below use it, and every verify() reads it again.
    let latest = await this.bindings.assertUsable(binding);
    await this.bindings.verifyRole(binding);
    await this.bindings.syncGrants(binding);
    const fence = await this.bindings.fence(chat.id);
    const prior = await channelGet(this.store, 'SELECT * FROM channel_service_turns WHERE chat_id=? AND source_message=?', chat.id, turn.source_message);
    // Safe shutdown (#1463): a turn paused for an update continues under its own id while its binding and fence still hold;
    // its session reopens with a short continue message and its progress messages go on numbering.
    const resumed = prior?.state === 'paused' && prior.binding_id === binding.id && prior.fence === fence ? String(prior.id) : null;
    if (prior && !resumed) {
      if (prior.binding_id !== binding.id || prior.fence !== fence || prior.state !== 'completed' || !prior.reply) return fail(409, 'conversation_turn_not_replayable');
      const saved=this.store.secrets.open(prior.reply,'service-turn-reply:'+prior.id);
      return { id: prior.id, message: String(saved.message), ...(saved.card ? { card: saved.card as StagedFeishuCard } : {}), ...(saved.reply_target ? { reply_target: saved.reply_target as ResolvedReplyTarget } : {}), attachments: saved.attachments as string[]|undefined, silent: !!saved.silent, fence, replayed: true };
    }
    // The binding's model must serve every project the group reads (#849, #1249). A group scoped to one repository also bills it.
    const projects = scopeProjects(this.store, binding.principal_id), billed = binding.scope === 'repositories' && projects.length === 1 ? projects[0]! : null;
    const roleId = String(binding.service_role_id), model = groupBindingModel(this.store, binding, projects);
    const id = resumed ?? randomId(), controller = new AbortController(), redactor = new Redactor();
    // The claim: one turn per chat and source message. Of two processes claiming the same message (or resuming the same
    // paused turn) one wins; the other reads the winner's turn again, which replays it once completed or refuses.
    const claimed = resumed
      ? await channelRun(this.store, "UPDATE channel_service_turns SET state='running',error=NULL,error_detail=NULL,updated_at=? WHERE id=? AND state='paused'", Date.now(), id)
      : await channelRun(this.store, `INSERT INTO channel_service_turns(id,chat_id,binding_id,binding_revision,service_role_id,source_message,fence,state,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'running',?,?) ON CONFLICT(chat_id,source_message) DO NOTHING`, id, chat.id, binding.id, binding.revision, roleId, turn.source_message, fence, Date.now(), Date.now());
    if (!claimed.changes) {
      const winner = await channelGet(this.store, 'SELECT state FROM channel_service_turns WHERE chat_id=? AND source_message=?', chat.id, turn.source_message);
      if (winner?.state === 'completed') return this.run(turn);
      return fail(409, 'conversation_turn_not_replayable');
    }
    this.active.set(id, controller);
    const incoming = await this.incomingMessages?.(turn, id);
    // Persist step metadata, never tool arguments, results or private model reasoning. A tool call and its own result share
    // a call id and each keeps the clock reading taken when it was written (#1313), so the console pairs them by identity
    // and never infers a duration from neighbouring events.
    // Written one after another in the order they happened; the turn waits for them before it ends.
    let events: Promise<unknown> = Promise.resolve();
    let isAllowedPlatformStep = (_name: string) => false;
    const event = (type: string, name = '', call = '') => {
      const at = Date.now();
      events = events.then(() => channelRun(this.store, 'INSERT INTO channel_service_events(turn_id,type,name,call_id,started_at,ended_at,created_at) VALUES(?,?,?,?,?,?,?)', id, type,
        !name || name === staySilentName || serviceTools.some(tool => tool.function.name === name) || piNativeTools.includes(name) || isAllowedPlatformStep(name) ? name : 'unknown_tool',
        call || null, type === 'tool_call' ? at : null, type === 'tool_result' || type === 'tool_error' ? at : null, at))
        .catch(error => console.error('[channels] turn step not recorded:', error));
    };
    const countToolCall = () => {
      events = events.then(() => channelRun(this.store, 'UPDATE channel_service_turns SET tool_calls=tool_calls+1 WHERE id=?', id))
        .catch(error => console.error('[channels] turn step not recorded:', error));
    };
    event('running');
    // The binding's level (#849), not the role's: changing it is a new binding revision, so check() ends this turn first.
    const permissions = (): RolePermissions => this.bindings.permissions(binding);
    // The group's tier in a project under that project's ceiling now (projectCeilings, one read per listing).
    const repositoryTier = (ceiling: Ceiling) => groupRepositoryTier(permissions(), ceiling);
    // check() runs synchronously inside media downloads, SSH tunnels and the steering driver's callbacks, so it cannot
    // read the database: verify() reads the turn's state, binding, fence, source message, timer and task again before
    // each model request and tool call, and the refusal it meets stays, so check() keeps refusing until the turn ends.
    let refused: unknown;
    const check = () => {
      if (this.stopped || controller.signal.aborted) fail(409, 'conversation_stopped');
      if (refused) throw refused;
      incoming?.check();
    };
    const verify = async () => {
      check();
      try {
        if ((await channelGet(this.store, 'SELECT state FROM channel_service_turns WHERE id=?', id))?.state !== 'running') fail(409, 'conversation_turn_inactive');
        latest = await this.bindings.assertUsable(binding);
        if (await this.bindings.fence(chat.id) !== fence) fail(409, 'conversation_source_changed');
        if (turn.event) await this.bindings.employees.currentMessage(chat, turn.event);
        await turn.schedule?.guard();
        await turn.eventSubscription?.guard();
        await turn.taskResult?.guard();
      } catch (error) { refused ??= error; throw error; }
      check();
    };
    // Before each model request: the model still serves every project in scope, or the turn stops instead of switching.
    const guard = async () => { await this.bindings.verifyRole(binding); await verify(); if (modelGaps(this.store, model.id, projects).length) fail(409, 'channel_service_model_unavailable'); };
    const explorers = new Map<string, { tokens: ReadTokens; explorer: RepositoryExplorer }>();
    const github = async (name: string, args: Json) => {
      const { repository: selected, ...rest } = args, project = this.bindings.project(binding, selected);
      if (!project) return { error: 'repository_out_of_scope', detail: '该仓库不在本群可用的项目范围内，请先查看 list_projects。' };
      await this.bindings.actor(binding, project.id, ['tasks.read']);
      let entry = explorers.get(project.id);
      if (!entry) {
        const tokens = new ReadTokens(this.store, registeredProject(this.store, project.id)!, redactor, guard, this.githubUrl,githubReadScopes(permissions()),()=>githubReadScopes(permissions()));
        entry = { tokens, explorer: new RepositoryExplorer(tokens, redactor, guard) }; explorers.set(project.id, entry);
      }
      // Each call connects again if needed: one refused connection (a rate limit, #1393) never ends reads for the turn.
      const out = await entry.explorer.executeConnected(name, rest);
      return 'refused' in out ? out.refused : { repository: project.full_name, result: out.result };
    };
    // github_write (#381): only where the binding's level has write, only in repositories of the group's scope, and only while
    // the person who configured the binding may still write tasks there. Keys are unique within this turn.
    const write = async (args: Json) => {
      // The grantor's authority, not the service role's task capabilities: reach checks it per project, live.
      const { repository: selected, ...rest } = args, reachable = () => this.bindings.project(binding, selected, ['tasks.read', 'tasks.write']), project = reachable();
      if (!project) return { error: 'repository_out_of_scope', detail: '该仓库不在本群可用的项目范围内，或配置人在该仓库没有写任务的权限。' };
      const repository = registeredProject(this.store, project.id)!;
      return { repository: project.full_name, result: await githubWrite({ store: this.store, repository, redactor, guard, apiUrl: this.githubUrl, scope: `channel:${chat.id}:${turn.source_message}`,
        actor: { kind: 'service', service_role_id: roleId, conversation_id: chat.id, source_message: turn.source_message, grantor_id: binding.principal_id },
        // The group's tier (#1540), while its grantor may still write tasks in this project.
        tier: () => reachable()?.id === project.id ? githubWriteTier(permissions(), 'assistant') : 'read',
        // Who sent the message this turn answers: their own linked account, never the binding's grantor (#1170).
        speaker: () => turn.event ? feishuPrincipal(this.store, turn.event) : null,
        mediaMode: 'assistant',
        mediaBaseDir: computers?.defaultCwd,
        collectMedia: sources => collectAssistantMedia({
          store: this.store,
          repositoryId: String(repository.id),
          redactor,
          guard,
          media,
          computer: computers,
          canReadComputer: () => computing && permitsTool(permissions(), 'read_file'),
        }, sources) }, rest) };
    };
    const tasks = async (name: string, args: Json, key: string) => {
      const write = name === 'manage_project_task' || name === 'create_project_task', needs = write ? ['tasks.read', 'tasks.write'] : ['tasks.read'];
      const project = this.bindings.project(binding, args.repository, needs);
      if (!project) return { error: 'repository_out_of_scope', detail: '该仓库不在本群可用的项目范围内，或配置人在该仓库的权限已变化。' };
      const actor = await this.bindings.actor(binding, project.id, needs);
      if (name === 'list_project_tasks') {
        fields(args, ['repository', 'offset', 'limit']);
        const result = await this.management.query(actor, { operation: 'list_tasks', target: { project_id: project.id }, arguments: { offset: args.offset ?? 0, limit: Math.min(Number(args.limit ?? 10), 20) } });
        return { repository: project.full_name, tasks: (result.tasks as Json[]).map(compactTask), next_offset: result.next_offset };
      }
      if (name === 'read_project_task') {
        fields(args, ['repository', 'task_id', 'section', 'offset', 'limit']);
        return { repository: project.full_name, ...(await this.management.query(actor, { operation: 'get_task', target: { project_id: project.id, task_id: text(args.task_id) },
          arguments: { section: args.section ?? 'detail', ...(args.offset !== undefined ? { offset: args.offset } : {}), ...(args.limit !== undefined ? { limit: args.limit } : {}) } })) };
      }
      const source = { idempotency_key: digest(chat.id + ':' + turn.source_message + ':' + key), source_conversation: chat.id, source_message: 'feishu:' + turn.source_message };
      if (name === 'create_project_task') {
        fields(args, ['repository', 'request', 'contract', 'target', 'intent', 'writes']);
        await this.bindings.checkOperation(binding, 'task.create', true);
        // A new task goes to the project team; its result returns to this group once it finishes (linked when created).
        return { repository: project.full_name, ...(await this.management.submit(actor, { operation: 'task.create', target: { project_id: project.id },
          arguments: { request: text(args.request, 16000), contract: args.contract,
            ...(args.target !== undefined ? { target: args.target } : {}),
            ...(args.intent !== undefined ? { intent: args.intent } : {}),
            ...(args.writes !== undefined ? { writes: args.writes } : {}) },
          expected_revision: await this.management.revision({ project_id: project.id }), ...source })) };
      }
      fields(args, ['repository', 'task_id', 'operation', 'instruction', 'contract', 'expected_revision']);
      const operation = String(args.operation);
      if (!['pause', 'cancel', 'retry', 'instructions', 'contract'].includes(operation)) return { error: 'invalid_arguments' };
      await this.bindings.checkOperation(binding, 'task.' + operation, true, args.task_id);
      // The same command contract as the console: revision check, idempotency and an auditable receipt.
      return this.management.submit(actor, { operation: 'task.' + operation, target: { project_id: project.id, task_id: text(args.task_id) },
        arguments: operation === 'instructions' ? { instruction: text(args.instruction, 8000) } : operation === 'contract' ? { contract: args.contract } : {},
        expected_revision: text(args.expected_revision, 200), ...source });
    };
    const scheduled = !!turn.schedule;
    const eventSub = !!turn.eventSubscription;
    const readOnlyTurn = !!turn.eventSubscription?.readOnly;
    const systemCallback = scheduled || !!turn.taskResult || eventSub;
    const replyTargetTurn = !scheduled && !eventSub && (turn.event || turn.taskResult) ? new ReplyTargetTurn(this.store, chat.id, () => ({ projects: scope, fence }), 'platform_call (feishu/reply_target)') : undefined;
    const stageQueue = createStageMessageQueue();
    // A progress message (#435): serialized per turn and committed atomically inside a locked transaction so concurrent
    // send_message calls assign strictly sequential numbers and never collide on (turn_id, sequence).
    const progress = (input: unknown) => stageQueue(() => stageMessageAtomic(
      input,
      async (text, replyTarget) => channelTransaction(this.store, async () => {
        await lockChannelKey(this.store, 'service-turn-stage:' + id);
        await verify();
        const stats = await channelGet(
          this.store,
          'SELECT count(*)::int AS n, COALESCE(MAX(sequence), 0)::int AS max_seq FROM channel_service_turn_messages WHERE turn_id=?',
          id,
        );
        const sentCount = Number(stats?.n ?? 0);
        const limit = stageMessageLimit + (incoming?.injected() ?? 0);
        if (sentCount >= limit) return { limitReached: true, sent: sentCount };
        const sequence = Number(stats?.max_seq ?? 0) + 1;
        const remaining = Math.max(0, limit - (sentCount + 1));
        const outbox = await turn.stage?.({ turn_id: id, fence, text, sequence, ...(replyTarget ? { reply_target: replyTarget } : {}) }) ?? null;
        await channelRun(
          this.store,
          'INSERT INTO channel_service_turn_messages VALUES(?,?,?,?,?)',
          id,
          sequence,
          this.store.secrets.seal({ text, ...(replyTarget ? { reply_target: replyTarget } : {}) }, 'service-turn-message:' + id + ':' + sequence),
          outbox,
          Date.now(),
        );
        return { sequence, remaining };
      }),
      value => redactor.text(value),
      replyTargetTurn ? (args => replyTargetTurn.resolve(args)) : undefined,
      'platform_call (feishu/send_message)',
    ));
    // Without assistant computers in this deployment the computer tools are not offered at all.
    const computing = !!this.management.assistants?.available();
    const groupSshLive = (): boolean => {
      try {
        check();
        const current = latest;
        return Boolean(current && current.id === binding.id && current.revision === binding.revision && current.enabled && current.ssh_enabled);
      } catch {
        return false;
      }
    };
    const groupSshTargets = () => {
      if (readOnlyTurn || !computing || !permitsTool(permissions(), 'run_command') || !groupSshLive()) return [];
      return latest ? this.bindings.sshTargets(latest) : [];
    };
    const groupSshProvider: AssistantSshProvider = {
      computerKey: 'assistant:' + ownerId({ kind: 'group', subject: chat.id, tenant: String(chat.installation_tenant ?? '') }),
      subject: 'channel:' + id,
      repository: billed,
      resolve: groupSshTargets,
      live: groupSshLive,
    };
    let commandSshGrant: { payload: SshGrantPayload; close: () => void } | null = null;
    const closeCommandSsh = () => { commandSshGrant?.close(); commandSshGrant = null; };
    const commandSshPayload = (): SshGrantPayload | null => {
      if (readOnlyTurn || !computing || !permitsTool(permissions(), 'run_command')) return null;
      if (!commandSshGrant) commandSshGrant = sshAccess.issueAssistant({ store: this.store, ...groupSshProvider });
      return commandSshGrant?.payload ?? null;
    };
    // The group's own computer (#457, #1206): one per group, bound to its fence; its HOME belongs to the binding and service role and
    // to the repositories in scope. Any active bound group with a reachable repository in scope may use it.
    const computers = this.management.assistants?.turn({ owner: { kind: 'group', subject: chat.id, tenant: String(chat.installation_tenant ?? '') }, turn: id,
      // verify() refuses once the fence moves, so the computer stays bound to the turn's own.
      fence: () => fence, check: verify,
      facts: () => ({ binding: binding.id, role: binding.service_role_id, repositories: this.bindings.reach(binding).projects.map(p => p.id) }),
      projectTools: () => readOnlyTurn ? Promise.resolve([]) : activeProjectToolsForProjects(this.store, this.bindings.reach(binding).projects),
      ssh: commandSshPayload,
      commands: () => !readOnlyTurn && permitsTool(permissions(), 'run_command'),
      eligible: () => { if (!this.bindings.reach(binding, ['tasks.read']).projects.length) fail(403, 'capability_forbidden'); },
      ...(systemCallback ? {} : { notify: text => progress({ text }) }) });
    const skillStoreRoot = resolveSkillStoreRoot(this.store);
    // Group bindings always follow the group-assistant skill contract when skill_ids and skill_bundle_ids are NULL,
    // including untouched pre-#1249 bindings that keep a legacy service_role_id (e.g. repository-assistant).
    const resolvedSkills = resolveServiceRoleSkills(
      this.store,
      parseStoredServiceSkillIds(binding.skill_ids, binding.skill_bundle_ids),
      groupAssistant,
      'feishu',
    );
    const hasSkills = resolvedSkills.skills.length > 0;
    const activeReadSkillTool = hasSkills ? makeReadSkillTool(resolvedSkills) : null;
    const serviceSkillSet = skillStoreRoot && resolvedSkills.files.length > 0
      ? materializeSkillSet({ root: skillStoreRoot, scope: serviceSkillScope(), files: resolvedSkills.files })
      : null;
    const serviceSkillRevs = resolvedSkills.revisions;
    const nativeServiceSkills = () => Boolean(
      !readOnlyTurn
      && serviceSkillSet
      && computing
      && NATIVE_SKILL_HARNESSES.has(String(binding.harness ?? 'pi'))
      && permitsTool(permissions(), 'read_file'),
    );
    const media=this.media&&turn.event?new MediaTurn(this.media,chat.id,turn.event.message_id,check,computers,project=>{
      if(!this.bindings.reachable(binding,project,['tasks.read']))fail(403,'repository_out_of_scope');
    },scope,fence,()=>model.capabilities?.image_input!==false,'platform_call (media/import_resource)'):undefined;
    // Sender names for the model, display data only; a namer reads the cached member list once.
    const naming = async () => { const name = await this.members?.namer(chat); return (m: Json): Json => {
      const known = m.sender_type === 'user' ? name?.({ id: String(m.sender_id), tenant: String(m.sender_tenant) }) : undefined;
      return known ? { ...m, sender_name: known } : m; }; };
    const feedbackEnabled = isFeedbackEnabled(this.store);
    // Web search (#1533): the deployment's search service and this group's switch. Changing the switch is a new binding
    // revision, so it holds for the whole turn; the per-minute window is the group's own. Web pages may quote tokens, so
    // results lose credential shapes as well as the platform's own secrets before the model reads them.
    const searchUrl = searchServiceUrl();
    const webSearch = !readOnlyTurn && searchUrl && bindingWebSearch(binding) ? new WebSearchTurn({ url: searchUrl, owner: 'binding:' + binding.id, signal: controller.signal,
      redact: value => publicContent(redactor.clean(value), configuredRedactor(this.store)) }) : null;
    // Web page reading follows the same switch and window owner; the deployment must also have a reader.
    const readService = webReadService();
    const webRead = !readOnlyTurn && readService && bindingWebSearch(binding) ? new WebReadTurn({ service: readService, owner: 'binding:' + binding.id, signal: controller.signal,
      redact: value => publicContent(redactor.clean(value), configuredRedactor(this.store)) }) : null;
    const availableTools = () => serviceTools
      .filter(t => offered(permissions(), t.function.name)
        && (!readOnlyTurn || READ_ONLY_GROUP_SUBSCRIPTION_TOOLS.has(t.function.name))
        && (t.function.name !== readSkillName || (!nativeServiceSkills() && !!activeReadSkillTool))
        && (t.function.name !== webSearchName || !!webSearch)
        && (t.function.name !== webReadName || !!webRead)
        && (!mediaViewTools.includes(t as any) || !!media)
        && (!computerTool(t.function.name) || (!readOnlyTurn && computing)))
      .map(t => t.function.name === readSkillName && activeReadSkillTool ? activeReadSkillTool : t);
    const members = this.members;
    const cardTurn = new FeishuCardTurn(this.origin, value => publicText(redactor.text(value), configuredRedactor(this.store)), replyTargetTurn,
      members && (() => members.mentionable(chat, turn.event ? { id: turn.event.actor_id, tenant: turn.event.actor_tenant } : turn.taskResult?.requester)), 'platform_call');
    const groupCardTool = makeFeishuCardTool(!!replyTargetTurn, 'platform_call');
    const groupReplyTargetTool = makeReplyTargetTool('platform_call');
    const groupSendTool = scheduled ? scheduledSendMessageTool : replyTargetTurn ? feishuSendMessageTool : sendMessageTool;
    const groupSendDescription = groupSendTool.function.description.replaceAll('set_feishu_card', 'platform_call (feishu/card)');
    let ownHost: OwnTaskHost | undefined;
    const startedAt = new Date().toISOString();
    const skillsRead = new Set<string>();
    const recentTools = new RecentToolTracker(20);
    let untrustedCheckout = false;
    let effectiveSystem = '';
    const ownTaskEndpointMap: Array<{ endpoint: string; legacyName: string }> = [
      { endpoint: 'own_tasks/start', legacyName: 'start_own_task' },
      { endpoint: 'own_tasks/continue', legacyName: 'continue_own_task' },
      { endpoint: 'own_tasks/list', legacyName: 'list_own_tasks' },
      { endpoint: 'own_tasks/read', legacyName: 'read_own_task' },
      { endpoint: 'own_tasks/manage', legacyName: 'manage_own_task' },
    ];
    const mediaEndpointMap: Array<{ endpoint: string; legacyName: string; needsComputer: boolean }> = [
      { endpoint: 'media/import_resource', legacyName: 'import_message_resource', needsComputer: true },
      { endpoint: 'media/attach_resource', legacyName: 'attach_message_resource', needsComputer: false },
      { endpoint: 'media/attach_workspace_file', legacyName: 'attach_workspace_file', needsComputer: true },
      { endpoint: 'media/create_reply_file', legacyName: 'create_reply_file', needsComputer: false },
    ];
    const platformCall = new PlatformCallDispatcher([
      ...buildManagementPlatformEndpoints({
        requireProjectTarget: true,
        allowQuery: op => offered(permissions(), 'management_query') && groupBindingAllowsManagementOp(permissions(), op, false),
        allowCommand: op => !readOnlyTurn && offered(permissions(), 'management_command') && groupBindingAllowsManagementOp(permissions(), op, true),
        executeQuery: async (op, target, innerArgs) => {
          const capability = ['search_knowledge', 'read_knowledge', 'knowledge_versions'].includes(op) ? 'knowledge.read' : 'tasks.read';
          await this.bindings.checkOperation(binding, op, false, target.task_id);
          const project = this.bindings.project(binding, target.project_id, ['tasks.read', capability]);
          if (!project) return { error: 'repository_out_of_scope' };
          const actor = await this.bindings.actor(binding, project.id, ['tasks.read', capability]);
          return await this.management.query(actor, { operation: op, target: { ...target, project_id: project.id }, arguments: innerArgs });
        },
        executeCommand: async (op, target, innerArgs, expectedRevision, ctx) => {
          const capability = commands[op]!.capability;
          await this.bindings.checkOperation(binding, op, true, target.task_id);
          const project = this.bindings.project(binding, target.project_id, ['tasks.read', capability]);
          if (!project) return { error: 'repository_out_of_scope' };
          const actor = await this.bindings.actor(binding, project.id, ['tasks.read', capability]);
          return await this.management.submit(actor, {
            operation: op,
            target: { ...target, project_id: project.id },
            arguments: innerArgs,
            expected_revision: expectedRevision,
            idempotency_key: digest(chat.id + ':' + turn.source_message + ':' + ctx.key),
            source_conversation: chat.id,
            source_message: 'feishu:' + turn.source_message,
          } as any);
        },
      }),
      {
        endpoint: 'github/write',
        domain: 'github',
        summary: shortToolSummary(scopedGithubWriteTool.function.description),
        description: scopedGithubWriteTool.function.description,
        schema: () => scopedGithubWriteTool.function.parameters as Json,
        example: () => GROUP_PLATFORM_ENDPOINT_EXAMPLES['github/write']!,
        available: () => !readOnlyTurn && offered(permissions(), 'github_write'),
        validateSchema: false,
        execute: input => write(input),
      },
      {
        endpoint: 'tasks/create',
        domain: 'tasks',
        summary: shortToolSummary(createProjectTaskTool.function.description),
        description: createProjectTaskTool.function.description,
        schema: () => createProjectTaskTool.function.parameters as Json,
        example: () => GROUP_PLATFORM_ENDPOINT_EXAMPLES['tasks/create']!,
        available: () => !readOnlyTurn && offered(permissions(), 'create_project_task'),
        validateSchema: false,
        execute: (input, ctx) => tasks('create_project_task', input, ctx.key),
      },
      {
        endpoint: 'tasks/manage',
        domain: 'tasks',
        summary: shortToolSummary(manageProjectTaskTool.function.description),
        description: manageProjectTaskTool.function.description,
        schema: () => manageProjectTaskTool.function.parameters as Json,
        example: () => GROUP_PLATFORM_ENDPOINT_EXAMPLES['tasks/manage']!,
        available: () => !readOnlyTurn && offered(permissions(), 'manage_project_task'),
        validateSchema: false,
        execute: (input, ctx) => tasks('manage_project_task', input, ctx.key),
      },
      {
        endpoint: 'feishu/card',
        domain: 'feishu',
        summary: shortToolSummary(groupCardTool.function.description),
        description: groupCardTool.function.description,
        schema: () => groupCardTool.function.parameters as Json,
        example: () => GROUP_PLATFORM_ENDPOINT_EXAMPLES['feishu/card']!,
        available: ctx => !ctx.ownTaskId,
        validateSchema: false,
        execute: input => cardTurn.execute(input),
      },
      {
        endpoint: 'feishu/reply_target',
        domain: 'feishu',
        summary: shortToolSummary(groupReplyTargetTool.function.description),
        description: groupReplyTargetTool.function.description,
        schema: () => groupReplyTargetTool.function.parameters as Json,
        example: () => GROUP_PLATFORM_ENDPOINT_EXAMPLES['feishu/reply_target']!,
        available: ctx => !readOnlyTurn && !!replyTargetTurn && !ctx.ownTaskId,
        validateSchema: false,
        execute: input => replyTargetTurn ? replyTargetTurn.execute(input) : { error: 'tool_not_allowed' },
      },
      {
        endpoint: 'feishu/send_message',
        domain: 'feishu',
        summary: shortToolSummary(groupSendDescription),
        description: groupSendDescription,
        schema: () => groupSendTool.function.parameters as Json,
        example: () => GROUP_PLATFORM_ENDPOINT_EXAMPLES['feishu/send_message']!,
        available: ctx => !readOnlyTurn && !!turn.stage && !ctx.ownTaskId,
        validateSchema: false,
        execute: input => progress(input),
      },
      {
        endpoint: 'feishu/schedules',
        domain: 'feishu',
        summary: shortToolSummary(conversationScheduleTool.function.description),
        description: conversationScheduleTool.function.description,
        schema: () => conversationScheduleTool.function.parameters as Json,
        example: () => GROUP_PLATFORM_ENDPOINT_EXAMPLES['feishu/schedules']!,
        available: () => !readOnlyTurn && offered(permissions(), conversationScheduleName),
        validateSchema: false,
        execute: input => this.schedules ? this.schedules.conversation(chat.id, { binding: binding.id }, input) : { error: 'tool_not_allowed' },
      },
      {
        endpoint: 'feishu/subscriptions',
        domain: 'feishu',
        summary: shortToolSummary(groupConversationSubscriptionTool.function.description),
        description: groupConversationSubscriptionTool.function.description,
        schema: () => groupConversationSubscriptionTool.function.parameters as Json,
        example: () => GROUP_PLATFORM_ENDPOINT_EXAMPLES['feishu/subscriptions']!,
        available: () => !readOnlyTurn && !!this.eventSubscriptions,
        validateSchema: false,
        execute: input => this.eventSubscriptions ? this.eventSubscriptions.conversation(chat.id, { binding: binding.id }, input) : { error: 'tool_not_allowed' },
      },
      {
        endpoint: 'feishu/script_assist',
        domain: 'feishu',
        summary: shortToolSummary(eventFilterScriptAssistTool.function.description),
        description: eventFilterScriptAssistTool.function.description,
        schema: () => eventFilterScriptAssistTool.function.parameters as Json,
        example: () => GROUP_PLATFORM_ENDPOINT_EXAMPLES['feishu/script_assist']!,
        available: ctx => readOnlyTurn && !!turn.eventSubscription?.scriptAssist && !ctx.ownTaskId,
        validateSchema: false,
        execute: input => turn.eventSubscription?.scriptAssist ? turn.eventSubscription.scriptAssist(input) : { error: 'tool_not_allowed' },
      },
      {
        endpoint: 'feishu/personal_pr_merge',
        domain: 'feishu',
        summary: shortToolSummary(preparePersonalPrMergeTool.function.description),
        description: preparePersonalPrMergeTool.function.description,
        schema: () => preparePersonalPrMergeTool.function.parameters as Json,
        example: () => GROUP_PLATFORM_ENDPOINT_EXAMPLES['feishu/personal_pr_merge']!,
        available: ctx => !readOnlyTurn && !ctx.ownTaskId,
        validateSchema: false,
        execute: input => executePreparePersonalPrMerge({
          store: this.store,
          connectorId: String(chat.connector_id),
          connectorAppId: String(chat.app_id),
          chatId: String(chat.chat_id),
          actorOpenId: turn.event?.actor_id ? String(turn.event.actor_id) : null,
          actorTenant: turn.event?.actor_tenant ? String(turn.event.actor_tenant) : null,
          resolveRepository: selected => {
            const project = this.bindings.project(binding, selected);
            if (!project) return fail(403, 'repository_out_of_scope');
            return registeredProject(this.store, project.id)!;
          },
          deliverCard: this.deliverDirectCard ? (card, idem) => this.deliverDirectCard!(chat, card, idem) : undefined,
          githubUrl: this.githubUrl,
          consoleOrigin: this.origin || undefined,
        }, input),
      },
      ...ownTaskEndpointMap.map(({ endpoint, legacyName }) => {
        const tool = ownTaskTools.find(t => t.function.name === legacyName)!;
        const description = tool.function.description.replaceAll('continue_own_task', 'platform_call (own_tasks/continue)');
        return {
          endpoint,
          domain: 'own_tasks',
          summary: shortToolSummary(description),
          description,
          schema: () => tool.function.parameters as Json,
          example: () => GROUP_PLATFORM_ENDPOINT_EXAMPLES[endpoint]!,
          available: (ctx: { ownTaskId?: string }) => !!ownHost && !ctx.ownTaskId,
          validateSchema: false,
          execute: (input: Json) => ownHost ? this.own.invoke(legacyName, input, ownHost) : { error: 'tool_not_allowed' },
        };
      }),
      ...mediaEndpointMap.map(({ endpoint, legacyName, needsComputer }) => {
        const tool = mediaWriteTools.find(t => t.function.name === legacyName)!;
        return {
          endpoint,
          domain: 'media',
          summary: shortToolSummary(tool.function.description),
          description: tool.function.description,
          schema: () => tool.function.parameters as Json,
          example: () => GROUP_PLATFORM_ENDPOINT_EXAMPLES[endpoint]!,
          available: () => !readOnlyTurn && !!media && offered(permissions(), legacyName) && (!needsComputer || computing),
          validateSchema: false,
          execute: (input: Json) => media ? media.execute(legacyName, input) : { error: 'channel_resource_source_required' },
        };
      }),
      {
        endpoint: 'computer/checkout',
        domain: 'computer',
        summary: shortToolSummary(checkoutRepositoryTool.function.description),
        description: checkoutRepositoryTool.function.description,
        schema: () => checkoutRepositoryTool.function.parameters as Json,
        example: () => GROUP_PLATFORM_ENDPOINT_EXAMPLES['computer/checkout']!,
        available: () => !readOnlyTurn && computing && offered(permissions(), checkoutRepositoryName),
        validateSchema: false,
        execute: async input => {
          if (!computers) return { error: 'computer_not_configured' };
          const chosen = this.bindings.project(binding, input.repository, ['tasks.read']);
          if (chosen) await this.bindings.actor(binding, chosen.id, ['tasks.read']);
          const out = await executeCheckoutRepository({
            store: this.store,
            redactor,
            guard,
            resolveRepository: selected => {
              const project = this.bindings.project(binding, selected, ['tasks.read']);
              if (!project) return fail(404, 'repository_out_of_scope');
              return registeredProject(this.store, project.id) ?? fail(404, 'repository_not_found');
            },
            scopes: () => githubReadScopes(permissions()),
            computer: computers,
            gitCache: this.management.gitCache,
            apiUrl: this.githubUrl,
          }, input);
          if (input.pull_request || input.pr || input.ref || input.branch) untrustedCheckout = true;
          return out;
        },
      },
      {
        endpoint: 'feedback/submit',
        domain: 'feedback',
        summary: shortToolSummary(submitFeedbackTool.function.description),
        description: submitFeedbackTool.function.description,
        schema: () => submitFeedbackTool.function.parameters as Json,
        example: () => GROUP_PLATFORM_ENDPOINT_EXAMPLES['feedback/submit']!,
        available: () => !readOnlyTurn && isFeedbackEnabled(this.store),
        validateSchema: false,
        execute: async (input, ctx) => {
          const reachSnapshot = this.bindings.reach(binding);
          const skillBundleFiles = resolvedSkills.files.map(f => ({ path: f.path, bytes: f.bytes ?? Buffer.byteLength(f.content) }));
          return await executeSubmitFeedback({
            store: this.store,
            idempotencyScope: 'group_assistant:' + id,
            extraSecrets: redactor.values,
            snapshot: () => ({
              source_kind: 'group_assistant',
              untrusted_context: untrustedCheckout,
              repository_id: billed,
              scope_summary: {
                chat_id: String(chat.id),
                chat_name: String(chat.display_name || chat.chat_id || ''),
                binding_scope: String(binding.scope),
                participation: String(binding.participation ?? ''),
                reachable_projects: reachSnapshot.projects.slice(0, 50).map(p => p.full_name),
              },
              role: {
                role_id: roleId,
                kind: 'service',
                binding_id: String(binding.id),
                binding_revision: Number(binding.revision ?? 0),
                system_prompt: effectiveSystem,
                administrator_prompt: binding.prompt ? String(binding.prompt) : null,
                permissions: permissions(),
                offered_tools: availableTools().map(t => t.function.name),
              },
              model: {
                id: model.id,
                name: model.model,
                version: model.version,
                source: 'group_binding',
                api_url: model.url,
              },
              harness: {
                id: String(binding.harness ?? 'pi'),
                environment: computing ? 'assistant_computer' : 'control_plane',
              },
              skills: {
                bundle: skillBundleFiles.length ? { id: resolvedSkills.skillIds.join(',') || 'feishu-group-skills', files: skillBundleFiles } : null,
                skills_read: [...skillsRead],
              },
              execution: {
                conversation_id: String(chat.id),
                turn_id: id,
                own_task_id: ctx.ownTaskId ?? null,
                started_at: startedAt,
                recent_tools: recentTools.snapshot(),
              },
            }),
          }, input);
        },
      },
    ]);
    isAllowedPlatformStep = stepName => stepName === `${PLATFORM_CALL_TOOL_NAME}:list`
      || (stepName.startsWith(`${PLATFORM_CALL_TOOL_NAME}:`) && platformCall.hasEndpoint(stepName.slice(PLATFORM_CALL_TOOL_NAME.length + 1)));
    // Reached only through resultFiles.execute, which runs verify() before and after each call.
    const executeRaw = async (name: string, args: unknown, key: string, ownTaskId?: string): Promise<unknown> => {
      check();
      if (!serviceTools.some(t => t.function.name === name) || !offered(permissions(), name)
        || (readOnlyTurn && !READ_ONLY_GROUP_SUBSCRIPTION_TOOLS.has(name))
        || (name === webSearchName && !webSearch)
        || (name === webReadName && !webRead)
        || (mediaViewTools.some(t => t.function.name === name) && !media)
        || (computerTool(name) && (readOnlyTurn || !computing))) return { error: 'tool_not_allowed' };
      if (!args || typeof args !== 'object' || Array.isArray(args)) return { error: 'invalid_arguments' };
      await channelRun(this.store, 'UPDATE channel_service_turns SET tool_calls=tool_calls+1 WHERE id=?', id);
      const input = args as Json;
      const recordedToolName = name === PLATFORM_CALL_TOOL_NAME && typeof input.endpoint === 'string' && input.endpoint.trim()
        ? `${name}:${input.endpoint.trim()}`
        : name;
      try {
        const runTool = async (): Promise<unknown> => {
        if (name === PLATFORM_CALL_TOOL_NAME) return await platformCall.execute(input, { key, ownTaskId });
        if(name==='read_tool_result')return resultFiles.read(input);
        if (name === readSkillName) { if (!hasSkills) return { error: 'tool_not_allowed' }; const out = readSkill(input, resolvedSkills); if (typeof out?.path === 'string') skillsRead.add(out.path); return out; }
        if (name === webSearchName) return webSearch ? await webSearch.execute(input) : { error: 'tool_not_allowed' };
        if (name === webReadName) return webRead ? await webRead.execute(input) : { error: 'tool_not_allowed' };
        if(mediaViewTools.some(t=>t.function.name===name))return media?await media.execute(name,input):{error:'channel_resource_source_required'};
        if(assistantComputerNames.includes(name))return computers?await computers.execute(name,input):{error:'computer_not_configured'};
        if (name === 'list_projects') {
          fields(input, []);
          const reach = this.bindings.reach(binding);
          const [identities, ceilings] = await Promise.all([botIdentities(this.store, reach.projects.map(p => p.id)), projectCeilings(this.store, reach.projects.map(p => p.id))]);
          return { scope: binding.scope, projects: reach.projects.map(p => ({ repository: p.full_name, url: 'https://github.com/' + p.full_name, private: p.private, enabled: p.enabled, capability_ceiling: ceilings.get(p.id)!, github_write: repositoryTier(ceilings.get(p.id)!), ...identities.get(p.id) })),
            ...(reach.paused.length ? { paused_repositories: reach.paused.length, notice: await pausedGroupNotice(this.store, reach.paused) } : {}) };
        }
        if (name === 'search_conversation_history') {
          fields(input, Object.keys(conversationHistoryTools[0]!.function.parameters.properties));
          const result = await this.ledger.query(chat.id, input, scope, fence);
          const named = await naming();
          return { ...result, messages: (result.messages as Json[]).map(m => excerpt(named(m), 2000)) };
        }
        if (name === listChatMembers) {
          fields(input, ['query', 'offset', 'limit']);
          const offset = input.offset ?? 0, limit = input.limit ?? 100, query = input.query === undefined ? '' : text(input.query, 100).toLowerCase();
          if (!Number.isSafeInteger(offset) || Number(offset) < 0 || !Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 200) return { error: 'invalid_arguments' };
          if (!this.members) return { error: 'channel_members_unavailable' };
          const roster = await this.members.members(chat); await verify();
          const found = roster.members.filter(m => !query || m.id.toLowerCase().includes(query) || !!m.name?.toLowerCase().includes(query)), start = Number(offset), end = start + Number(limit);
          return { members: found.slice(start, end).map(m => ({ id: m.id, ...(m.name ? { name: m.name } : {}), ...(m.tenant !== chat.installation_tenant ? { external: true } : {}) })),
            total: found.length, next_offset: end < found.length ? end : null, refreshed_at: roster.refreshed_at ? new Date(roster.refreshed_at).toISOString() : null,
            ...(roster.error ? { error: roster.error, notice: roster.members.length ? 'The member list could not be re-read; this is the last cached list.' : 'The member list is unavailable now.' } : {}) };
        }
        if (name === 'read_conversation_summary') {
          fields(input, ['from', 'to', 'participant', 'keyword', 'cursor', 'limit']);
          return this.summary(chat, fence, input);
        }
        if (name === 'read_conversation_message') {
          fields(input, ['message_id', 'part', 'offset', 'limit']);
          const part = text(input.part ?? 'content'), offset = Number(input.offset ?? 0), limit = Number(input.limit ?? 4000);
          if (input.offset !== undefined && typeof input.offset !== 'number' || input.limit !== undefined && typeof input.limit !== 'number' || !['content', 'resources'].includes(part) || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 8000) return { error: 'invalid_message_chunk' };
          const found = ((await this.ledger.query(chat.id, { message_id: text(input.message_id), limit: 1 }, scope, fence)).messages as Json[])[0];
          if (!found) return { state: 'not_found_locally', notice: 'No implicit provider fetch.' };
          const value = part === 'content' ? String(found.content ?? '') : JSON.stringify(found.resources ?? []);
          return { ...excerpt((await naming())(found), 0), part, offset, text: value.slice(offset, offset + limit), next_offset: offset + limit < value.length ? offset + limit : null, total_characters: value.length };
        }
        if (['github_read', 'github_search', 'read_job_log', LIST_OPEN_PULL_REQUESTS_TOOL_NAME].includes(name)) return await github(name, input);
        return await tasks(name, input, key);
        };
        const out = await runTool();
        const errCode = out && typeof out === 'object' && 'error' in out && typeof (out as { error?: unknown }).error === 'string' ? (out as { error: string }).error : null;
        recentTools.record(recordedToolName, errCode ? 'error' : 'ok', errCode);
        return out;
      } catch (error) {
        // A refused or failed call is an observation for the model; a changed source or stopped turn ends the turn.
        if (!(error instanceof HttpError || error instanceof TaskError)) throw error;
        recentTools.record(recordedToolName, 'error', error.code);
        await verify();
        if (error.code === 'operation_not_allowed') return { error: error.code, detail: 'The group binding does not permit this operation.' };
        if (error.code === 'channel_service_task_not_owned') return { error: error.code, detail: 'This group may add instructions to or cancel only tasks created through its own binding.' };
        if (error instanceof HttpError) return { error: error.code, ...(error.detail !== undefined ? { detail: redactor.clean(error.detail) } : {}) };
        return { error: error.code, ...(error.detail ? { detail: redactor.text(error.detail) } : {}) };
      }
    };
    const resultFiles = new ResultSession(
      this.store,
      resultScope(this.store, { id, conversation_id: chat.id }),
      () => assistantResultOwner(ownerId({ kind: 'group', subject: chat.id, tenant: String(chat.installation_tenant ?? '') })),
      verify,
      redactor.values,
      () => !readOnlyTurn && computing && permitsTool(permissions(), 'run_command'),
      {
        inlineBytes: serviceToolResultInlineBytes,
        passthroughTools: GROUP_TOOL_RESULT_PASSTHROUGH_TOOLS,
        shouldPassthrough: isPlatformCallMetadataCall,
      },
    );
    const execute=(name:string,args:unknown,key:string,ownTaskId?:string)=>resultFiles.execute(name,args,()=>executeRaw(name,args,key,ownTaskId),false);
    try {
      // The turn runs on the group's computer: start taking it now, while recent names and identity are read (#1254).
      // Inside the try, so the finally below gives it back whatever ends the turn.
      computers?.warm();
      const recentForNames = await this.ledger.recent(chat.id, 40, scope, fence, true);
      const connector = (await channelGet(this.store, 'SELECT bot_open_id,app_name FROM channel_connectors WHERE id=?', chat.connector_id))!;
      const ownMention = (mention: ChannelMention) => mention.is_self && mention.actor_id === connector.bot_open_id && !!mention.name;
      const currentName = turn.event?.mentions?.find(ownMention)?.name;
      const previousName = recentForNames.flatMap(m => Array.isArray(m.mentions) ? m.mentions as ChannelMention[] : []).reverse().find(ownMention)?.name;
      const botIdentity = { open_id: connector.bot_open_id, name: currentName || previousName || connector.app_name || '' };
      // Look up missing speaker names before the first request, for a bounded time; names never block or fail the answer.
      await this.members?.resolve(chat, recentForNames.filter(m => m.sender_type === 'user').map(m => ({ id: String(m.sender_id), tenant: String(m.sender_tenant) }))
        .concat(turn.event ? [{ id: turn.event.actor_id, tenant: turn.event.actor_tenant }] : [])
        .concat(turn.taskResult?.requester ? [turn.taskResult.requester] : []));
      await verify();
      const named = await naming(), requester = turn.event && named({ sender_type: 'user', sender_id: turn.event.actor_id, sender_tenant: turn.event.actor_tenant }).sender_name;
      const reach = this.bindings.reach(binding), granted = permissions();
      // Who has to act for the paused repositories, as GitHub's latest checks say; the turn's request is built after it.
      const pausedNotice = reach.paused.length ? await pausedGroupNotice(this.store, reach.paused) : '';
      const ceilings = await projectCeilings(this.store, reach.projects.slice(0, 50).map(p => p.id));
      await verify();
      const computerOffered = !readOnlyTurn && computing && assistantComputerNames.some(name => offered(granted, name));
      const hasProjectToolsOnComputer = computerOffered && (!this.management.projectTools || this.management.projectTools.available());
      const mountedProjectTools = hasProjectToolsOnComputer ? await activeProjectToolsForProjects(this.store, reach.projects) : [];
      const mountedProjectToolsById = new Map(mountedProjectTools.map(item => [item.repository_id, item]));
      const availableSshTargets = !readOnlyTurn && computing && permitsTool(granted, 'run_command') ? groupSshTargets().map(toAssistantSshTarget) : [];
      const mergeProjects = !readOnlyTurn && offered(granted, 'github_write') ? await projectMergePolicies(this.store, projects) : [];
      const system = groupSystemPrompt({
        granted, mergeProjects, participation: binding.participation, maintainerPrompt: binding.prompt,
        scheduled, taskResult: !!turn.taskResult, eventSubscription: eventSub, allowSilence: turn.allowSilence, replyTarget: !!replyTargetTurn,
        media: !!media, nativeServiceSkills: nativeServiceSkills(), skills: resolvedSkills.skills,
        computerOffered, projectTools: mountedProjectTools.length > 0, sshTargets: availableSshTargets,
        feedbackGuidance: !readOnlyTurn && feedbackEnabled ? makeCompactFeedbackGuidance('platform_call (feedback/submit)') : undefined,
      });
      effectiveSystem = system;
      // A turn that may stay silent ends silently only through stay_silent (#489); own tasks never get the tool.
      let reply = '', mustReply = !turn.allowSilence, silence: string | undefined;
      // Synchronous (the container asks for a read token mid-step): the binding's reach decides here, and verify() reads the
      // binding again before each step.
      const resolveGroupRepository = (selected?: string): Row | null => {
        if (!selected) return null;
        const project = this.bindings.project(binding, selected, ['tasks.read']);
        if (!project) return null;
        return registeredProject(this.store, project.id) ?? null;
      };
      const recentAtStart = await resultFiles.recent();
      const turnSpec:import('../agent/runtime.js').AgentSpec<unknown>={ resultSession:resultFiles, store: this.store, task: { id, repository_id: billed, service_role_id: roleId, kind: 'channel.service', conversation_id: chat.id, source_message: turn.source_message },
        redactor,guard,model,executionSignal:controller.signal,
        ...(!readOnlyTurn && computing && permitsTool(granted, 'run_command') ? { assistantSsh: groupSshProvider } : {}),
        harnessSkillSet: serviceSkillSet,
        harnessSkillRevisions: serviceSkillRevs,
        containerOptions: {
          githubApiUrl: this.githubUrl,
          resolveGithubRepository: resolveGroupRepository,
          githubReadScopes: () => githubReadScopes(permissions()),
        },
        // A stalled or failed model request is retried (see modelRetries in agent/runtime) instead of ending the turn; each retry is a step.
        onModelRetry: () => { event('model_retry'); },
        system, prompt: JSON.stringify({request:turn.request,recent_tool_results:recentAtStart}), tools: turn.allowSilence ? [...availableTools(), staySilentTool] : availableTools(),
        adapter: async (services) => {
          const harness = String(binding.harness ?? 'pi');
          const harnessRole = { id: roleId, harness, revision: binding.revision, permissions: JSON.stringify(granted) };
          // An own task works its question through on the same driver, in a session of its own (#312).
          ownHost = { owner: { service_role_id: roleId, kind: 'channel', owner_id: binding.id, principal_id: binding.principal_id, fence }, system,
            tools: () => availableTools(), execute, check:guard, redact: value => redactor.text(value),
            run: async input => serviceHarnessTurn({ ...turnSpec, system: input.system, prompt: input.prompt, tools: input.tools, guard: input.check,
              ...(!readOnlyTurn && computing && permitsTool(granted, 'run_command') ? { assistantSsh: { ...groupSshProvider, subject: groupSshProvider.subject + ':own:' + input.scope, verify:input.check, live: () => groupSshProvider.live() && !ownTaskStopped(this.store, input.scope) } } : {}),
              execute: async (name, args) => execute(name, args, 'harness:' + randomId(), input.scope) } as import('../agent/runtime.js').AgentSpec<string>, services, harnessRole, computers, chat.id + ':' + fence + ':' + input.scope, media) };
          // Group scheduled timers and read-only event subscriptions run in isolated ephemeral short sessions so
          // high-frequency automation and raw tool dumps do not bloat the group's persistent Pi session (#537).
          // They cold-start from the shared `channel_messages` ledger + `topic_summaries_index`, and any message
          // posted to the group enters `channel_messages` where the persistent main session observes it incrementally.
          const isolatedSession = Boolean(turn.schedule || turn.eventSubscription);
          // The harness runs the tools itself; each call is still a step of this turn.
          const harnessTurn = (spec: Partial<import('../agent/runtime.js').AgentSpec<unknown>>, control?: ServiceTurnControl) =>
            serviceHarnessTurn({ ...turnSpec, ...spec, execute: async (name: string, args: unknown) => {
              const call = randomId();
              const stepName = name === PLATFORM_CALL_TOOL_NAME ? platformCall.recordedStepName(args) : name;
              event('tool_call', stepName, call);
              try { const result = await execute(name, args, 'harness:' + randomId()) as Json; event(result?.error ? 'tool_error' : 'tool_result', stepName, call); return result; }
              catch (error) { event('tool_error', stepName, call); throw error; }
            } } as import('../agent/runtime.js').AgentSpec<string>, services, harnessRole, computers, chat.id + ':' + fence, media, control);
          if (!steersServiceTurns(harness)) { reply = await harnessTurn({}, isolatedSession ? { ephemeral: true } : undefined); return; }
          const currentMessage = turn.event ? {
            message_id: turn.event.message_id,
            sender_id: turn.event.actor_id,
            ...(requester ? { sender_name: requester } : {}),
            is_direct_mention: directMention(turn.event),
            mentions: turn.event.mentions ?? [],
            ...messageRelationFields(turn.event),
          } : null;
          let deliveredSourceRevision = 0, pendingNotice: { through: number; notice: string } | undefined, readingNotices: Promise<void> | undefined;
          let watermark: { created_at: number; message_id: string } = { created_at: 0, message_id: '' };
          let prevCursorRef: GroupSessionCursor | null = null;
          const deliveredDuringTurn: string[] = [];

          const buildColdPrompt = async (recovery?: string): Promise<string> => {
            const namedNow = await naming();
            const rawRecent = await this.ledger.recent(chat.id, COLD_START_RECENT_LIMIT, scope, fence, true);
            const excerpted = rawRecent.map(m => excerpt(namedNow(m), 3000));
            const { kept, trimmed } = boundMessagesTail(excerpted, PROMPT_MESSAGES_MAX_BYTES);
            const updates = await this.ledger.sourceUpdates(chat.id, scope, fence);
            deliveredSourceRevision = Number(updates.revision ?? 0); pendingNotice = undefined;
            const newest = rawRecent.at(-1);
            if (newest) {
              watermark = { created_at: Number(newest.created_at), message_id: String(newest.message_id) };
            } else if (turn.event) {
              watermark = { created_at: turn.event.created_at, message_id: turn.event.message_id };
            } else {
              watermark = { created_at: 0, message_id: '' };
            }
            prevCursorRef = null;
            const topicIndex = await recentTopicSummaryIndex(this.store, chat.id, fence, { namer: await this.members?.namer(chat) });
            const liveSsh = computing && permitsTool(granted, 'run_command') ? groupSshTargets().map(toAssistantSshTarget) : [];
            return JSON.stringify({
              session_mode: 'cold_start',
              ...(recovery ? { session_recovery: recovery } : {}),
              conversation_id: chat.id,
              request: turn.request,
              context: {
                bot_identity: botIdentity,
                current_message: currentMessage,
                recent_messages: kept,
                ...(trimmed > 0 ? {
                  omitted_recent_messages: trimmed,
                  omitted_notice: `${trimmed} older messages in the recent window were omitted to stay within context budget; use read_conversation_summary or search_conversation_history if needed.`,
                } : {}),
                ...(topicIndex.length ? { topic_summaries_index: topicIndex } : {}),
                history: await this.ledger.diagnostics(chat.id),
                scope: {
                  kind: binding.scope,
                  repositories: reach.projects.slice(0, 50).map(p => p.full_name),
                  repository_ceilings: Object.fromEntries(reach.projects.slice(0, 50).map(p => [p.full_name, ceilings.get(p.id)!])),
                  repository_github_write: Object.fromEntries(reach.projects.slice(0, 50).map(p => [p.full_name, repositoryTier(ceilings.get(p.id)!)])),
                  repository_bot_identities: Object.fromEntries([...await botIdentities(this.store, reach.projects.slice(0, 50).map(p => p.id))].map(([id, identity]) => [reach.projects.find(p => p.id === id)!.full_name, identity])),
                  ...(mountedProjectTools.length ? {
                    project_tools: reach.projects.filter(p => mountedProjectToolsById.has(p.id)).slice(0, 50).map(p => {
                      const item = mountedProjectToolsById.get(p.id)!;
                      return { repository: p.full_name, path: `/opt/project-tools/${item.mount_name}`, revision: item.revision, read_only: true };
                    }),
                  } : {}),
                  ...(liveSsh.length ? { ssh_targets: liveSsh } : {}),
                  more_repositories: Math.max(0, reach.projects.length - 50),
                  paused_repositories: reach.paused.length,
                  ...(reach.paused.length ? { paused_notice: pausedNotice } : {}),
                },
                permissions: granted,
              },
              source_updates: updates,
              recent_tool_results: await resultFiles.recent(),
            });
          };

          const buildIncrementalPrompt = async (prevCursor: GroupSessionCursor): Promise<string> => {
            prevCursorRef = prevCursor;
            const namedNow = await naming();
            const baseWatermark = { created_at: prevCursor.last_message_created_at, message_id: prevCursor.last_message_id };
            const { messages: rawNew, omitted } = await this.ledger.after(chat.id, baseWatermark, scope, fence, true, INCREMENTAL_NEW_LIMIT);
            const newest = rawNew.at(-1);
            if (newest) {
              watermark = { created_at: Number(newest.created_at), message_id: String(newest.message_id) };
            } else if (turn.event && afterCursor({ created_at: turn.event.created_at, message_id: turn.event.message_id }, baseWatermark)) {
              watermark = { created_at: turn.event.created_at, message_id: turn.event.message_id };
            } else {
              watermark = baseWatermark;
            }
            const deliveredSet = new Set(prevCursor.delivered_message_ids ?? []);
            const filtered = rawNew.filter(m => !deliveredSet.has(String(m.message_id)));
            const excerpted = filtered.map(m => excerpt(namedNow(m), 3000));
            const { kept, trimmed } = boundMessagesTail(excerpted, PROMPT_MESSAGES_MAX_BYTES);
            const totalOmitted = omitted + trimmed;
            const deltaUpdates = await this.ledger.sourceUpdatesSince(chat.id, prevCursor.last_source_revision, scope, fence);
            deliveredSourceRevision = deltaUpdates.through_revision; pendingNotice = undefined;
            const liveSsh = computing && permitsTool(granted, 'run_command') ? groupSshTargets().map(toAssistantSshTarget) : [];
            const recentResults = await resultFiles.recent();
            return JSON.stringify({
              session_mode: 'incremental',
              conversation_id: chat.id,
              request: turn.request,
              context: {
                current_message: currentMessage,
                new_messages: kept,
                ...(totalOmitted > 0 ? {
                  omitted_new_messages: totalOmitted,
                  omitted_notice: `${totalOmitted} older messages since the last turn were omitted to stay within context budget; use read_conversation_summary or search_conversation_history if needed.`,
                } : {}),
                ...(liveSsh.length ? { ssh_targets: liveSsh } : {}),
                ...(reach.paused.length ? { paused_repositories: reach.paused.length, paused_notice: pausedNotice } : {}),
              },
              ...(deltaUpdates.messages.length ? { source_updates: deltaUpdates } : {}),
              ...(recentResults.length ? { recent_tool_results: recentResults } : {}),
            });
          };

          // The driver asks for notices synchronously at each steering point: it gets the edits read so far, and the next
          // read starts in the background, so an edit reaches the session one steering point after it is read. A notice is
          // delivered (and the cursor moves past it) only when handed over; a prompt built meanwhile already carries it.
          const readNotices = (): Promise<void> => readingNotices ??= (async () => {
            if (pendingNotice) return;
            const from = deliveredSourceRevision;
            const delta = await this.ledger.sourceUpdatesSince(chat.id, from, scope, fence);
            if (deliveredSourceRevision !== from) return;
            if (!delta.messages.length) { deliveredSourceRevision = delta.through_revision; return; }
            const namedNow = await naming();
            if (deliveredSourceRevision !== from) return;
            pendingNotice = { through: delta.through_revision, notice: JSON.stringify({
              source_updates_during_turn: {
                revision: delta.revision,
                notice: 'One or more earlier messages in this group were edited or recalled while you were working. Do not quote or rely on their previous content. Recheck affected facts and avoid repeating completed writes.',
                messages: delta.messages.map(m => excerpt(namedNow(m), 3000)),
              },
            }) };
          })().catch(error => console.error('[channels] message edits not read for ' + id + ':', error)).finally(() => { readingNotices = undefined; });
          const steerNotices = (): string[] => {
            const ready = pendingNotice; pendingNotice = undefined;
            if (ready) deliveredSourceRevision = ready.through;
            void readNotices();
            return ready ? [ready.notice] : [];
          };
          // At a tool boundary the turn can wait: a read already running may predate the latest edit, so one more follows it.
          const noticesNow = async (): Promise<string[]> => {
            await readingNotices; await readNotices();
            const ready = pendingNotice; pendingNotice = undefined;
            if (ready) deliveredSourceRevision = ready.through;
            return ready ? [ready.notice] : [];
          };

          const buildCursor = ({ resumedNative }: { resumedNative: boolean }): GroupSessionCursor => {
            let finalWatermark = watermark;
            let carriedDelivered: string[] = [];
            if (resumedNative && prevCursorRef) {
              const base = { created_at: prevCursorRef.last_message_created_at, message_id: prevCursorRef.last_message_id };
              if (turn.event && afterCursor({ created_at: turn.event.created_at, message_id: turn.event.message_id }, base)) {
                finalWatermark = { created_at: turn.event.created_at, message_id: turn.event.message_id };
              } else {
                finalWatermark = base;
                carriedDelivered = prevCursorRef.delivered_message_ids ?? [];
              }
            }
            return {
              last_message_created_at: finalWatermark.created_at,
              last_message_id: finalWatermark.message_id,
              last_source_revision: deliveredSourceRevision,
              delivered_message_ids: [...new Set([...carriedDelivered, ...deliveredDuringTurn])].slice(-MAX_DELIVERED_IDS),
            };
          };

          const quiet = (args: unknown): Json => {
            const call = randomId(); event('tool_call', staySilentName, call);
            try {
              // Handled here, not in execute: it ends the turn, and own tasks (which reach execute) never offer it.
              check();
              const silent = turn.allowSilence ? staySilent(args, mustReply) : { error: 'tool_not_allowed' };
              if (!silent.error) { silence = String(silent.reason); countToolCall(); }
              event(silent.error ? 'tool_error' : 'tool_result', staySilentName, call); return silent;
            } catch (error) { event('tool_error', staySilentName, call); throw error; }
          };
          // A steering driver (Pi) streams its answer, merges messages that arrive meanwhile, injects incremental edit/recall
          // notices via steer without resetting the session (#1508), and may end through stay_silent (#1253).
          const budget = new ProgressBudget(), calls = new CallIdentities(randomId); let progressing = true;
          const piSteps = (step: ServiceProgress) => {
            // Synchronous: a stopped or refused turn records no more steps (verify() reads the state before each request).
            if (!progressing || step.kind === 'notice' || controller.signal.aborted || refused || !budget.admit(step)) return;
            // Pi may reuse its own call id in a later step, so the step is keyed by an identity made for this invocation.
            if (step.kind === 'model_step') event('model_start');
            else if (step.kind === 'tool_started') event('tool_call', step.name, calls.start(step.call_id));
            else event(step.state === 'failed' ? 'tool_error' : 'tool_result', step.name, calls.finish(step.call_id));
          };
          try {
            reply = redactor.text(await harnessTurn({ prompt: '' }, {
              incoming,
              ephemeral: isolatedSession,
              resume: !isolatedSession && !!resumed,
              pausable: !isolatedSession,
              merged: batch => {
                mustReply ||= batch.direct;
                const msgs = (batch.content as Json)?.messages;
                if (Array.isArray(msgs)) {
                  for (const m of msgs) {
                    const mid = (m as Json)?.message_id;
                    if (typeof mid === 'string' && mid) deliveredDuringTurn.push(mid);
                  }
                }
              },
              incremental: {
                prompt: state => {
                  const cursor = !isolatedSession ? parseGroupCursor(state?.harness === 'pi' ? state.cursor : undefined) : null;
                  return cursor ? buildIncrementalPrompt(cursor) : buildColdPrompt();
                },
                resume: async state => {
                  const cursor = parseGroupCursor(state?.harness === 'pi' ? state.cursor : undefined);
                  prevCursorRef = cursor;
                  deliveredSourceRevision = cursor ? cursor.last_source_revision : 0; pendingNotice = undefined;
                  watermark = cursor
                    ? { created_at: cursor.last_message_created_at, message_id: cursor.last_message_id }
                    : turn.event
                      ? { created_at: turn.event.created_at, message_id: turn.event.message_id }
                      : { created_at: 0, message_id: '' };
                  // Edits made while the turn was paused reach the resumed session at its first steering point.
                  await readNotices();
                  return maintenanceResumeMessage;
                },
                coldPrompt: recovery => buildColdPrompt(recovery),
                steerNotices, noticesNow,
                cursor: buildCursor,
              },
              ...(turn.allowSilence ? { silence: quiet } : {}),
              progress: piSteps,
            }));
          } finally { progressing = false; }
          // Inputs the answer did not take in are queued again before the turn completes, so they keep their place in the chat.
          await verify(); await incoming?.finish();
          if (silence === undefined && !reply.trim() && !media?.attachments.length && !cardTurn.staged && (mustReply || !!turn.taskResult)) return fail(502, 'conversation_reply_invalid');
        } };
      await runAgent(turnSpec);
      await verify();
      // Revoke turn-scoped SSH grants before publishing turn completion so callers never observe a completed turn with live tunnels.
      closeCommandSsh();
      const silent = silence !== undefined, attachments = silent ? [] : media?.attachments ?? [];
      const card = silent ? undefined : cardTurn.staged ?? undefined;
      const replyTarget = silent ? undefined : replyTargetTurn?.current ?? undefined;
      await guard();
      const finalMessage = reply.trim() ? reply : (card?.fallback_text ?? reply);
      await channelRun(this.store, "UPDATE channel_service_turns SET state='completed',reply=?,updated_at=? WHERE id=? AND state='running'",
        this.store.secrets.seal({ message: finalMessage, ...(card ? { card } : {}), ...(replyTarget ? { reply_target: replyTarget } : {}), attachments, ...silent ? { silent, reason: redactor.text(silence!) } : {} }, 'service-turn-reply:' + id), Date.now(), id);
      event('done');
      return { id, message: finalMessage, ...(card ? { card } : {}), ...(replyTarget ? { reply_target: replyTarget } : {}), attachments, silent, fence };
    } catch (error) {
      const reason = controller.signal.aborted ? controller.signal.reason ?? error : error;
      // Safe shutdown (#1463): stopped at a safe point with its session saved; the same turn continues after the update.
      if (isPaused(reason) && (await channelRun(this.store, "UPDATE channel_service_turns SET state='paused',error=?,updated_at=? WHERE id=? AND state='running'", reason.code, Date.now(), id)).changes) { event('paused'); safeShutdown.noted({ kind: 'group_turn', id }); throw reason; }
      event((await channelGet(this.store, 'SELECT state FROM channel_service_turns WHERE id=?', id))?.state === 'stopped' ? 'stopped' : 'error');
      const known = reason instanceof HttpError || reason instanceof TaskError;
      const code = known ? reason.code : 'conversation_failed';
      // The reason (for example a model that sent nothing for 90 seconds, retried five times, or a redacted summary of an unexpected failure) stays with the turn for the console.
      const errorDetail = reason instanceof TaskError && reason.detail
        ? publicText(redactor.text(reason.detail), configuredRedactor(this.store))
        : !known
          ? unexpectedErrorSummary(reason, [redactor, configuredRedactor(this.store)])
          : null;
      if (!known) {
        console.error('[channels] unexpected group turn error:', {
          chat_id: String(chat.id),
          turn_id: id,
          source_message: String(turn.source_message),
          ...(turn.event ? { inbox_id: String(turn.source_message) } : {}),
          code,
          detail: errorDetail,
        });
      }
      await channelRun(this.store, "UPDATE channel_service_turns SET state='failed',error=?,error_detail=?,updated_at=? WHERE id=? AND state='running'",
        code, errorDetail, Date.now(), id);
      throw reason;
    } finally {
      closeCommandSsh();
      await events;
      const ended = (await channelGet(this.store, 'SELECT state FROM channel_service_turns WHERE id=?', id))?.state;
      // A paused turn keeps the messages it took in: its session holds them and answers them when it continues.
      if (ended === 'completed') await incoming?.finish();
      else if (ended !== 'paused') await incoming?.release();
      // The computer stays for the group's next turn unless what the group may see changed: then it goes at once.
      const changed = await (async () => { try { await this.bindings.assertUsable(binding); return await this.bindings.fence(chat.id) !== fence; } catch { return true; } })();
      await computers?.close(changed);
      this.active.delete(id);
      for (const entry of explorers.values()) await entry.tokens.revoke();
    }
  }
}
