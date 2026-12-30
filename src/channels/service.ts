import { configuredRedactor, publicContent, publicText, registeredRedactor } from '../core/redaction.js';
import { unexpectedErrorSummary } from '../harness/service-progress.js';
import { TaskRecords } from '../tasks/service.js';
import { readTask } from '../tasks/repo/tasks.js';
import { oldRows } from '../tasks/repo/shape.js';
import { formatTaskTitle } from '../tasks/summary.js';
import type { IncomingHttpHeaders } from 'node:http';
import type { Store, Row } from '../storage/database.js';
import { assertCurrent, authorize, confineActor, confinedTenants, effectiveRepositories, multiTenantScope, resolvePrincipalActor, restrictActor, revision, type ActorContext } from '../identity/authorization.js';
import { digest, fail, fields, HttpError, object, randomId, text, type Json } from '../core/security.js';
import { ManagementAgent } from '../management/agent.js';
import type { RequestNotice } from '../management/onboarding-requests.js';
import { groupMaintainerFailureAlert, managementFailure, managementStates, pausedGroupNotice, serviceFailure, serviceFailureCategory, type ServiceFailureCategory } from '../management/presentation.js';
import { githubProof } from '../identity/github.js';
import { commands } from '../management/catalog.js';
import { lastEvent, messageCommands, readMessage } from '../management/repo.js';
import { managementAssistant } from '../service-roles/roles.js';
import { classifyChannelDelivery } from './delivery-class.js';
import { DEFAULT_PLATFORM_ALERT_PUSH_INTERVAL_MS } from '../core/platform-alerts.js';
import { lastPlatformAlertPush, platformAlertDelivery, receivesPlatformAlerts, recordPlatformAlertPush } from './platform-alerts.js';
import { decideDeferredDelivery, profileUnavailableBackoff } from '../identity/profile/delivery.js';
import { ChannelBindings, externalSubject, normalizeBindingCode } from './binding.js';
import {
  bindingPromptCard, bindingSuccessCard, unlinkedReceiptCard, wrongConnectorCard,
  type BindingCard, type BindingWarning,
} from './binding-cards.js';
import { applicationOrganizationsView, applicationTenants, applicationVisible, platformManager } from './applications.js';
import { FeishuAdapter, type ChannelFetch } from './feishu.js';
import type { ChannelDelivery, ChannelEvent, StoredMessage } from './types.js';
import { ChannelLedger, clearConnectorTopicSummaries } from './ledger.js';
import { ChannelHistorySync } from './history-sync.js';
import { AUDIENCE_FAILURE_BACKOFF_MS, ChannelEmployees } from './employees.js';
import { bindingScope, ChannelServiceBindings } from './service-bindings.js';
import { ChannelServiceSessions } from './service-session.js';
import { ChannelTopicSummarizer } from './topic-summaries.js';
import { ChannelSchedules } from './schedules.js';
import { ChannelEventSubscriptions } from './event-subscriptions.js';
import { handleEventScriptProposalCardCallback, SCRIPT_PROPOSAL_CARD_PREFIX } from './event-script-proposals.js';
import { handlePersonalMergeCardCallback } from '../personal-delegates/feishu-merge.js';
import { deliveryWeeklyReportTargetError, getDeliveryWeeklyReportSettings } from '../pr-metrics/weekly-report-storage.js';
import { currentRoleConfiguration } from '../roles/definition.js';
import { assertManagedExecution, taskAuthorizationFence } from '../tasks/management.js';
import type { Manager } from '../projects/service.js';
import { TaskError } from '../agent/common.js';
import { ChannelReactions } from './reactions.js';
import { ChannelMedia, MediaTurn } from './media.js';
import { cardText, markdownPosts } from './format.js';
import { applyInteractiveCardAction, ChannelInteractiveCards, FeishuCardTurn, renderFeishuCard, type StagedFeishuCard } from './cards.js';
import { messageRelationFields, ReplyTargetTurn, revalidateReplyTarget, type ResolvedReplyTarget } from './reply-target.js';
import { asksForHelp, assistantMessage, ChannelTurnMessages, directMention } from './turn-messages.js';
import { ChannelMembers } from './members.js';
import { MentionGate } from './mentions.js';
import { chatProfile } from './profiles.js';
import { isPaused, safeShutdown } from '../maintenance/safe-shutdown.js';
import { buildServiceTaskCallbackRequest, formatTaskResultCardText, isNonRetryableAssistantError, MAX_SERVICE_TASK_CALLBACK_ATTEMPTS, type ServiceTaskSourceRef } from './task-results.js';
import { credentialView } from '../core/credential-view.js';
import { channelAll, channelCredentialRows, channelGet, channelRun, channelSourcesChanged, channelTransaction, loadChannelCredentials, lockChannelKey, onChannelSources, onChannelSyncWork, onChannelWork } from './repo.js';

function bindingApp(c: Row) {
  const appName = String(c.app_name || '').trim() || '当前飞书机器人';
  const enterprise = String(c.tenant_name || '').trim();
  return { appName, enterprise };
}

const errorCode = (error: unknown) => error instanceof HttpError || error instanceof TaskError ? error.code : 'channel_processing_failed';
const privateMessageText = (content: string) => content.length > 14000 ? content.slice(0, 14000)
  + '\n[长消息的其余内容保存在本地消息账本；请用 read_message_text 分页读取当前消息，不能只根据此节选回答。]' : content;
const card = (value: string, link?: string, token?: string, label = '登录后台查看'): Json => ({ config: { wide_screen_mode: true },
  elements: [{ tag: 'div', text: { tag: 'plain_text', content: value } },
    ...(link ? [{ tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: label }, url: link },
      ...(token ? [{ tag: 'button', text: { tag: 'plain_text', content: '刷新执行状态' }, value: { token } }] : [])] }] : [])] });
/** Why a private-chat task result was not sent (#844), by the code its recheck failed with. */
const personalResultReasons: Record<string, string> = {
  external_binding_required: '创建者的飞书绑定已解除或失效', channel_personal_source_mismatch: '创建者的飞书绑定已解除或失效',
  channel_employee_source_inactive: '私聊或飞书连接已停用', capability_forbidden: '创建者已没有该仓库的读取权限',
  tenant_forbidden: '创建者已没有该仓库的读取权限', principal_inactive: '创建者的账号已停用' };
/** The deployment's GitHub permission checks, as far as Feishu turns use them (#846). */
export interface GitHubProofs {
  lapsed(principal: string, options?: { confined?: boolean }): Promise<boolean>;
  renewIfLapsed(principal: string, options?: { confined?: boolean }): Promise<boolean>;
  syncPrincipalFromCache?(principal: string): Promise<void>;
}
export interface ChannelOptions { origin?: string; fetch?: ChannelFetch; longConnections?: boolean; manager?: Manager; githubUrl?: string; github?: () => GitHubProofs | undefined; clock?: () => number;
  /** The least time between two pushes of the same kind of platform alert to the same person (#506). */
  platformAlertIntervalMs?: number; }
/** Per-group cooldown for minimal system/model failure notices sent to a group chat (at most 1 per category in window). */
export const GROUP_FAILURE_NOTICE_COOLDOWN_MS = 5 * 60_000;
/** Per-group/owner/category cooldown for private-chat operational failure alerts sent to the group maintainer. */
export const MAINTAINER_FAILURE_ALERT_COOLDOWN_MS = 15 * 60_000;
// A principal a Feishu turn just checked is not checked again for each of its next messages, whatever the check found.
const renewalPause = 60_000;
// How old a message may be and still start a reply, whether it arrived live or was recovered.
const replyWindow = 300_000;
// Catch-up for events the live connection lost (#1399): bound groups sync their recent history every minute, and at once after
// the event loop was blocked long enough for a live event to be lost. Threads have no time bounds, so only those with a
// message in the last quarter hour sync again.
const catchUpEvery = 60_000, catchUpStall = 5_000, threadActivity = 15 * 60_000, topicSummaryScanEvery = 60_000;
// A message found by a sync is a missed one only between these ages: younger, its live event may still be on the way; older,
// it is history that was never meant to be answered.
const recoveryGrace = 30_000, recoveryHorizon = 3600_000;
// How long a console stop waits for the stopped turn's own teardown, so that what the turn dispatched is final (#56).
const TURN_SETTLE_TIMEOUT_MS = 3_000;
// The statuses an intervention is refused on (src/tasks/commands.ts): cancelling one of them answers `task_already_delivered`.
const TERMINAL_TASK_STATUSES = ['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded'];
// How long a sending outbox row stays its sender's before another tick may take it again (see claimOutbox).
const outboxLease = 10 * 60_000;
const recoveredNote = '这条消息当时没有及时收到，是稍后同步时补收的，所以回复晚了。';
// Changes whenever a connection's configuration or names change, or a chat stops or starts being active: what the guard
// view below holds. The receipt time, last error and connection state, written as events and connections come and go, are
// left out (their readers query them). Writers of what it covers call channelSourcesChanged.
const sourcesFingerprint = `(SELECT md5(coalesce(string_agg((to_jsonb(c) - 'last_received_at' - 'last_error' - 'connection_state')::text, ','
    ORDER BY c.id), '')) FROM channel_connectors c)
  || (SELECT md5(coalesce(string_agg(h.id || ':' || h.state, ',' ORDER BY h.id), '')) FROM channel_chats h WHERE h.state <> 'active')`;
const chatKey = (chat: { provider?: unknown; app_id?: unknown; installation_tenant?: unknown; chat_id?: unknown }) =>
  [chat.provider, chat.app_id, chat.installation_tenant, chat.chat_id].map(String).join('\0');
const field = (value: unknown, key: string): unknown => value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
const label = (value: unknown): string => typeof value === 'string' ? value.slice(0, 200) : '';
/** Transport replies and authorized destination registration. Durable scheduling lives in schedules/. */
export class ChannelService {
  readonly bindings: ChannelBindings;
  readonly ledger: ChannelLedger;
  readonly media: ChannelMedia;
  readonly historySync: ChannelHistorySync;
  readonly employees: ChannelEmployees;
  readonly serviceBindings: ChannelServiceBindings;
  readonly serviceSessions: ChannelServiceSessions;
  readonly topicSummaries: ChannelTopicSummarizer;
  readonly reactions: ChannelReactions;
  readonly schedules: ChannelSchedules;
  readonly eventSubscriptions: ChannelEventSubscriptions;
  readonly turnMessages: ChannelTurnMessages;
  readonly members: ChannelMembers;
  readonly cards: ChannelInteractiveCards;
  private readonly business = new Map<string,Promise<void>>();
  private readonly taskResultRuns = new Map<number,Promise<void>>();
  // Timeline rows of result deliveries, appended in PostgreSQL one after another once the channel change they report
  // committed; tick() and each callback run wait for them.
  private resultHistoryWrites: Promise<void> = Promise.resolve();
  // The outcome of each task's latest managed-execution check (assertManagedExecution reads its origins in PostgreSQL):
  // true, or the error it failed with. Taken before the synchronous checks and transactions that need it, which then
  // apply it where they always did (resultAuthority). Bounded; the oldest entries go first.
  private readonly managedChecks = new Map<string, unknown>();
  // GitHub checks Feishu turns started (#846), and when the latest one of each principal ended.
  private readonly renewals = new Map<string,Promise<void>>();
  private readonly renewed = new Map<string,number>();
  // Cooldown maps preventing repeated group failure cards and maintainer DM alert storms.
  private readonly groupFailureNotices = new Map<string,number>();
  private readonly maintainerFailureAlerts = new Map<string,{at:number;notified:boolean}>();
  clock: () => number;
  private lastCardPrune = 0;
  private timer?: ReturnType<typeof setInterval>;
  private syncTimer?: ReturnType<typeof setInterval>;
  private lastSyncTick = 0;
  private nextCatchUp = 0;
  private nextTopicSummaryScan = 0;
  private nextHistorySyncTick = 0;
  private nextEmployeeTick = 0;
  private lastWorkAt = Date.now();
  private lastSourcesProbeAt = 0;
  private lastBusyReactionAt = 0;
  private idleStep = 0;
  private nextPollAt = 0;
  private started = false;
  private busy = false;
  private stopped = false;
  // The guard view: every connection and the chats that are not active, for the synchronous source guards (`connector`,
  // `source`, `adapter`), which run inside authorization and between Feishu requests where no query can wait. Read on first
  // use, again whenever the tick's probe finds its fingerprint changed (at most about 100 ms after a change, by any process),
  // and for one connection and chat whenever an asynchronous step checks them (`sourceNow`, `connectorNow`).
  private connectors = new Map<string, Row>();
  private inactiveChats = new Set<string>();
  private sourcesSeen = '';
  private sourcesLoaded?: Promise<void>;
  private sourcesFollowing?: Promise<void>;
  private readonly unfollowSources: () => void;
  private readonly unfollowWork: () => void;
  private readonly unfollowSyncWork: () => void;
  private unfollowResume?: () => void;
  private unlistenWork?: () => Promise<void>;
  private unlistenSources?: () => Promise<void>;
  constructor(readonly store: Store, readonly management: ManagementAgent, readonly options: ChannelOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
    // A write in this process that changes a connection or a chat's state reloads the guard view before the writer goes on.
    this.unfollowSources = onChannelSources(store, async () => {
      if (this.stopped) return;
      await this.sources();
      const seen = String((await channelGet(this.store, `SELECT ${sourcesFingerprint} AS seen`))!.seen);
      if (seen !== this.sourcesSeen) await this.loadSources(seen);
    });
    this.unfollowWork = onChannelWork(store, () => this.wake());
    this.unfollowSyncWork = onChannelSyncWork(store, () => {
      this.historySync.resetRetentionCheck();
      this.nextHistorySyncTick = 0;
    });
    this.bindings = new ChannelBindings(store, e => this.sourceNow(e), () => this.clock());
    this.ledger = new ChannelLedger(store);
    this.media = new ChannelMedia(store,this.ledger,(chat,guard)=>this.adapter(this.connector(chat.connector_id),guard));
    this.reactions = new ChannelReactions(store, (c, guard) => this.adapter(c, guard), e => this.source(e));
    this.employees = new ChannelEmployees(store, (c, guard) => this.adapter(c, guard));
    this.serviceBindings = new ChannelServiceBindings(store, this.employees);
    this.serviceSessions = new ChannelServiceSessions(store, this.serviceBindings, this.ledger, management.service, options.githubUrl,this.media,options.origin??'');
    this.turnMessages = new ChannelTurnMessages(store);
    this.members = new ChannelMembers(store, (c, guard) => this.adapter(c, guard));
    this.cards = new ChannelInteractiveCards(store);
    this.serviceSessions.members = this.members;
    this.topicSummaries = new ChannelTopicSummarizer(store, this.ledger, this.serviceBindings, this.members, {
      isChatBusy: chatId => this.business.has(chatId),
    });
    this.serviceBindings.onDisabled = chatId => { this.topicSummaries.cancelChat(chatId); };
    management.incomingHistory = id => this.turnMessages.history(id);
    management.incomingRelease = id => this.turnMessages.release(id);
    // The sender's best known name, read with each verification of a message the turn takes in.
    const senderName = (chat: Row) => async (event: ChannelEvent) => {
      const person = { id: event.actor_id, tenant: event.actor_tenant };
      return (await this.members.namer(chat, [person]))(person);
    };
    this.serviceSessions.incomingMessages = (turn, id) => this.turnMessages.open(turn.chat, id, turn.chat.id, turn.source_message, {
      needsReply: event => this.needsReply(event, turn.binding),
      guard: (_row, event) => { this.source(event); },
      verify: (_row, event) => this.employees.currentMessage(turn.chat, event),
      senderName: senderName(turn.chat),
      request: turn.event,
      acceptSchedules: Boolean((turn.schedule || turn.event) && !turn.eventSubscription && !turn.taskResult && turn.stage),
      captureSchedules: (chatId, turnId) => this.schedules.captureForTurn(chatId, turnId),
      verifySchedule: item => this.schedules.verifyMergedRun(item.schedule_id, item.run_id),
      loadSchedules: turnId => this.schedules.loadForTurn(turnId),
    });
    management.incomingMessages = async (actor,conversation,input,id) => {
      const source=(await channelGet(store, 'SELECT * FROM channel_inbox WHERE id=? AND conversation_id=?',String(input.source_message).replace(/^feishu:/,''),conversation));
      if(!source||!input.content)return;
      const event=this.turnMessages.event(source),chat=(await channelGet(store, 'SELECT * FROM channel_chats WHERE id=?',source.chat_ref));
      if(!chat||event.chat_type!=='p2p')return;
      void this.members.resolve(chat,[{id:event.actor_id,tenant:event.actor_tenant}],0);
      return this.turnMessages.open(chat,id,conversation,source.id,{needsReply:()=>true,guard:(row,event)=>{
        this.source(event);
        if(row.context_revision!==null&&row.context_revision!==chat.context_revision)fail(409,'conversation_source_changed');
      },verify:row=>this.employees.guardPersonal(chat.id,actor.principal_id,row.id),senderName:senderName(chat),request:event});
    };
    this.schedules = new ChannelSchedules(store, this);
    this.eventSubscriptions = new ChannelEventSubscriptions(store, this, options.clock);
    // The assistants manage their conversation's timers (#851) and event subscriptions (#159): the group sessions directly,
    // the management assistant for the owner of the private chat its conversation belongs to and any manageable bound groups.
    this.serviceSessions.schedules = this.schedules;
    this.serviceSessions.eventSubscriptions = this.eventSubscriptions;
    this.serviceSessions.deliverDirectCard = (chat, card, idempotencyKey) => this.deliverDirectCard(chat, card, idempotencyKey);
    // Tasks a group delegated are linked to it when created, and stop once that group may no longer delegate there.
    this.employees.bindingGuard = origin => this.serviceBindings.guardTask(origin);
    // Tasks the management assistant creates in a private chat report back to that chat (#844).
    management.service.taskCreated = async (command, task) => { await this.serviceBindings.linkTask(command, task); await this.linkPersonalTask(command, task); };
    // A group's computer (#457) is bound to its fence; a changed fence or a binding no longer usable removes it at once.
    management.service.assistants?.resolve('group', async row => {
      const binding = await this.serviceBindings.active(row.subject); if (!binding) return null;
      await this.serviceBindings.assertUsable(binding); return this.serviceBindings.fence(row.subject);
    });
    this.historySync = new ChannelHistorySync(store, this.ledger, (c, guard) => this.adapter(c, guard), chat => this.syncGuard(chat), (chat, message) => this.recover(chat, message));
    management.sourceGuard=async(actor,conversation,input)=>{
      const rawSource=input?.source_message?.toString()??'';
      if(rawSource.startsWith('event_sub:'))return;
      const source=rawSource.startsWith('feishu:')
        ? (await channelGet(store, 'SELECT * FROM channel_inbox WHERE conversation_id=? AND id=?',conversation,rawSource.slice(7)))
        : (await channelGet(store, 'SELECT * FROM channel_inbox WHERE conversation_id=? AND context_revision IS NOT NULL ORDER BY seq DESC LIMIT 1',conversation));
      if(!source)return;
      const e=store.secrets.open(source.payload,'channel-event:'+source.id) as unknown as ChannelEvent;
      // The guard view, not a fresh read: the console lists conversations through this guard, one call each.
      await this.sources();this.source(e);
      const chat=(await channelGet(store, 'SELECT * FROM channel_chats WHERE connector_id=? AND chat_id=?',e.connector_id,e.chat_id));
      if(!chat||chat.context_revision!==source.context_revision)fail(409,'conversation_source_changed');
      await this.employees.guardPersonal(chat!.id,actor.principal_id,source.id,!!input?.source_message?.toString().startsWith('feishu:'));
    };
    // Profile eligibility for a Feishu private turn: the server-recorded inbox row must still exist for this
    // conversation, belong to the same p2p chat/owner and match the actor's active Feishu binding for that app.
    management.profileEligible=async(actor,conversation,input,originKind)=>{
      if(originKind!=='feishu_private')return false;
      const source=String(input?.source_message??'');
      if(!source.startsWith('feishu:'))return false;
      const row=await channelGet(store,'SELECT * FROM channel_inbox WHERE conversation_id=? AND id=?',conversation,source.slice(7));
      if(!row)return false;
      const session=await channelGet(store,'SELECT * FROM channel_sessions WHERE conversation_id=? AND principal_id=?',conversation,actor.principal_id);
      if(!session)return false;
      const chat=await channelGet(store,'SELECT * FROM channel_chats WHERE connector_id=? AND chat_id=?',session.connector_id,session.chat_id);
      if(!chat||chat.chat_type!=='p2p'||chat.state!=='active')return false;
      const owner=await channelGet(store,'SELECT * FROM channel_personal_owners WHERE chat_id=? AND principal_id=?',chat.id,actor.principal_id);
      if(!owner)return false;
      let event:ChannelEvent;
      try{event=store.secrets.open(row.payload,'channel-event:'+row.id) as unknown as ChannelEvent;}catch{return false;}
      if(event.chat_type!=='p2p'||event.kind!=='message'||String(event.chat_id)!==String(chat.chat_id))return false;
      if(String(event.app_id)!==String(chat.app_id)||String(event.installation_tenant)!==String(chat.installation_tenant))return false;
      if(String(event.actor_id)!==String(owner.actor_id)||String(event.actor_tenant??'')!==String(owner.actor_tenant??''))return false;
      try{this.employees.feishuIdentity(chat,actor.principal_id,{actor:event.actor_id,tenant:event.actor_tenant});}catch{return false;}
      return true;
    };
    const personalChat=async(conversation:string)=>(await channelGet(store, 'SELECT h.* FROM channel_sessions s JOIN channel_chats h ON h.connector_id=s.connector_id AND h.chat_id=s.chat_id WHERE s.conversation_id=?',conversation));
    management.sourceVersion=async conversation=>{const chat=await personalChat(conversation);return chat?await this.ledger.sourceVersion(chat.id):0;};
    // Start requests (#933): super administrators, then the requester, are told in their Feishu private chat.
    management.onboarding.apply.requests.notify=(principals,text,about)=>this.onboardingNotice(principals,text,about);
    management.conversationSchedules=async(actor,conversation)=>{
      const chat=await personalChat(conversation)
        ?? await channelGet(store, "SELECT h.* FROM channel_schedules s JOIN channel_chats h ON h.id=s.chat_id WHERE s.conversation_id=? AND s.kind='personal' AND s.owner_id=? LIMIT 1", conversation, actor.principal_id);
      if(!chat||chat.chat_type!=='p2p')return;
      return args=>this.schedules.conversation(chat.id,{actor},args);
    };
    // The timers of bound groups (#1362), for a person who may manage at least one of them, in any of their conversations.
    management.groupSchedules=async actor=>(await this.schedules.groups(actor)).length?args=>this.schedules.managed(actor,args):undefined;
    // Conversation event subscriptions (#159): available in Feishu private chats, or in Web console when the user
    // manages at least one bound Feishu group or owns an active Feishu private chat.
    management.conversationSubscriptions=async(actor,conversation)=>{
      const chat=await personalChat(conversation)
        ?? await channelGet(store, "SELECT h.* FROM channel_event_subscriptions s JOIN channel_chats h ON h.id=s.chat_id WHERE s.conversation_id=? AND s.kind='personal' AND s.owner_id=? LIMIT 1", conversation, actor.principal_id);
      if(chat&&chat.chat_type==='p2p'){
        return args=>this.eventSubscriptions.conversation(chat.id,{actor},args);
      }
      const [groups,personal]=await Promise.all([this.eventSubscriptions.groups(actor),this.eventSubscriptions.personalChats(actor)]);
      if(!groups.length&&!personal.length)return;
      return args=>this.eventSubscriptions.conversation(null,{actor},args);
    };
    management.replyTarget=async(actor,conversation,input)=>{
      const source=String(input.source_message??'');
      if(source.startsWith('schedule:')||source.startsWith('event_sub:')||actor.channel==='web')return;
      const row=(await channelGet(store, 'SELECT * FROM channel_inbox WHERE id=? AND conversation_id=?',source.replace(/^feishu:/,''),conversation));
      if(!row)return;
      const e=this.turnMessages.event(row);
      const chat=(await channelGet(store, 'SELECT * FROM channel_chats WHERE connector_id=? AND chat_id=?',e.connector_id,e.chat_id));
      if(!chat||e.chat_type!=='p2p')return;
      return new ReplyTargetTurn(store,chat.id);
    };
    management.feishuCard=async(actor,conversation,input,clean,replyTarget)=>{
      const source=String(input.source_message??'');
      if(source.startsWith('schedule:')){
        const row=(await channelGet(store, "SELECT s.chat_id FROM channel_schedule_runs r JOIN channel_schedules s ON s.id=r.schedule_id WHERE r.id=? AND s.kind='personal'",source.slice(9)));
        return row?new FeishuCardTurn(this.options.origin??'',clean):undefined;
      }
      if(source.startsWith('event_sub:')){
        const row=(await channelGet(store, "SELECT s.chat_id FROM channel_event_deliveries d JOIN channel_event_subscriptions s ON s.id=d.subscription_id WHERE d.id=? AND s.kind='personal'",source.slice(10)));
        return row?new FeishuCardTurn(this.options.origin??'',clean):undefined;
      }
      if(actor.channel==='web')return;
      const chat=await personalChat(conversation);if(!chat||chat.chat_type!=='p2p')return;
      return new FeishuCardTurn(this.options.origin??'',clean,replyTarget);
    };
    management.personalMerge=async(actor,conversation,input)=>{
      const source=String(input.source_message??'');
      let chat: Row | undefined;
      if(source.startsWith('schedule:')){
        chat=await channelGet(store, "SELECT h.* FROM channel_schedule_runs r JOIN channel_schedules s ON s.id=r.schedule_id JOIN channel_chats h ON h.id=s.chat_id WHERE r.id=? AND s.kind='personal'",source.slice(9));
      }else if(actor.channel!=='web'){
        chat=await personalChat(conversation);
      }
      if(!chat||chat.chat_type!=='p2p')return undefined;
      const connector=await channelGet(store, 'SELECT * FROM channel_connectors WHERE id=? AND enabled=1', chat.connector_id);
      if(!connector)return undefined;
      const actorOpenId=chat.actor_id?String(chat.actor_id):null;
      const actorTenant=chat.installation_tenant?String(chat.installation_tenant):null;
      return {
        connectorId:String(connector.id),
        connectorAppId:String(connector.app_id),
        chatId:String(chat.chat_id),
        actorOpenId,
        actorTenant,
        consoleOrigin:this.options.origin??null,
        deliverCard:async(card,idempotencyKey)=>{
          const adapter=await this.adapter(connector);
          await adapter.send({
            receive_id:actorOpenId||String(chat!.chat_id),
            receive_id_type:actorOpenId?'open_id':'chat_id',
            content:card,
            message_type:'interactive',
          },idempotencyKey);
        },
      };
    };
    management.sourceContext=async(conversation,context)=>{
      const chat=await personalChat(conversation);if(!chat)return context;
      const changedAt=Number((await channelGet(store, 'SELECT coalesce(max(observed_at),0) time FROM channel_source_updates WHERE chat_id=?',chat.id))!.time);
      const history=await Promise.all((context.history as Json[]).map(async item=>{
        const request=item.request as Json,source=(await channelGet(store, 'SELECT * FROM channel_inbox WHERE id=? AND conversation_id=?',String(request.source_message).replace(/^feishu:/,''),conversation));
        if(!source)return item;
        const event=this.turnMessages.event(source),message=(await this.ledger.query(chat.id,{message_id:event.message_id})).messages as Json[];
        // Replies and progress are derived from the whole supplied chat, not just their initiating message.
        const {reply,reply_truncated,progress_messages,...rest}=item;
        const stored=message[0],content=String(stored?.content??'[消息已清理]');
        const relations=messageRelationFields({parent_id:stored?.parent_id||event.parent_id,root_id:stored?.root_id||event.root_id,thread_id:stored?.thread_id||event.thread_id});
        return {...(changedAt>=Date.parse(String(item.created_at))?rest:item),request:{...request,content:privateMessageText(content),...(event.message_id?{message_id:event.message_id}:{}),...relations}};
      }));
      return {...context,history,source_updates:await this.ledger.sourceUpdates(chat.id),write_receipts:{
        management:await store.pg.sql`SELECT id,operation,state FROM management_commands
          WHERE source_conversation=${conversation} AND source_message=${String(context.source_message)} ORDER BY created_at,id`,
        github:await store.pg.sql`SELECT key,method,path,state,status,html_url FROM github_writes
          WHERE scope=${`management:${conversation}:${context.source_message}`} ORDER BY seq`}};
    };
    // The names behind a message's source (#1360): the Feishu name of the person in the private chat and, for a timer, its
    // name and the private chat its result goes to. A name nobody has read yet is null; the source kind holds without it.
    const chatName=async(id:unknown)=>(id?String((await chatProfile(store,String(id))).display_name??''):'')||null;
    management.sourceNames=async(conversation,source)=>{
      if(source.startsWith('schedule:')){
        const timer=(await channelGet(store, "SELECT s.name,s.chat_id FROM channel_schedule_runs r JOIN channel_schedules s ON s.id=r.schedule_id WHERE r.id=? AND s.kind='personal'",source.slice(9)));
        return {timer_name:timer?.name??null,chat_name:await chatName(timer?.chat_id)};
      }
      if(source.startsWith('event_sub:')){
        const sub=(await channelGet(store, "SELECT s.name,s.chat_id FROM channel_event_deliveries d JOIN channel_event_subscriptions s ON s.id=d.subscription_id WHERE d.id=? AND s.kind='personal'",source.slice(10)));
        return {subscription_name:sub?.name??null,chat_name:await chatName(sub?.chat_id)};
      }
      const row=(await channelGet(store, 'SELECT * FROM channel_inbox WHERE id=? AND conversation_id=?',source.replace(/^feishu:/,''),conversation));
      const event=row?this.turnMessages.event(row):undefined;
      const chatRow=event?(await channelGet(store, 'SELECT id FROM channel_chats WHERE connector_id=? AND chat_id=?',event.connector_id,event.chat_id)):undefined;
      const stored=chatRow&&event?.message_id?(await channelGet(store, 'SELECT parent_id,root_id,thread_id FROM channel_messages WHERE chat_id=? AND message_id=?',chatRow.id,event.message_id)):undefined;
      return {chat_name:await chatName(chatRow?.id),...(event?.message_id?{message_id:event.message_id,...messageRelationFields({parent_id:stored?.parent_id||event.parent_id,root_id:stored?.root_id||event.root_id,thread_id:stored?.thread_id||event.thread_id})}:{})};
    };
    management.mediaTurn=async(actor,conversation,input,computers,guard,imageInput)=>{
      const source=(await channelGet(store, 'SELECT * FROM channel_inbox WHERE id=? AND conversation_id=?',String(input.source_message).replace(/^feishu:/,''),conversation));
      if(!source)return;
      const event=store.secrets.open(source.payload,'channel-event:'+source.id) as unknown as ChannelEvent;
      const chat=(await channelGet(store, 'SELECT * FROM channel_chats WHERE connector_id=? AND chat_id=?',event.connector_id,event.chat_id));
      if(!chat||event.chat_type!=='p2p')return;
      // The person's hold on the chat is read here and by the conversation's source guard before each model step; the
      // synchronous media guard in between checks the connection and chat as last read.
      await this.employees.guardPersonal(chat.id,actor.principal_id,source.id);
      const fence=digest(JSON.stringify([actor.principal_id,actor.authorization_revision,chat.context_revision,event.connector_revision]));
      return new MediaTurn(this.media,chat.id,event.message_id,()=>{guard();this.source(event);},computers,
        project=>{this.management.service.authorizedProject(actor,project);},undefined,fence,imageInput);
    };
    // A progress message of the management assistant (#435) goes to the private chat that started an interactive turn, under
    // the same protection as its final answer; console conversations only show it in their event stream, and timer turns
    // deliver only their final result without mid-turn progress messages (#1367).
    management.stageMessage=async(actor,conversation,input,message,text,sequence,replyTarget)=>{
      const source=String(input.source_message);
      if(source.startsWith('schedule:')||source.startsWith('event_sub:'))return;
      const row=(await channelGet(store, 'SELECT * FROM channel_inbox WHERE id=? AND conversation_id=?',source.replace(/^feishu:/,''),conversation));
      if(!row)return;
      const e=store.secrets.open(row.payload,'channel-event:'+row.id) as unknown as ChannelEvent;
      const chat=(await channelGet(store, 'SELECT * FROM channel_chats WHERE connector_id=? AND chat_id=?',e.connector_id,e.chat_id));
      if(!chat||e.chat_type!=='p2p')return;
      await this.sourceNow(e);await this.employees.guardPersonal(chat.id,actor.principal_id,row.id);
      if(row.context_revision!==chat.context_revision)fail(409,'conversation_source_changed');
      const target=replyTarget?await revalidateReplyTarget(store,chat.id,replyTarget):undefined;
      return this.queue(e,card(text),row.id+':stage:'+sequence,row.id,{principal_id:actor.principal_id,authorization_revision:actor.authorization_revision,
        personal_chat:chat.id,context_revision:chat.context_revision,source_message:row.id,management_message:message,stage:sequence},false,false,undefined,[],target);
    };
    management.service.sourceGuard = async command => {
      if (command.channel !== 'im') return;
      // A group's command runs as its binding's principal: the console binding, not the speaker, is its authority.
      const binding = (await channelGet(store, 'SELECT * FROM channel_service_bindings WHERE principal_id=?', command.principal_id));
      const source = (await channelGet(store, `SELECT * FROM channel_inbox WHERE conversation_id=? AND ${binding ? '' : 'message_id IS NOT NULL AND '}id=?`,
        command.source_conversation, String(command.source_message).replace(/^feishu:/, '')));
      // A group's timer run (#330), task-result callback (#1544) or console stop of one of its turns (#56) is its source the way a message is: the run must be live and belong to this group.
      const run = String(command.source_message).replace(/^feishu:/, '');
      if (binding && !source && run.startsWith('schedule:')) { await this.schedules.sourceOfCommand(command, run.slice(9)); await this.serviceBindings.guardCommand(binding, command); return; }
      if (binding && !source && run.startsWith('task_result:')) { await this.sourceOfTaskResultCommand(command, run); await this.serviceBindings.guardCommand(binding, command); return; }
      if (binding && !source && run.startsWith('turn_stop:')) { await this.sourceOfTurnStopCommand(command, run); await this.serviceBindings.guardCommand(binding, command); return; }
      if (!source) fail(403, 'channel_command_source_required');
      const e = store.secrets.open(source!.payload, 'channel-event:' + source!.id) as unknown as ChannelEvent;
      await this.sourceNow(e);
      if (binding) { await this.serviceBindings.guardCommand(binding, command, e); return; }
      const subject = externalSubject(e);
      const identity = store.directory.identityOf(subject);
      if (!identity || identity.principal_id !== command.principal_id || identity.status !== 'active') fail(403, 'external_binding_required');
      // Groups submit commands only through their service binding (above); the /project group path was retired (#312).
      if (e.chat_type === 'group') fail(403, 'channel_group_command_retired');
      else {
        const chat=(await channelGet(store, 'SELECT id,context_revision,EXISTS(SELECT 1 FROM channel_personal_owners WHERE chat_id=channel_chats.id) AS owned FROM channel_chats WHERE connector_id=? AND chat_id=?',e.connector_id,e.chat_id));
        if(chat?.owned)await this.employees.guardPersonal(chat.id,command.principal_id,source!.id);
        if(source!.context_revision!==null&&chat?.context_revision!==source!.context_revision)fail(409,'conversation_source_changed');
      }
    };
  }
  /** Start-up recovery, before any turn, delivery or timer runs: nothing that was running survives a process restart. */
  async restore(): Promise<void> {
    const store = this.store;
    await this.sources();
    await ChannelServiceSessions.interruptRunning(store);
    await this.turnMessages.recover();
    await this.schedules.recover();
    await this.eventSubscriptions.recover();
    // An interrupted model turn must be inspected in Web, never submitted again on restart.
    await channelRun(store, "UPDATE channel_inbox SET state='failed',error='interrupted_check_operation' WHERE state='running'");
    await channelRun(store, "UPDATE channel_outbox SET state='retry',last_error='delivery_interrupted' WHERE state='sending'");
    // Recover group task-result callbacks left in flight across a restart (#1544): completed/paused turns replay or resume
    // without spending an attempt; interrupted turns retry within the bounded budget before degrading to a structured card.
    for (const row of await channelAll(store, "SELECT id,turn_id FROM channel_task_results WHERE state='running'")) {
      const latestTurn = (row.turn_id ? (await channelGet(store, 'SELECT state FROM channel_service_turns WHERE id=?', row.turn_id)) : undefined)
        ?? (await channelGet(store, 'SELECT state FROM channel_service_turns WHERE source_message=? OR source_message LIKE ? ORDER BY created_at DESC,seq DESC LIMIT 1',
          'task_result:' + row.id, 'task_result:' + row.id + ':r%'));
      if (latestTurn && ['completed', 'paused'].includes(String(latestTurn.state))) {
        await channelRun(store, "UPDATE channel_task_results SET state='pending',next_attempt=0 WHERE id=? AND state='running'", row.id);
      } else {
        await channelRun(store, "UPDATE channel_task_results SET state='pending',attempts=attempts+1,last_error='task_result_interrupted',next_attempt=0 WHERE id=? AND state='running'", row.id);
      }
    }
  }
  async start(): Promise<void> {
    await this.restore();
    if (this.stopped) return;
    const chats = await channelAll(this.store, "SELECT h.id FROM channel_chats h JOIN channel_connectors c ON c.id=h.connector_id WHERE h.state='active' AND c.enabled=1 AND c.app_id=h.app_id AND c.installation_tenant=h.installation_tenant");
    for (const chat of chats) {
      if (this.stopped) return;
      await this.ledger.resync(chat.id);
    }
    if (this.stopped) return;
    this.started = true;
    this.lastWorkAt = Date.now();
    this.idleStep = 0;
    this.nextPollAt = 0;
    this.unfollowResume = safeShutdown.onResume(() => this.wake());
    void this.store.notifications.listen('channel_work', () => this.wake(), () => this.wake()).then(unlisten => {
      if (this.stopped) void unlisten().catch(() => {});
      else this.unlistenWork = unlisten;
    }).catch(() => {});
    void this.store.notifications.listen('channel_sources', () => { void this.followSources().catch(() => {}); }, () => { void this.followSources().catch(() => {}); }).then(unlisten => {
      if (this.stopped) void unlisten().catch(() => {});
      else this.unlistenSources = unlisten;
    }).catch(() => {});
    this.timer = setInterval(() => this.onTimerTick(), 100); this.timer.unref();
    // The resync above covers start-up, so the first periodic catch-up is a full period away.
    this.lastSyncTick = Date.now(); this.nextCatchUp = this.lastSyncTick + catchUpEvery;
    this.nextTopicSummaryScan = this.lastSyncTick + topicSummaryScanEvery;
    this.syncTimer = setInterval(() => this.syncTick(), 1000); this.syncTimer.unref();
  }
  /** Checks whether the adaptive idle backoff window has elapsed before running a background database probe. */
  private onTimerTick(): void {
    if (this.stopped || !this.started) return;
    if (Date.now() < this.nextPollAt) return;
    void this.tick();
  }
  /** Resets idle backoff after a local or cross-process channel write so the next 100 ms interval probes immediately. */
  wake(): void {
    if (this.stopped || !this.started) return;
    this.lastWorkAt = Date.now();
    this.idleStep = 0;
    this.nextPollAt = 0;
  }
  /** The one-second background work. A tick that runs late shows the event loop was blocked, and live events may be lost. */
  syncTick(now = Date.now()): void {
    const stalled = now - this.lastSyncTick - 1000 >= catchUpStall; this.lastSyncTick = now;
    if (stalled || now >= this.nextCatchUp) {
      void this.catchUp(now).catch(() => {});
      // Messages sent while the loop was blocked are still too new to count as missed: look again once they are old enough.
      this.nextCatchUp = now + (stalled ? recoveryGrace : catchUpEvery);
    }
    if (now >= this.nextTopicSummaryScan) {
      this.nextTopicSummaryScan = now + topicSummaryScanEvery;
      void this.topicSummaries.tick(now).catch(() => {});
    }
    if (now >= this.nextHistorySyncTick) {
      this.nextHistorySyncTick = now + 5_000;
      void this.historySync.tick().catch(() => {});
    }
    if (now >= this.nextEmployeeTick) {
      this.nextEmployeeTick = now + 15_000;
      void this.employees.tick().catch(() => {});
    }
    void this.schedules.tick().catch(() => {});
    void this.eventSubscriptions.tick().catch(() => {});
    if (now - this.lastCardPrune > 3600_000) { this.lastCardPrune = now; void this.cards.prune().catch(() => {}); }
  }
  /** Schedules the recent-window sync of every bound group, or of one chat if it is one (#1399); the history sync does the rest. */
  async catchUp(now = Date.now(), chat?: string): Promise<void> {
    for (const row of (await channelAll(this.store, `SELECT h.id FROM channel_chats h JOIN channel_connectors c ON c.id=h.connector_id JOIN channel_service_bindings b ON b.chat_id=h.id
      WHERE h.state='active' AND h.chat_type='group' AND b.enabled=1 AND c.enabled=1 AND c.app_id=h.app_id AND c.installation_tenant=h.installation_tenant${chat ? ' AND h.id=?' : ''}`, ...(chat ? [chat] : []))))
      await this.ledger.catchUp(row.id, now - threadActivity);
  }
  /**
   * A message a history sync found in a bound group (#1399). An @ of the bot from a person that has no inbox row was lost on its
   * way in: while it is fresh enough for a live reply it is queued as if it had just arrived, with the processing indicator, and
   * the reply says it is late; an older one is only recorded. The inbox key of the live path makes this happen once per message,
   * however many syncs see it and whichever of the live event and the sync comes first.
   */
  private async recover(chat: Row, message: StoredMessage): Promise<void> {
    const now = Date.now(), age = now - message.created_at;
    if (chat.chat_type !== 'group' || message.deleted || message.sender_type !== 'user' || !message.mentions?.some(m => m.is_self)) return;
    if (age < recoveryGrace || age > recoveryHorizon) return;
    const c = (await channelGet(this.store, 'SELECT * FROM channel_connectors WHERE id=? AND enabled=1', chat.connector_id));
    if (!c || message.sender_id === c.bot_open_id || !(await this.serviceBindings.active(chat.id))) return;
    const key = 'message:' + message.message_id;
    if ((await channelGet(this.store, 'SELECT 1 FROM channel_inbox WHERE connector_id=? AND dedup_key=?', c.id, key))
      || (await channelGet(this.store, 'SELECT 1 FROM channel_inbox WHERE chat_ref=? AND dedup_key=?', chat.id, key))) return;
    const event: ChannelEvent = { provider: 'feishu', connector_id: c.id, connector_revision: c.revision, app_id: chat.app_id, installation_tenant: chat.installation_tenant,
      actor_tenant: message.sender_tenant, actor_id: message.sender_id, chat_id: chat.chat_id, chat_type: 'group', message_id: message.message_id,
      event_id: 'recovered:' + message.message_id, thread_id: message.thread_id, parent_id: message.parent_id, root_id: message.root_id,
      created_at: message.created_at, updated_at: message.updated_at, received_at: now, kind: 'message', content: message.content, command_text: message.command_text,
      mentions: message.mentions, raw_content: message.raw_content, message_type: message.message_type, sender_type: 'user', addressed: true, recovered: true };
    const fresh = age <= replyWindow, id = randomId();
    if (!(await channelRun(this.store, 'INSERT OR IGNORE INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,error,chat_ref,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      id, c.id, event.event_id, key, this.store.secrets.seal(event, 'channel-event:' + id), fresh ? 'queued' : 'completed', fresh ? null : 'channel_message_missed', chat.id, now)).changes) return;
    if (fresh) {
      await channelRun(this.store, "INSERT INTO channel_reactions(source_event,state) VALUES(?,'pending')", id);
      // A running turn of the chat takes it in once the sync's page committed; otherwise the next tick starts a turn for it.
      if (assistantMessage(event)) await this.store.pg.afterCommit(async () => {
        const row = (await channelGet(this.store, "SELECT * FROM channel_inbox WHERE id=? AND state='queued'", id));
        if (row) this.turnMessages.merge(chat.id, row, true);
      });
    }
    console.warn(`[channels] missed message ${message.message_id} in chat ${chat.id} recovered by history sync ${Math.round(age / 1000)} s after it was sent: ${fresh ? 'answering it late' : 'too old to answer'}`);
  }
  close(): void {
    this.stopped = true;
    this.unfollowSources(); this.unfollowWork(); this.unfollowSyncWork(); this.unfollowResume?.();
    void this.unlistenWork?.().catch(() => {}); void this.unlistenSources?.().catch(() => {});
    this.topicSummaries.close(); this.schedules.close(); this.eventSubscriptions.close(); this.reactions.close(); this.serviceSessions.stop(); this.historySync.close(); this.employees.close();
    clearInterval(this.timer);
    clearInterval(this.syncTimer);
  }
  async drain():Promise<void>{await Promise.allSettled([...this.business.values(),...this.taskResultRuns.values(),this.resultHistoryWrites,this.topicSummaries.drain(),this.reactions.drain(),this.schedules.drain(),this.eventSubscriptions.drain(),this.employees.drain()]);}
  /** Console readers of a chat's local history: platform managers, its binding's managers, the personal owner or a legacy maintainer. */
  async authorizeHistory(actor:ActorContext,id:string):Promise<void>{
    if(await this.serviceBindings.canView(actor,id))return;
    await this.employees.authorizeHistory(actor,id);
  }
  /**
   * Regular user conversation visibility guard (no platform.manage bypass):
   * - Private chat (`p2p`): visible only to its `channel_personal_owners.principal_id` with an active, unexpired Feishu binding on the chat's connector.
   * - Group chat (`group`): visible only when the user holds an active, unexpired Feishu binding on the chat's connector AND that Feishu identity is verified in the group member snapshot (`channel_audiences`), failing closed on any verification error.
   */
  async authorizeConversation(actor: ActorContext, id: string, options: { backoffMs?: number } = {}): Promise<Row> {
    assertCurrent(actor);
    const chat = (await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', id));
    if (!chat) return fail(404, 'channel_chat_not_found');
    if (chat.chat_type === 'p2p') {
      const owner = await channelGet(this.store, 'SELECT * FROM channel_personal_owners WHERE chat_id=? AND principal_id=?', id, actor.principal_id);
      if (!owner) return fail(403, 'channel_history_forbidden');
      const activeChat = await this.employees.chat(id);
      if (!applicationVisible(this.store, actor.principal_id, activeChat.connector)) return fail(403, 'channel_history_forbidden');
      if (!this.employees.isActivePersonalIdentity(activeChat, actor.principal_id, { actor_id: String(owner.actor_id), actor_tenant: String(owner.actor_tenant) }))
        return fail(403, 'external_binding_required');
      return activeChat;
    }
    if (chat.chat_type === 'group') {
      const activeChat = await this.employees.chat(id);
      if (!applicationVisible(this.store, actor.principal_id, activeChat.connector)) fail(403, 'channel_history_forbidden');
      this.employees.assertGroupBindingIdentity(activeChat, actor.principal_id);
      try {
        await this.employees.verifyForVisibility(activeChat.id, options);
      } catch (error) {
        if (error instanceof HttpError && (error.status === 401 || error.code === 'authorization_changed')) throw error;
        fail(403, 'channel_history_forbidden');
      }
      await this.employees.assertGroupBindingMember(activeChat, actor.principal_id);
      return activeChat;
    }
    return fail(403, 'channel_history_forbidden');
  }
  /** Super-admin global debug guard for `/api/channels/admin/conversations*`. */
  async authorizeAdminConversation(actor: ActorContext, id: string): Promise<Row> {
    assertCurrent(actor);
    authorize(actor, 'platform.manage');
    const chat = (await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', id));
    if (!chat) return fail(404, 'channel_chat_not_found');
    return chat;
  }
  /**
   * Resolves which console conversation route `actor` can open for `chatId` without hitting 403:
   * - `'daily'`: `#/conversations/<id>`
   * - `'admin'`: `#/settings/feishu/conversations/<id>` (super-admin global debug fallback)
   * - `'none'`: no reachable conversation view for this actor
   */
  async conversationLinkTarget(actor: ActorContext, chatId: string): Promise<'daily' | 'admin' | 'none'> {
    const isPlatform = platformManager(actor);
    const chat = await channelGet(this.store,
      `SELECT h.*, c.enabled AS connection_enabled, c.owner_tenant, c.owner_tenants,
         c.provider AS c_provider, c.app_id AS c_app_id, c.installation_tenant AS c_installation_tenant
       FROM channel_chats h
       LEFT JOIN channel_connectors c ON c.id=h.connector_id
       WHERE h.id=?`,
      chatId,
    );
    if (!chat) return 'none';
    const activeVisible = chat.state === 'active'
      && Number(chat.connection_enabled) === 1
      && chat.c_provider === chat.provider
      && chat.c_app_id === chat.app_id
      && chat.c_installation_tenant === chat.installation_tenant
      && applicationVisible(this.store, actor.principal_id, chat);
    if (chat.chat_type === 'p2p') {
      if (activeVisible) {
        const owner = await channelGet(this.store, 'SELECT actor_id,actor_tenant FROM channel_personal_owners WHERE chat_id=? AND principal_id=?', chat.id, actor.principal_id);
        if (owner && this.employees.isActivePersonalIdentity(chat, actor.principal_id, { actor_id: String(owner.actor_id), actor_tenant: String(owner.actor_tenant) })) {
          return 'daily';
        }
      }
      return isPlatform ? 'admin' : 'none';
    }
    if (chat.chat_type === 'group') {
      if (activeVisible && this.employees.hasGroupBindingIdentity(chat, actor.principal_id)) {
        const membership = await this.employees.resolveGroupMembership(chat, actor.principal_id, { backoffMs: AUDIENCE_FAILURE_BACKOFF_MS });
        if (membership === 'member') return 'daily';
      }
      return isPlatform ? 'admin' : 'none';
    }
    return isPlatform ? 'admin' : 'none';
  }
  /** Ledger scopes for assistant execution and tools; console history uses whole-conversation authorization. */
  async visibleScopes(id:string,actor:ActorContext):Promise<string[]>{
    const binding=await this.serviceBindings.canView(actor,id);
    return [...await this.employees.visibleProjects(id,actor),...(binding?[bindingScope(binding.id)]:[])];
  }
  private async syncGuard(chat:Row):Promise<void>{
    // A bound group keeps importing history while its binding is enabled; before any binding the app's visible range decides.
    const binding=await this.serviceBindings.get(chat.id);
    if(binding){if(!binding.enabled)fail(403,'channel_service_binding_disabled');return;}
    await this.employees.guardSync(chat);
  }
  async personalReply(actor:ActorContext,message:Row):Promise<string>{
    const reply=await lastEvent(this.store,String(message.id),'reply'),error=await lastEvent(this.store,String(message.id),'error');
    const operations=await messageCommands(this.store,[String(message.conversation_id)],String(message.source_message));
    const receipts:string[]=[];
    for(const op of operations){
      const receipt=await this.management.service.read(actor,String(op.id)),target=receipt.target as Json;
      const project=await this.management.service.scope(actor,op.project_id),task=target.task_id?(await this.store.pg.sql`SELECT summary FROM tasks WHERE id=${String(target.task_id)} AND repository_id=${String(op.project_id)}`)[0]:null;
      receipts.push(`${project.full_name}${task?' · '+task.summary:''}：${commands[op.operation]?.description??op.operation}\n${managementStates[String(receipt.state)]??receipt.state}${(receipt.result as Json)?.error?'；'+managementFailure(String((receipt.result as Json).error)):''}`);
    }
    // A model's completion claim cannot override a pending, failed or uncertain receipt.
    const answer=reply&&!operations.some(op=>op.state!=='succeeded')?JSON.parse(String(reply.data)).text:'';
    return [...receipts,answer,error?managementFailure(JSON.parse(String(error.data)).error):''].filter(Boolean).join('\n\n')||managementStates[message.state]||'请求已记录，请在控制台查看进展。';
  }
  /** The guard view, read once before its first use (see `connectors`). */
  private sources(): Promise<void> {
    return this.sourcesLoaded ??= this.loadSources().catch(error => { this.sourcesLoaded = undefined; throw error; });
  }
  /** Reads the guard view; `seen` is its fingerprint, read before the rows (a change in between is read again next time). */
  private async loadSources(seen?: string): Promise<void> {
    const fingerprint = seen ?? String((await channelGet(this.store, `SELECT ${sourcesFingerprint} AS seen`))!.seen);
    // A credential another control plane rotated comes with a changed connection: the adapters' credentials follow it.
    const [connectors, inactive] = await Promise.all([channelAll(this.store, 'SELECT * FROM channel_connectors'),
      channelAll(this.store, "SELECT provider,app_id,installation_tenant,chat_id FROM channel_chats WHERE state<>'active'"),
      seen === undefined ? undefined : loadChannelCredentials(this.store)]);
    this.connectors = new Map(connectors.map(c => [String(c.id), c]));
    for (const c of connectors) this.serviceBindings.syncConnector(c);
    this.inactiveChats = new Set(inactive.map(row => chatKey(row)));
    this.sourcesSeen = fingerprint;
  }
  /** A tick that cannot probe (the previous one still runs) still follows the guard view, one read at a time. */
  private followSources(): Promise<void> {
    return this.sourcesFollowing ??= (async () => {
      await this.sources();
      const seen = String((await channelGet(this.store, `SELECT ${sourcesFingerprint} AS seen`))!.seen);
      if (seen !== this.sourcesSeen) await this.loadSources(seen);
    })().finally(() => { this.sourcesFollowing = undefined; });
  }
  /** Reads one connection, and the state of one chat, into the guard view: in one query. */
  private async readSource(connector: string, chat?: { provider: string; app_id: string; installation_tenant: string; chat_id: string }): Promise<void> {
    await this.sources();
    const found = (await channelGet(this.store, `SELECT c.*,(SELECT h.state FROM channel_chats h WHERE h.provider=? AND h.app_id=? AND h.installation_tenant=? AND h.chat_id=? LIMIT 1) AS chat_state
      FROM (SELECT 1) one LEFT JOIN channel_connectors c ON c.id=?`, chat?.provider ?? null, chat?.app_id ?? null, chat?.installation_tenant ?? null, chat?.chat_id ?? null, connector))!;
    const { chat_state: state, ...row } = found;
    if (row.id) { this.connectors.set(connector, row as Row); this.serviceBindings.syncConnector(row as Row); } else this.connectors.delete(connector);
    if (chat?.chat_id) { if (state && state !== 'active') this.inactiveChats.add(chatKey(chat)); else this.inactiveChats.delete(chatKey(chat)); }
  }
  /** `connector`, after reading the connection again. */
  async connectorNow(id: string): Promise<Row> { await this.readSource(id); return this.connector(id); }
  /** `source`, after reading its connection and chat again. */
  async sourceNow(e: ChannelEvent): Promise<Row> { await this.readSource(e.connector_id, e.chat_id ? e : undefined); return this.source(e); }
  /** An enabled connection, as the guard view holds it. */
  connector(id: string): Row {
    const c = this.connectors.get(id);
    if (!c?.enabled) return fail(403, 'channel_connector_inactive'); return c;
  }
  /** The event's connection is still the one it arrived through, and its chat is active, as the guard view holds them. */
  source(e: ChannelEvent): Row {
    const c = this.connector(e.connector_id);
    if (e.connector_revision !== c.revision) fail(403, 'channel_configuration_changed');
    if (c.provider !== e.provider || c.app_id !== e.app_id || c.installation_tenant !== e.installation_tenant) fail(403, 'channel_source_mismatch');
    if (e.chat_id && this.inactiveChats.has(chatKey(e))) fail(403, 'channel_chat_inactive');
    return c;
  }
  adapter(c: Row, guard?: () => void | Promise<void>): FeishuAdapter {
    const row = channelCredentialRows(this.store).find(credential => credential.id === c.credential_ref);
    if (!row) return fail(403, 'channel_credentials_revoked');
    return new FeishuAdapter(c, this.store.secrets.open(row.sealed, 'channel-credential:' + c.credential_ref), this.options.fetch, guard, () => registeredRedactor(this.store));
  }
  // A callback may reach this instance before the corresponding LISTEN notification.
  private async verifyConnector(c: Row, headers: IncomingHttpHeaders, body: Buffer): Promise<Json> {
    if (!channelCredentialRows(this.store).some(row => row.id === c.credential_ref)) {
      await credentialView(this.store).refresh('channels', [c.credential_ref]);
    }
    return this.adapter(c).verify(headers, body);
  }
  async receiveHTTP(id: string, headers: IncomingHttpHeaders, body: Buffer): Promise<Json> {
    await this.sources();
    // One store app has one callback URL. Its verified installation tenant selects an explicitly configured connector.
    const anchor = (await channelGet(this.store, "SELECT * FROM channel_connectors WHERE id=? AND provider='feishu'", id));
    if (!anchor) return fail(403, 'channel_connector_inactive');
    if (anchor.transport !== 'http') fail(403, 'channel_transport_mismatch');
    const data = await this.verifyConnector(anchor, headers, body);
    if (data.type === 'url_verification') return { challenge: text(data.challenge) };
    if ((data.event as Json)?.type === 'app_ticket') return this.appTicket(anchor, headers, body, data);
    const tenant = (data.header as Json)?.tenant_key ?? (data.event as Json)?.tenant_key;
    const c = anchor.application_type === 'saas' && tenant !== anchor.installation_tenant ?
      (await channelGet(this.store, "SELECT * FROM channel_connectors WHERE provider='feishu' AND app_id=? AND installation_tenant=? AND application_type='saas' AND transport='http'", anchor.app_id, String(tenant))) : anchor;
    if (!c) return fail(403, 'channel_source_mismatch');
    // Each selected installation must independently trust the same signed callback.
    if (c !== anchor) await this.verifyConnector(c, headers, body);
    return this.accept(c, data);
  }
  private async appTicket(anchor: Row, headers: IncomingHttpHeaders, body: Buffer, data: Json): Promise<Json> {
    if (anchor.application_type !== 'saas') fail(403, 'channel_app_ticket_forbidden');
    const event = object(data.event), ticket = text(event.app_ticket, 8192), eventId = text(data.uuid), timestamp = Number(data.ts) * 1000;
    if (!Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > 300_000) fail(400, 'channel_message_stale');
    let receipt: Json = { state: 'ignored' };
    await channelTransaction(this.store, async () => {
      for (const c of await channelAll(this.store, "SELECT * FROM channel_connectors WHERE provider='feishu' AND app_id=? AND application_type='saas' AND enabled=1 ORDER BY id FOR UPDATE", anchor.app_id)) {
        const credential = await channelGet(this.store, 'SELECT sealed FROM channel_credentials WHERE id=? FOR UPDATE', c.credential_ref);
        if (!credential) continue;
        const secret = this.store.secrets.open(credential.sealed, 'channel-credential:' + c.credential_ref);
        try { new FeishuAdapter(c, secret, this.options.fetch, undefined, () => registeredRedactor(this.store)).verify(headers, body); }
        catch { continue; }
        const previous = await channelGet(this.store, 'SELECT id FROM channel_inbox WHERE connector_id=? AND event_id=?', c.id, eventId);
        if (previous) { receipt = { operation_id: previous.id, state: 'completed', duplicate: true }; continue; }
        if (Number(secret.app_ticket_time ?? 0) < timestamp) await channelRun(this.store, 'UPDATE channel_credentials SET sealed=? WHERE id=?',
          this.store.secrets.seal({ ...secret, app_ticket: ticket, app_ticket_time: timestamp }, 'channel-credential:' + c.credential_ref), c.credential_ref);
        const id = randomId();
        await channelRun(this.store, "INSERT OR IGNORE INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,created_at) VALUES(?,?,?,?,?,'completed',?)", id, c.id, eventId, 'app_ticket:' + eventId,
          this.store.secrets.seal({ kind: 'app_ticket' }, 'channel-event:' + id), Date.now());
        await channelRun(this.store, 'UPDATE channel_connectors SET last_received_at=?,last_error=NULL WHERE id=?', Date.now(), c.id);
        receipt = { operation_id: id, state: 'completed' };
      }
    });
    return receipt;
  }
  // Only the authenticated official SDK calls this method. There is no HTTP route for SDK input.
  async receiveLongConnection(id: string, envelope: Json): Promise<Json> {
    try {
      const c = await this.connectorNow(id);
      if (c.transport !== 'websocket' || c.application_type !== 'enterprise') fail(403, 'channel_transport_mismatch');
      return await this.accept(c, envelope);
    } catch (error) {
      // The SDK only answers Feishu with a failure, so the event would leave no trace here (#1399).
      await this.longConnectionFailed(id, envelope, error);
      throw error;
    }
  }
  /**
   * The durable trace of a long-connection event that failed before or while it was accepted (#1399): a failed inbox row with
   * the event's identifiers and error code but none of its content, under a key of its own so a redelivery or a catch-up of the
   * same message still goes through. The event's chat, if known, syncs its recent history to find what was lost.
   */
  private async longConnectionFailed(id: string, envelope: Json, error: unknown): Promise<void> {
    const code = errorCode(error), header = field(envelope, 'header'), event = field(envelope, 'event'), message = field(event, 'message');
    const type = label(field(header, 'event_type') ?? field(event, 'type')) || 'unknown', eventId = label(field(header, 'event_id') ?? field(envelope, 'uuid'));
    const messageId = label(field(message, 'message_id')), chatId = label(field(message, 'chat_id') ?? field(event, 'chat_id') ?? field(field(event, 'context'), 'open_chat_id'));
    console.warn(`[channels] long-connection event ${type} failed on connector ${id}: ${code}${eventId ? ' (event ' + eventId + ')' : ''}${messageId ? ' (message ' + messageId + ')' : ''}`);
    try {
      const connector = (await channelGet(this.store, 'SELECT * FROM channel_connectors WHERE id=?', id));
      const chat = connector && chatId ? (await channelGet(this.store, "SELECT id FROM channel_chats WHERE app_id=? AND installation_tenant=? AND chat_id=? AND state='active'",
        connector.app_id, connector.installation_tenant, chatId)) : undefined;
      const row = randomId(), key = 'failed:' + (eventId || row);
      await channelTransaction(this.store, async () => {
        if (!(await channelRun(this.store, "INSERT OR IGNORE INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,error,chat_ref,created_at) VALUES(?,?,?,?,?,'failed',?,?,?)",
          row, id, key, key, this.store.secrets.seal({ kind: 'failed', event_type: type, event_id: eventId, message_id: messageId, chat_id: chatId }, 'channel-event:' + row),
          code, chat?.id ?? null, Date.now())).changes) await channelRun(this.store, 'UPDATE channel_inbox SET error=? WHERE connector_id=? AND dedup_key=?', code, id, key);
        if (connector) await channelRun(this.store, 'UPDATE channel_connectors SET last_error=? WHERE id=?', code, id);
      });
      if (chat) await this.catchUp(Date.now(), chat.id);
    } catch (failure) { console.error(`[channels] could not record the failed long-connection event on connector ${id}: ${errorCode(failure)}`); }
  }
  private async findInboxDuplicate(connectorId: string, eventId: string, dedupKey: string): Promise<Row | undefined> {
    return await channelGet(this.store, 'SELECT id,state FROM channel_inbox WHERE connector_id=? AND event_id=?', connectorId, eventId)
      ?? await channelGet(this.store, 'SELECT id,state FROM channel_inbox WHERE connector_id=? AND dedup_key=?', connectorId, dedupKey);
  }
  /**
   * One short transaction per event. The inbox keys (connector and Feishu event id, connector and message) decide
   * duplicates: a redelivery racing the first delivery waits for it on the key and then inserts nothing.
   */
  private async accept(c: Row, data: Json): Promise<Json> {
    const event = this.adapter(c).normalize(data);
    if (!event) return { state: 'ignored' };
    if (event.kind === 'card' && event.card_action?.card_id && event.card_action?.act) {
      return await this.handleCardAction(c, event);
    }
    const dedupKey = event.kind === 'message' ? 'message:' + event.message_id : event.kind + ':' + event.event_id;
    const previous = await this.findInboxDuplicate(String(c.id), event.event_id, dedupKey);
    if (previous) return { operation_id: previous.id, state: previous.state, duplicate: true };
    if (!c.enabled) fail(403, 'channel_connector_inactive');
    // Reading is independent of speaking. A delayed message still belongs in the local ledger.
    const participation=event.chat_type==='group'?(await channelGet(this.store, `SELECT b.participation FROM channel_service_bindings b JOIN channel_chats h ON h.id=b.chat_id WHERE h.provider=? AND h.app_id=? AND h.installation_tenant=? AND h.chat_id=? AND b.enabled=1`,
      event.provider,event.app_id,event.installation_tenant,event.chat_id))?.participation as string|undefined:undefined;
    const ambient=participation==='all'||participation==='questions'&&asksForHelp(event.content);
    const actionable = event.kind !== 'message' || (event.addressed||ambient) && event.sender_type === 'user' && Math.abs(Date.now() - event.created_at) <= replyWindow;
    // The processing indicator acknowledges a call: a private message, or a group message that @-mentions the bot, in every
    // working mode. A group message without an @ never gets one, even when the assistant follows every message or every
    // question or takes the message into a running turn, so the bot never marks people's conversation.
    const indicates = event.kind === 'message' && actionable && (event.chat_type !== 'group' || !!event.addressed);
    const id = randomId(); let state = actionable ? 'queued' : 'completed', merged: Row | undefined, duplicate: Row | undefined, accepted: Row | undefined;
    const cancelSummaryChats: string[] = [];
    await channelTransaction(this.store, async () => {
      if (!(await channelRun(this.store, 'INSERT OR IGNORE INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,created_at) VALUES(?,?,?,?,?,?,?)',
        id, c.id, event.event_id, dedupKey, this.store.secrets.seal(event, 'channel-event:' + id), state, Date.now())).changes) {
        duplicate = await this.findInboxDuplicate(String(c.id), event.event_id, dedupKey); return;
      }
      const chat=await this.ledger.accept(event);
      if(chat){
        await channelRun(this.store, 'UPDATE channel_inbox SET chat_ref=? WHERE id=?',chat.id,id);
        accepted=chat;
        if (['bot_removed', 'chat_archived'].includes(event.kind)) cancelSummaryChats.push(String(chat.id));
      }
      // A merged message keeps its indicator until the turn's final answer is delivered (see ChannelReactions.wanted).
      if (indicates)
        await channelRun(this.store, "INSERT INTO channel_reactions(source_event,state) VALUES(?,'pending')", id);
      if (['audience_changed', 'bot_removed', 'chat_archived', 'uninstalled'].includes(event.kind)) {
        for (const chat of await channelAll(this.store, `SELECT id FROM channel_chats WHERE provider=? AND app_id=? AND installation_tenant=? ${event.chat_id ? 'AND chat_id=?' : ''}`,
          event.provider, event.app_id, event.installation_tenant, ...(event.chat_id ? [event.chat_id] : []))) { await this.employees.invalidate(chat.id, event.kind); await this.members.stale(chat.id); }
      }
      await channelRun(this.store, 'UPDATE channel_connectors SET last_received_at=?,last_error=NULL WHERE id=?', Date.now(), c.id);
      // Revocation and audience invalidation are cheap security facts, applied before acknowledgement.
      if (event.kind === 'uninstalled') {
        for (const row of await channelAll(this.store, 'SELECT id FROM channel_chats WHERE connector_id=?', c.id)) cancelSummaryChats.push(String(row.id));
        await channelRun(this.store, 'UPDATE channel_connectors SET enabled=0,revision=revision+1 WHERE id=?', c.id);
        await channelSourcesChanged(this.store);
        await channelRun(this.store, 'UPDATE channel_chats SET context_revision=context_revision+1 WHERE connector_id=?', c.id);
        await channelRun(this.store, "UPDATE channel_sync_jobs SET state='paused',lease_token=NULL,lease_until=0,last_error='app_uninstalled' WHERE chat_id IN (SELECT id FROM channel_chats WHERE connector_id=?)", c.id);
        await clearConnectorTopicSummaries(this.store, c.id);
        await this.members.forgetConnector(c.id);
      }
    });
    if (duplicate) return { operation_id: duplicate.id, state: duplicate.state, duplicate: true };
    // An event that changed the connection or a chat's state is in the guard view before it is acknowledged.
    if (event.kind !== 'message') await this.readSource(String(c.id), event.chat_id ? event : undefined);
    // A running turn of the chat takes the message in once it is committed; otherwise a tick starts a turn for it.
    const row = accepted && assistantMessage(event) ? (await channelGet(this.store, 'SELECT * FROM channel_inbox WHERE id=?', id)) : undefined;
    if (row && await this.turnMessages.mergeRecorded(accepted!.id, row, !!actionable)) { state = 'merged'; merged = accepted; }
    for (const chatId of new Set(cancelSummaryChats)) this.topicSummaries.cancelChat(chatId);
    // The merged sender's name is looked up in the background, ready for the turn's next model step.
    if (merged) void this.members.resolve(merged, [{ id: event.actor_id, tenant: event.actor_tenant }], 0);
    return { operation_id: id, state };
  }
  async actor(e: ChannelEvent): Promise<ActorContext> {
    const c = await this.sourceNow(e);
    // The connection supplies only a verified identity; projects are chosen per request by the management assistant.
    const actor = await this.bindings.identities.resolveExternalActor(this.bindings.credential(e), null, undefined, () => { this.source(e); });
    // An organization or multi-organization app carries its users' authority only inside its allowlisted organizations (#424, #293).
    const tenants = applicationTenants(c);
    return tenants.length ? confineActor(actor, tenants) : actor;
  }
  /**
   * Feishu turns decide on the stored grants, as console writes do (#708). Before a private-chat turn, a group turn or a chat
   * timer resolves authority, each principal it runs on whose GitHub proof lapsed is checked once, joining a check already in
   * flight (#846). Resolves when those checks end. A principal checked here within the last minute is not checked again for
   * every message: a failing GitHub must not slow each one.
   */
  async renewal(principals: Iterable<string>, options?: { confined?: boolean }): Promise<void> { await (await this.startRenewal(principals, options))?.done; }
  /** Starts the checks `renewal` waits for; resolves to their end once started, or undefined when none is needed. */
  private async startRenewal(principals: Iterable<string>, options?: { confined?: boolean }): Promise<{ done: Promise<void> } | undefined> {
    const github = this.options.github?.(), now = Date.now(), waits: Promise<void>[] = [];
    if (!github) return;
    for (const [principal, at] of this.renewed) if (now - at >= renewalPause) this.renewed.delete(principal);
    for (const principal of new Set(principals)) {
      // Asked again after the lapse check: another message may have started the same check meanwhile.
      if (!this.renewals.has(principal) && !this.renewed.has(principal) && await github.lapsed(principal, options) && !this.renewals.has(principal))
        this.renewals.set(principal, github.renewIfLapsed(principal, options).then(() => {}, () => {})
          .finally(() => { this.renewals.delete(principal); this.renewed.set(principal, Date.now()); }));
      const work = this.renewals.get(principal);
      if (work) waits.push(work);
    }
    return waits.length ? { done: Promise.all(waits).then(() => {}) } : undefined;
  }
  /** Reconciles one principal's GitHub-derived grants from the warm local member cache when available. */
  async syncPrincipalFromCache(principal: string): Promise<void> {
    await this.options.github?.()?.syncPrincipalFromCache?.(principal);
  }
  /** Whether a principal's GitHub proof needs renewal before relying on derived grants. */
  async proofLapsed(principal: string, options?: { confined?: boolean }): Promise<boolean> {
    return Boolean(await this.options.github?.()?.lapsed(principal, options));
  }
  /** A private chat's owner, with the authority the chat's app lets them use (see actor), for work without a live message. */
  personalActor(principal: string, chat: Row, channel: ActorContext['channel']): ActorContext {
    const actor = resolvePrincipalActor(this.store, principal, null, undefined, channel), tenants = this.applicationTenants(chat);
    return tenants.length ? confineActor(actor, tenants) : actor;
  }
  /** The GitHub organizations a chat's app is limited to (sorted), or [] for a platform-wide app. */
  applicationTenants(chat: Row): string[] {
    const connector = (chat.connector && typeof chat.connector === 'object' ? chat.connector as Row : undefined)
      ?? this.connectors.get(String(chat.connector_id));
    return applicationTenants(connector);
  }
  /** Single-organization convenience accessor (returns '' for platform-wide or multi-org apps). */
  applicationTenant(chat: Row): string {
    const tenants = this.applicationTenants(chat);
    return tenants.length === 1 ? tenants[0]! : '';
  }
  /** A restricted app carries only its allowlisted organizations' projects, to a private chat as to a group (#424, #293). */
  assertApplicationProject(chat: Row, project: string): void {
    const tenants = this.applicationTenants(chat);
    const projectTenant = this.store.directory.project(project)?.tenant_id;
    if (tenants.length && (!projectTenant || !tenants.includes(projectTenant))) fail(403, 'channel_application_scope_forbidden');
  }
  /** The management conversation scope of a private chat: platform, tenant:<id>, or tenants:<digest> for multi-org confinement. */
  personalScope(actor: ActorContext): string {
    const tenants = confinedTenants(actor);
    if (!tenants || !tenants.length) return 'platform';
    return tenants.length === 1 ? 'tenant:' + tenants[0]! : multiTenantScope(tenants);
  }
  /** The bound user's personal management session in a private chat. */
  private async session(actor: ActorContext, e: ChannelEvent): Promise<Row> {
    const keys = [e.connector_id, e.installation_tenant, e.actor_tenant, e.actor_id, e.chat_id, '', '', actor.principal_id];
    const row = (await channelGet(this.store, `SELECT * FROM channel_sessions WHERE connector_id=? AND installation_tenant=? AND actor_tenant=? AND actor_id=? AND chat_id=? AND thread_id=? AND project_id=? AND principal_id=?`, ...keys));
    if (row) return row;
    const conversation = ((await this.management.create(actor, { scope: this.personalScope(actor) })).conversation as Json).id, id = randomId();
    await channelRun(this.store, 'INSERT INTO channel_sessions(id,connector_id,installation_tenant,actor_tenant,actor_id,chat_id,thread_id,project_id,principal_id,conversation_id) VALUES(?,?,?,?,?,?,?,?,?,?)', id, ...keys, String(conversation));
    await channelRun(this.store, 'UPDATE channel_sessions SET context_revision=(SELECT context_revision FROM channel_chats WHERE connector_id=? AND chat_id=?),connector_revision=? WHERE id=?',e.connector_id,e.chat_id,e.connector_revision,id);
    return (await channelGet(this.store, 'SELECT * FROM channel_sessions WHERE id=?', id))!;
  }
  private url(): string { return (this.options.origin ?? '') + '/#/management'; }
  /** A send-only source for a chat through its app's current connection: no message and no speaker. */
  chatEvent(chat: Row): ChannelEvent {
    const c = this.connector(chat.connector_id);
    return { provider: 'feishu', connector_id: c.id, connector_revision: c.revision, app_id: chat.app_id, installation_tenant: chat.installation_tenant, actor_tenant: '', actor_id: '',
      chat_id: chat.chat_id, chat_type: chat.chat_type, message_id: '', event_id: '', thread_id: '', created_at: Date.now(), kind: 'message', content: '' };
  }
  /** Queues a card to a chat once per key; the protection is checked again right before sending. */
  async post(chat: Row, message: string, key: string, source: string, protection: Json, replyTarget?: ResolvedReplyTarget): Promise<string> {
    await this.readSource(String(chat.connector_id));
    return this.queue(this.chatEvent(chat), card(message), key, source, protection, false, false, undefined, [], replyTarget);
  }
  /**
   * Queues a project delivery weekly report (#42 4b) with its stable per-period idempotency key. A failed delivery
   * for the same period is replaced on an explicit retry; an already sent or in-flight one is reused, never duplicated.
   */
  async postWeeklyReport(chat: Row, message: string, key: string, source: string, protection: Json): Promise<{ id: string; already_sent: boolean }> {
    const existing = await channelGet(this.store, 'SELECT id,state FROM channel_outbox WHERE idempotency_key=?', key);
    if (existing) {
      if (existing.state === 'sent') return { id: String(existing.id), already_sent: true };
      if (existing.state !== 'failed') return { id: String(existing.id), already_sent: false };
      await channelRun(this.store, 'DELETE FROM channel_outbox WHERE id=? AND state=?', existing.id, 'failed');
    }
    const id = await this.post(chat, message, key, source, protection);
    return { id, already_sent: false };
  }
  personalCardFence(chat: Row, principalId: string): string {
    return digest(JSON.stringify(['personal-card', chat.id, principalId, revision(this.store, principalId), chat.context_revision]));
  }
  private async prepareRichCard(chat: Row, staged: StagedFeishuCard, owner: { kind: 'personal' | 'group'; id: string; fence: string }, options?: { footerNote?: string; consoleUrl?: string }): Promise<{ content: Json; card_id?: string; fallback_text: string }> {
    if (staged.interactive) {
      const created = await this.cards.create({
        connector_id: chat.connector_id, chat_id: chat.id, chat_type: chat.chat_type as 'p2p' | 'group',
        owner_kind: owner.kind, owner_id: owner.id, fence: owner.fence,
        spec: staged.spec, state: staged.state, footer_note: options?.footerNote, console_url: options?.consoleUrl,
      });
      return { content: created.rendered, card_id: created.id, fallback_text: staged.fallback_text || created.summary };
    }
    const rendered = renderFeishuCard(staged.spec, staged.state, '', { footerNote: options?.footerNote, consoleUrl: options?.consoleUrl });
    return { content: rendered.card, fallback_text: staged.fallback_text || rendered.summary };
  }
  /** Queues a rich Feishu Card JSON 2.0 (static or interactive) to a chat once per key. */
  async postCard(chat: Row, staged: StagedFeishuCard, key: string, source: string, protection: Json, owner: { kind: 'personal' | 'group'; id: string; fence: string }, options?: { footerNote?: string; consoleUrl?: string; replyTarget?: ResolvedReplyTarget }): Promise<string> {
    await this.readSource(String(chat.connector_id));
    return this.queueRichCard(this.chatEvent(chat), chat, staged, key, source, protection, owner, options);
  }
  /** Sends a platform-managed interactive Card JSON 2.0 directly to a Feishu chat (e.g. merge/script confirmation). */
  async deliverDirectCard(chat: Row, card: Json, idempotencyKey: string): Promise<void> {
    const c = await channelGet(this.store, 'SELECT * FROM channel_connectors WHERE id=? AND enabled=1', chat.connector_id);
    if (!c) return fail(409, 'channel_connector_inactive');
    const adapter = await this.adapter(c);
    await adapter.send({
      receive_id: String(chat.chat_id),
      receive_id_type: 'chat_id',
      content: card,
      message_type: 'interactive',
    }, idempotencyKey);
  }
  private async queueRichCard(e: ChannelEvent, chat: Row, staged: StagedFeishuCard, key: string, source: string, protection: Json, owner: { kind: 'personal' | 'group'; id: string; fence: string }, options?: { resources?: string[]; replyTarget?: ResolvedReplyTarget; footerNote?: string; consoleUrl?: string }): Promise<string> {
    const previous = await channelGet(this.store, 'SELECT id FROM channel_outbox WHERE idempotency_key=?', key);
    if (previous) return previous.id;
    const prepared = await this.prepareRichCard(chat, staged, owner, { footerNote: options?.footerNote, consoleUrl: options?.consoleUrl });
    return this.queue(e, prepared.content, key, source, protection, false, false, undefined, options?.resources ?? [], options?.replyTarget,
      { rich_card: true, ...(prepared.card_id ? { card_id: prepared.card_id } : {}), card_fallback: prepared.fallback_text });
  }
  private async guardInteractiveCard(cardRow: Row, chat: Row, actor?: { actor_id: string; actor_tenant: string }): Promise<void> {
    if (chat.state !== 'active') fail(403, 'channel_chat_inactive');
    if (Date.now() > Number(cardRow.expires_at)) fail(409, 'channel_card_expired');
    if (cardRow.owner_kind === 'personal') {
      const owner = await this.schedules.owner(chat, String(cardRow.owner_id));
      if (actor && (owner.actor_id !== actor.actor_id || owner.actor_tenant !== actor.actor_tenant)) fail(403, 'channel_card_actor_forbidden');
      if (this.personalCardFence(chat, String(cardRow.owner_id)) !== cardRow.fence) fail(409, 'conversation_source_changed');
      return;
    }
    const binding = await this.serviceBindings.active(chat.id);
    if (!binding || binding.id !== cardRow.owner_id) return fail(409, 'conversation_source_changed');
    await this.serviceBindings.assertUsable(binding);
    if (await this.serviceBindings.fence(chat.id) !== cardRow.fence) fail(409, 'conversation_source_changed');
  }
  private async handleCardAction(c: Row, event: ChannelEvent): Promise<Json> {
    if (!c.enabled) fail(403, 'channel_connector_inactive');
    const action = event.card_action!;
    if (action.card_id?.startsWith('binding:') && action.act === 'unlink') {
      return await this.handleBindingUnlinkCardAction(c, event, action.card_id.slice('binding:'.length));
    }
    if (action.card_id?.startsWith('pmerge:') && action.act === 'confirm') {
      const previous = await this.findInboxDuplicate(String(c.id), event.event_id, 'card:' + event.event_id);
      if (previous) return { toast: { type: 'info', content: '操作已处理' } };
      const ticketId = action.card_id.slice('pmerge:'.length);
      const outcome = await handlePersonalMergeCardCallback(this.store, c, event, ticketId, {
        githubUrl: this.options.githubUrl,
        consoleOrigin: this.options.origin ?? null,
      });
      const id = randomId();
      await channelRun(this.store, "INSERT OR IGNORE INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,created_at) VALUES(?,?,?,?,?,'completed',?)",
        id, c.id, event.event_id, 'card:' + event.event_id, this.store.secrets.seal(event, 'channel-event:' + id), Date.now());
      await channelRun(this.store, 'UPDATE channel_connectors SET last_received_at=?,last_error=NULL WHERE id=?', Date.now(), c.id);
      return outcome;
    }
    if (action.card_id?.startsWith(SCRIPT_PROPOSAL_CARD_PREFIX) && (action.act === 'apply' || action.act === 'dismiss')) {
      const previous = await this.findInboxDuplicate(String(c.id), event.event_id, 'card:' + event.event_id);
      if (previous) return { toast: { type: 'info', content: '操作已处理' } };
      const proposalId = action.card_id.slice(SCRIPT_PROPOSAL_CARD_PREFIX.length);
      const outcome = await handleEventScriptProposalCardCallback(this, c, event, proposalId, action.act, this.options.clock?.() ?? Date.now());
      const id = randomId();
      await channelRun(this.store, "INSERT OR IGNORE INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,created_at) VALUES(?,?,?,?,?,'completed',?)",
        id, c.id, event.event_id, 'card:' + event.event_id, this.store.secrets.seal(event, 'channel-event:' + id), Date.now());
      await channelRun(this.store, 'UPDATE channel_connectors SET last_received_at=?,last_error=NULL WHERE id=?', Date.now(), c.id);
      return outcome;
    }
    const cardRow = await this.cards.get(action.card_id!, c.id);
    const toast = (type: 'info' | 'success' | 'warning' | 'error', content: string) => ({ toast: { type, content } });
    const previous = await this.findInboxDuplicate(String(c.id), event.event_id, 'card:' + event.event_id);
    if (previous) {
      // Idempotent retry recovery: if Feishu retried a view/page/filter callback because the initial synchronous
      // response timed out or dropped, re-return the currently persisted card state without advancing state again.
      if (cardRow && !action.act!.startsWith('a:')) {
        const chat = (await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', cardRow.chat_id));
        if (chat && chat.chat_id === event.chat_id && chat.app_id === event.app_id && chat.installation_tenant === event.installation_tenant
          && (!cardRow.remote_message_id || cardRow.remote_message_id === event.message_id)) {
          try {
            await this.guardInteractiveCard(cardRow, chat, { actor_id: event.actor_id, actor_tenant: event.actor_tenant });
            const { spec, footer_note, console_url } = this.cards.openSpec(cardRow);
            const { card: currentCard } = renderFeishuCard(spec, JSON.parse(cardRow.state), cardRow.id, { footerNote: footer_note, consoleUrl: console_url });
            const safeCard = publicContent(currentCard, registeredRedactor(this.store)) as Json;
            return { ...toast('info', '操作已处理'), card: { type: 'raw', data: safeCard } };
          } catch { /* Fall back to plain toast if card/chat/fence is no longer valid. */ }
        }
      }
      return toast('info', '操作已处理');
    }
    const recordIgnored = async () => {
      const id = randomId();
      await channelRun(this.store, "INSERT OR IGNORE INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,created_at) VALUES(?,?,?,?,?,'completed',?)",
        id, c.id, event.event_id, 'card:' + event.event_id, this.store.secrets.seal(event, 'channel-event:' + id), Date.now());
      await channelRun(this.store, 'UPDATE channel_connectors SET last_received_at=?,last_error=NULL WHERE id=?', Date.now(), c.id);
    };
    if (!cardRow) { await recordIgnored(); return toast('warning', '卡片已失效，无法更新'); }
    const chat = (await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', cardRow.chat_id));
    if (!chat || chat.chat_id !== event.chat_id || chat.app_id !== event.app_id || chat.installation_tenant !== event.installation_tenant) {
      await recordIgnored(); return toast('warning', '卡片会话不匹配');
    }
    if (cardRow.remote_message_id && cardRow.remote_message_id !== event.message_id) {
      await recordIgnored(); return toast('warning', '卡片消息不匹配');
    }
    try {
      await this.guardInteractiveCard(cardRow, chat, { actor_id: event.actor_id, actor_tenant: event.actor_tenant });
    } catch (error) {
      await recordIgnored();
      const code = errorCode(error);
      if (code === 'channel_card_expired') return toast('warning', '卡片已超过 14 天可更新期限');
      if (code === 'channel_card_actor_forbidden') return toast('error', '无权操作他人的私聊卡片');
      return toast('error', '权限或会话状态已变化，旧卡片已失效');
    }
    let opened: { spec: any; footer_note?: string; console_url?: string };
    try {
      opened = this.cards.openSpec(cardRow);
    } catch {
      await recordIgnored();
      return toast('warning', '卡片数据已失效，无法更新');
    }
    const { spec, footer_note, console_url } = opened;
    const currentState = JSON.parse(cardRow.state);
    if (action.act === 'receipt' && (action.tag !== 'button' || !cardRow.remote_message_id || action.option !== undefined)) {
      await recordIgnored();
      return toast('warning', '回执未绑定有效的卡片消息');
    }
    const outcome = applyInteractiveCardAction(spec, currentState, cardRow.id, action.act!, action.option);
    if (outcome.kind === 'invalid') { await recordIgnored(); return toast('warning', outcome.toast); }
    if (outcome.kind === 'update') {
      const { card: nextCard } = renderFeishuCard(spec, outcome.nextState, cardRow.id, { footerNote: footer_note, consoleUrl: console_url });
      const safeCard = publicContent(nextCard, registeredRedactor(this.store)) as Json;
      let updated = false;
      await channelTransaction(this.store, async () => {
        const nextRev = await this.cards.saveState(cardRow.id, Number(cardRow.revision), outcome.nextState);
        if (!nextRev) return;
        const now = Date.now(), inboxId = randomId();
        await channelRun(this.store, "INSERT INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,chat_ref,created_at) VALUES(?,?,?,?,?,'completed',?,?)",
          inboxId, c.id, event.event_id, 'card:' + event.event_id, this.store.secrets.seal(event, 'channel-event:' + inboxId), chat.id, now);
        await channelRun(this.store, 'UPDATE channel_connectors SET last_received_at=?,last_error=NULL WHERE id=?', now, c.id);
        if (action.act === 'receipt') {
          // A receipt belongs to the shared card, never to the card creator or a project approver.
          const actor = digest(JSON.stringify([c.id, event.actor_tenant, event.actor_id]));
          this.store.audit('feishu:' + actor, 'channel.card.received', cardRow.id);
        }
        // Keep the local message ledger synchronized immediately alongside the synchronous callback card response.
        if (event.message_id && await channelGet(this.store, 'SELECT 1 FROM channel_messages WHERE chat_id=? AND message_id=?', chat.id, event.message_id)) {
          await this.ledger.merge(chat, { message_id: event.message_id, sender_id: c.bot_open_id, sender_tenant: c.installation_tenant, sender_type: 'app',
            message_type: 'interactive', content: cardText(safeCard), raw_content: JSON.stringify(safeCard),
            created_at: now, updated_at: now, parent_id: '', root_id: '', thread_id: '', deleted: false }, 'live');
        }
        updated = true;
      });
      // Return the updated Card JSON 2.0 directly in the card.action.trigger callback response for instant rendering
      // instead of waiting on outbox polling, tenant token exchange and an extra PATCH round-trip.
      return updated
        ? { toast: { type: 'info', content: outcome.toast }, card: { type: 'raw', data: safeCard } }
        : toast('info', '卡片正在更新，请稍候');
    }
    // Follow-up action: enter the standard inbound message pipeline attributed to the clicking user.
    const now = Date.now();
    const cardMsg = event.message_id ? (await channelGet(this.store, 'SELECT root_id, thread_id FROM channel_messages WHERE chat_id=? AND message_id=?', chat.id, event.message_id)) : undefined;
    const synthetic: ChannelEvent = {
      provider: 'feishu', connector_id: c.id, connector_revision: c.revision,
      app_id: c.app_id, installation_tenant: c.installation_tenant,
      actor_tenant: event.actor_tenant, actor_id: event.actor_id,
      chat_id: chat.chat_id, chat_type: chat.chat_type as 'p2p' | 'group',
      message_id: 'card-act-' + event.event_id, event_id: event.event_id,
      thread_id: String(cardMsg?.thread_id ?? ''), parent_id: event.message_id, root_id: String(cardMsg?.root_id || (cardMsg?.thread_id ? event.message_id : '')),
      created_at: now, updated_at: now, received_at: now,
      kind: 'message', message_type: 'text', sender_type: 'user', addressed: true,
      content: `[卡片操作：${outcome.label}] ${outcome.prompt}`, command_text: `[卡片操作：${outcome.label}] ${outcome.prompt}`,
      raw_content: JSON.stringify({ text: `[卡片操作：${outcome.label}] ${outcome.prompt}`, card_id: cardRow.id, card_message_id: event.message_id }),
      mentions: chat.chat_type === 'group' ? [{ key: '@_card', actor_id: c.bot_open_id, name: c.app_name || '', is_self: true }] : [],
    };
    const inboxId = randomId();
    const accepted = await channelTransaction(this.store, async () => {
      // A redelivered click that raced the first one finds its row on the inbox key and starts nothing.
      if (!(await channelRun(this.store, "INSERT OR IGNORE INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,chat_ref,created_at) VALUES(?,?,?,?,?,'queued',?,?)",
        inboxId, c.id, event.event_id, 'card:' + event.event_id, this.store.secrets.seal(synthetic, 'channel-event:' + inboxId), chat.id, now)).changes) return false;
      await this.ledger.accept(synthetic);
      await channelRun(this.store, 'UPDATE channel_connectors SET last_received_at=?,last_error=NULL WHERE id=?', now, c.id);
      return true;
    });
    if (!accepted) return toast('info', '操作已处理');
    void this.tick();
    return toast('success', `已发起：${outcome.label}`);
  }
  private async handleBindingUnlinkCardAction(c: Row, event: ChannelEvent, identityId: string): Promise<Json> {
    const toast = (type: 'info' | 'success' | 'warning' | 'error', content: string) => ({ toast: { type, content } });
    const unlinkedCard = unlinkedReceiptCard({ ...bindingApp(c), bindUrl: this.bindConsoleUrl(String(c.id)) });
    const p2pEvent: ChannelEvent = {
      ...event,
      connector_id: String(c.id),
      connector_revision: Number(c.revision),
      app_id: String(c.app_id),
      installation_tenant: String(c.installation_tenant),
      chat_type: 'p2p',
      kind: 'message',
    };
    const subject = externalSubject(p2pEvent);
    const sameSubject = (row: { provider: string; host: string; connector: string; external_tenant: string; external_actor: string } | undefined) =>
      !!row && row.provider === subject.provider && row.host === subject.host && row.connector === subject.connector
      && row.external_tenant === subject.external_tenant && row.external_actor === subject.external_actor;
    const previous = await this.findInboxDuplicate(String(c.id), event.event_id, 'card:' + event.event_id);
    if (previous) {
      const existing = this.store.directory.identity(identityId);
      if (sameSubject(existing) && existing!.status !== 'active') {
        return { ...toast('info', '操作已处理'), card: { type: 'raw', data: unlinkedCard } };
      }
      return toast('info', '操作已处理');
    }
    const record = async (chatRef: string | null = null) => {
      const id = randomId();
      await channelRun(this.store, "INSERT OR IGNORE INTO channel_inbox(id,connector_id,event_id,dedup_key,payload,state,chat_ref,created_at) VALUES(?,?,?,?,?,'completed',?,?)",
        id, c.id, event.event_id, 'card:' + event.event_id, this.store.secrets.seal(event, 'channel-event:' + id), chatRef, Date.now());
      await channelRun(this.store, 'UPDATE channel_connectors SET last_received_at=?,last_error=NULL WHERE id=?', Date.now(), c.id);
    };
    const chat = await channelGet(this.store, 'SELECT * FROM channel_chats WHERE provider=? AND app_id=? AND installation_tenant=? AND chat_id=?',
      'feishu', c.app_id, c.installation_tenant, event.chat_id);
    if (!chat || chat.chat_type !== 'p2p' || chat.state !== 'active') {
      await record(chat?.id ?? null);
      return toast('error', '仅支持在原私聊中解除绑定');
    }
    const identity = this.store.directory.identity(identityId);
    if (!sameSubject(identity)) {
      await record(String(chat.id));
      return toast('error', '无权操作他人的绑定卡片');
    }
    if (identity!.status !== 'active' || (identity!.expires_at !== null && identity!.expires_at <= this.clock())) {
      await record(String(chat.id));
      return { ...toast('info', '当前飞书账号已解除绑定'), card: { type: 'raw', data: unlinkedCard } };
    }
    try {
      await this.bindings.unlink(p2pEvent);
    } catch (error) {
      await record(String(chat.id));
      const code = errorCode(error);
      if (code === 'external_binding_required') return { ...toast('info', '当前飞书账号已解除绑定'), card: { type: 'raw', data: unlinkedCard } };
      return toast('error', managementFailure(code));
    }
    await record(String(chat.id));
    return { ...toast('success', '已解除飞书绑定'), card: { type: 'raw', data: unlinkedCard } };
  }
  private bindConsoleUrl(connectorId: string): string {
    if (!this.options.origin) return '';
    return `${this.options.origin.replace(/\/+$/, '')}/#/identity/feishu?bind=${encodeURIComponent(connectorId)}`;
  }
  private async accountDisplayName(principalId: string): Promise<string> {
    const proof = await githubProof(this.store, principalId);
    if (proof?.login) return '@' + proof.login;
    const user = this.store.directory.user(principalId);
    if (user?.username && !user.username.startsWith('github:')) return user.username;
    return '当前平台账户';
  }
  private queueBindingCard(e: ChannelEvent, key: string, source: string, { payload, fallbackText }: BindingCard): Promise<string> {
    if (!payload) return this.queue(e, card(fallbackText), key, source);
    return this.queue(e, payload, key, source, undefined, false, false, undefined, [], undefined, { rich_card: true, card_fallback: fallbackText });
  }
  private async queueBindingPrompt(e: ChannelEvent, key: string, source: string, options?: { intro?: string }): Promise<string> {
    const c = this.connectors.get(e.connector_id) ?? await this.connectorNow(e.connector_id);
    return this.queueBindingCard(e, key, source, bindingPromptCard({
      ...bindingApp(c),
      orgNames: applicationOrganizationsView(this.store, c).map(o => o.name),
      bindUrl: this.bindConsoleUrl(String(c.id)),
      intro: options?.intro,
    }));
  }
  private async queueBindingSuccessCard(e: ChannelEvent, result: { identity_id: string; principal_id: string }, key: string, source: string): Promise<string> {
    const c = this.connectors.get(e.connector_id) ?? await this.connectorNow(e.connector_id);
    const app = bindingApp(c);
    const tenants = applicationTenants(c);
    const orgNames = applicationOrganizationsView(this.store, c).map(o => o.name);
    const accountName = await this.accountDisplayName(result.principal_id);
    let warning: BindingWarning | undefined;
    if (tenants.length) {
      const proof = await githubProof(this.store, result.principal_id);
      if (proof?.state === 'reauthorize') {
        warning = 'reauthorize';
      } else {
        let count = 0;
        try { count = effectiveRepositories(this.store, confineActor(resolvePrincipalActor(this.store, result.principal_id, null, undefined, 'im'), tenants)).length; }
        catch { count = 0; }
        if (!count) warning = 'no_projects';
      }
    }
    const manageUrl = this.options.origin ? `${this.options.origin.replace(/\/+$/, '')}/#/identity/feishu` : '';
    return this.queueBindingCard(e, key, source, bindingSuccessCard({
      ...app, orgNames, accountName, identityId: result.identity_id, manageUrl, warning,
    }));
  }
  private async queueWrongConnectorCard(e: ChannelEvent, detail: Json | undefined, key: string, source: string): Promise<string> {
    const c = this.connectors.get(e.connector_id) ?? await this.connectorNow(e.connector_id);
    const currentAppName = String(c.app_name || '').trim() || '当前机器人';
    const targetAppName = typeof detail?.target_app_name === 'string' && detail.target_app_name.trim() ? detail.target_app_name.trim() : '';
    const bindUrl = this.bindConsoleUrl(String(c.id));
    return this.queueBindingCard(e, key, source, wrongConnectorCard({ currentAppName, targetAppName, bindUrl }));
  }
  private async recordPersonalOwnerAfterBind(e: ChannelEvent, principalId: string): Promise<void> {
    if (e.chat_type !== 'p2p' || !e.chat_id || !e.actor_id) return;
    let chat = await channelGet(this.store, 'SELECT * FROM channel_chats WHERE provider=? AND app_id=? AND installation_tenant=? AND chat_id=?',
      e.provider, e.app_id, e.installation_tenant, e.chat_id);
    if (!chat) chat = await channelTransaction(this.store, () => this.ledger.chat(e));
    await this.employees.personalOwner(String(chat.id), e, principalId);
  }
  private async markMessageSensitive(e: ChannelEvent): Promise<void> {
    if (!e.message_id || !e.chat_id) return;
    const chat = await channelGet(this.store, 'SELECT id FROM channel_chats WHERE provider=? AND app_id=? AND installation_tenant=? AND chat_id=?',
      e.provider, e.app_id, e.installation_tenant, e.chat_id);
    if (chat) await channelRun(this.store, 'UPDATE channel_messages SET sensitive=1 WHERE chat_id=? AND message_id=?', chat.id, e.message_id);
  }
  /**
   * A start request notice (#933) to each person's own private chats with the bot, through an application of the repository's
   * organization or the platform's own (never another organization's), queued durably. People without one are skipped: the
   * console's request list is where everyone finds them. The notice links to where it is handled (#934): 待处理 for super
   * administrators, the repository's onboarding page for the requester. A super administrator answers it in the chat with
   * 同意 or 拒绝 (the management assistant decides it), except through an organization's app, which confines them: there it
   * is decided on 待处理 only.
   */
  private async onboardingNotice(principals: string[], notice: string, about: RequestNotice): Promise<void> {
    const link = this.options.origin ? '\n' + this.options.origin + (about.audience === 'super_admin' ? '/#/inbox'
      : about.state === 'approved' ? '/#/projects/' + about.repository_id + '/management' : '/#/management') : '';
    for (const principal of principals) for (const row of (await channelAll(this.store, "SELECT c.id FROM channel_chats c JOIN channel_personal_owners o ON o.chat_id=c.id WHERE o.principal_id=? AND c.chat_type='p2p'", principal))) {
      try {
        const chat = await this.employees.chat(String(row.id)), tenants = this.applicationTenants(chat);
        if (tenants.length && !tenants.includes(about.tenant)) continue;
        await this.schedules.owner(chat, principal);
        const decide = about.audience !== 'super_admin' ? '' : tenants.length ? '\n在控制台「待处理」的启动申请里同意或拒绝。'
          : '\n直接回复「同意」即可启动，拒绝请回复「拒绝」并写明原因；也可以在控制台「待处理」里处理。';
        const text = notice + decide + link;
        await this.post(chat, text, `onboarding-request:${about.request_id}:${about.state}:${chat.id}`, `onboarding-request:${about.request_id}`, { kind: 'onboarding_request', ...about, chat_id: chat.id, principal_id: principal });
      } catch (error) { if (!(error instanceof HttpError)) throw error; }
    }
  }
  /**
   * Sends a platform-wide operational alert or recovery notice to active super administrators who have bound a
   * personal private chat on a platform-scope Feishu application and have not turned these pushes off. The same kind of
   * alert reaches a person at most once per interval, whichever incident raised it, and a recovery only follows an
   * alert that was pushed to them (#506). Never throws and never posts to group chats or org-scoped apps.
   */
  async notifyPlatformAlert(input: {
    alertKey: string;
    incidentId: string;
    kind: 'alert' | 'recovered';
    sequence?: number;
    at: number;
    text: string;
    consolePath?: string;
  }): Promise<{ notified: number; skipped: number }> {
    if (this.stopped) return { notified: 0, skipped: 0 };
    const directory = this.store.directory;
    const principals = directory.principals()
      .filter(p => directory.activePerson(p.id) && directory.user(p.user_id!)?.role === 'super_admin')
      .map(p => p.id);
    if (!principals.length) return { notified: 0, skipped: 0 };
    const link = this.options.origin ? '\n控制台：' + this.options.origin + (input.consolePath || '/#/settings/storage') : '';
    const body = input.text + link;
    let notified = 0, skipped = 0;
    for (const principal of principals) {
      try {
        if (await receivesPlatformAlerts(this.store, principal) && await this.pushPlatformAlert(principal, input, body)) { notified++; continue; }
      } catch (error) {
        console.error('[channels] platform alert failed:', errorCode(error));
      }
      skipped++;
    }
    return { notified, skipped };
  }
  /** Queues one platform alert or recovery to one person, or returns false when they are not to be told about it now. */
  private async pushPlatformAlert(principal: string, input: { alertKey: string; incidentId: string; kind: 'alert' | 'recovered'; sequence?: number; at: number }, body: string): Promise<boolean> {
    const chats = await this.platformAlertChats(principal);
    if (!chats.length) return false;
    // The limit is read and the push recorded in one transaction, so a crash between them cannot lose the record.
    return channelTransaction(this.store, async () => {
      await lockChannelKey(this.store, `platform-alert:${principal}:${input.alertKey}`);
      const last = await lastPlatformAlertPush(this.store, principal, input.alertKey);
      if (input.kind === 'recovered' ? last?.incidentId !== input.incidentId : last && input.at - last.pushedAtMs < this.platformAlertIntervalMs) return false;
      for (const chat of chats) {
        try {
          const outboxId = await this.post(chat, body, `platform-alert:${input.alertKey}:${input.incidentId}:${input.kind}:${input.sequence ?? 1}:${chat.id}`,
            `platform-alert:${input.alertKey}:${input.incidentId}`, {
              kind: 'platform_alert', alert_key: input.alertKey, incident_id: input.incidentId, state: input.kind, chat_id: chat.id, principal_id: principal,
            });
          if (input.kind === 'alert') await recordPlatformAlertPush(this.store, principal, input.alertKey, { incidentId: input.incidentId, pushedAtMs: input.at, outboxId });
          return true;
        } catch (error) { if (!(error instanceof HttpError)) throw error; }
      }
      return false;
    });
  }
  private get platformAlertIntervalMs(): number { return this.options.platformAlertIntervalMs ?? DEFAULT_PLATFORM_ALERT_PUSH_INTERVAL_MS; }
  /** The private chats that can carry a platform alert to this person: their own, on a platform-scope application, newest first. */
  private async platformAlertChats(principal: string): Promise<Row[]> {
    const chats: Row[] = [];
    for (const row of await channelAll(this.store, `SELECT c.id FROM channel_chats c JOIN channel_personal_owners o ON o.chat_id=c.id
      WHERE o.principal_id=? AND c.chat_type='p2p' AND c.state='active' ORDER BY c.created_at DESC`, principal)) {
      try {
        const chat = await this.employees.chat(String(row.id));
        if (this.applicationTenants(chat).length) continue;
        await this.schedules.owner(chat, principal);
        chats.push(chat);
      } catch (error) { if (!(error instanceof HttpError)) throw error; }
    }
    return chats;
  }
  /** A super administrator's own platform alert pushes: the switch, whether a push can reach them, and the interval. */
  async platformAlertSettings(actor: ActorContext): Promise<Json> {
    return { receive: await receivesPlatformAlerts(this.store, actor.principal_id), reachable: (await this.platformAlertChats(actor.principal_id)).length > 0,
      interval_ms: this.platformAlertIntervalMs };
  }
  chatBusy(chat: string): boolean { return this.business.has(chat); }
  /** Serializes turns, including timers; the active turn may absorb incoming messages before its final answer. */
  exclusive<T>(chat: string, work: () => Promise<T>): Promise<T> {
    if (this.business.has(chat)) return fail(409, 'channel_chat_busy');
    const result = work(), settled = result.then(() => {}, () => {}).finally(() => this.business.delete(chat));
    this.business.set(chat, settled); return result;
  }
  /** A project notification destination (#312): a private chat of its own bound owner, or a bound group a manager of its binding
   * may use for a project in its scope. Since #330 a project's schedule panel registers a chosen chat through this on save,
   * once per chat, project and registrant; schedules consume the sealed registration, which never proves delivery. */
  async registerDestination(actor: ActorContext, id: string, input: Json): Promise<Json> {
    const { chat, project, event, protection, key } = await this.destinationRegistration(actor, id, input);
    return channelTransaction(this.store, async () => {
      const existing = await channelGet(this.store, 'SELECT id FROM channel_outbox WHERE idempotency_key=?', key);
      const created = existing?.id ?? await this.queue(event, card('通知目的地已登记，尚未发送。'), key, undefined, protection, true);
      if (!existing) this.store.audit(actor.principal_id, 'channel.destination.registered', created, project);
      return { id: created, chat_id: chat.id, chat_type: chat.chat_type, project_id: project };
    });
  }
  /** The registration `registerDestination` made, with every check it made. */
  async registeredDestination(actor: ActorContext, id: string, input: Json): Promise<string> {
    const { key } = await this.destinationRegistration(actor, id, input);
    const row = (await channelGet(this.store, 'SELECT id FROM channel_outbox WHERE idempotency_key=?', key));
    return row ? String(row.id) : fail(409, 'channel_destination_unregistered');
  }
  private async destinationRegistration(actor: ActorContext, id: string, input: Json): Promise<{ chat: Row; project: string; event: ChannelEvent; protection: Json; key: string }> {
    fields(input, ['project_id']); assertCurrent(actor);
    const project = text(input.project_id), chat = await this.employees.chat(id), c = await this.connectorNow(chat.connector_id);
    authorize(actor, 'schedules.manage', { project_id: project });
    this.assertApplicationProject(chat, project);
    const base = { provider: 'feishu' as const, connector_id: c.id, connector_revision: c.revision, app_id: chat.app_id, installation_tenant: chat.installation_tenant,
      chat_id: chat.chat_id, chat_type: chat.chat_type, message_id: '', event_id: '', thread_id: '', created_at: Date.now(), kind: 'message' as const, content: '' };
    let event: ChannelEvent, protection: Json;
    if (chat.chat_type === 'p2p') {
      const owner = (await channelGet(this.store, 'SELECT * FROM channel_personal_owners WHERE chat_id=? AND principal_id=?', chat.id, actor.principal_id));
      if (!owner) return fail(403, 'channel_destination_forbidden');
      const identity = this.employees.feishuIdentity(chat, actor.principal_id, { actor: owner.actor_id, tenant: owner.actor_tenant });
      if (identity.external_actor !== owner.actor_id || identity.external_tenant !== owner.actor_tenant) fail(403, 'channel_destination_forbidden');
      authorize(actor, 'tasks.read', { project_id: project });
      event = { ...base, actor_tenant: owner.actor_tenant, actor_id: owner.actor_id };
      protection = { principal_id: actor.principal_id, project_id: project, chat_id: chat.id };
    } else {
      const binding = await this.serviceBindings.canView(actor, chat.id);
      if (!binding?.enabled) return fail(403, 'channel_destination_forbidden');
      if (!this.serviceBindings.reachable(binding, project, ['tasks.read'])) fail(403, 'channel_service_scope_paused');
      event = { ...base, actor_tenant: '', actor_id: '' };
      protection = { principal_id: actor.principal_id, project_id: project, chat_id: chat.id, binding_id: binding.id };
    }
    // One registration per chat, project and registrant.
    const key = 'destination:' + digest(JSON.stringify([chat.id, project, actor.principal_id]));
    return { chat, project, event, protection, key };
  }
  /** A group destination stays usable while the group's enabled binding still reaches the project. */
  async groupDestination(e: ChannelEvent, project: string): Promise<void> {
    const chat = (await channelGet(this.store, 'SELECT id FROM channel_chats WHERE provider=? AND app_id=? AND installation_tenant=? AND chat_id=?', e.provider, e.app_id, e.installation_tenant, e.chat_id));
    const binding = chat && await this.serviceBindings.active(chat.id);
    if (!binding) return fail(403, 'schedule_destination_binding_required');
    await this.serviceBindings.assertUsable(binding);
    if (!this.serviceBindings.reachable(binding, project, ['tasks.read'])) fail(403, 'channel_service_scope_paused');
  }
  /** A verified private-chat owner (active binding, active human account) for profile quiet hours, or null when the
   * recipient cannot be proven from server state (group chats and unprovable private chats stay null). */
  private async verifiedPersonalRecipient(protection: Json | undefined): Promise<string | null> {
    if (!protection || typeof protection !== 'object' || Array.isArray(protection)) return null;
    const p = protection as Record<string, unknown>;
    const chatId = typeof p.chat_id === 'string' ? p.chat_id : typeof p.personal_chat === 'string' ? p.personal_chat : '';
    const principalId = typeof p.principal_id === 'string' ? p.principal_id : '';
    if (!chatId || !principalId) return null;
    // feishuIdentity matches the connector suffix against chat.app_id, so load the full chat row (app_id,
    // installation_tenant, connector_id, chat_type) just like profileEligible/guardPersonal.
    const chat = await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', chatId);
    if (!chat || chat.chat_type !== 'p2p') return null;
    const owner = await channelGet(this.store, 'SELECT * FROM channel_personal_owners WHERE chat_id=? AND principal_id=?', chat.id, principalId);
    if (!owner) return null;
    try {
      const identity = this.employees.feishuIdentity(chat, principalId, { actor: owner.actor_id, tenant: owner.actor_tenant });
      if (identity.external_actor !== owner.actor_id || identity.external_tenant !== owner.actor_tenant) return null;
    } catch { return null; }
    const user = this.store.directory.userOfPrincipal(principalId);
    return user && user.active ? String(user.id) : null;
  }
  /** Classifies one outgoing row from trusted producer metadata; an async personal row without a proven recipient is
   * kept interactive (never deferred on an unverifiable chat). */
  private async classifyOutbox(protection: unknown, event: { chat_type?: string } | undefined): Promise<{ deliveryClass: string; recipientId: string | null }> {
    const record = protection && typeof protection === 'object' && !Array.isArray(protection) ? protection as Record<string, unknown> : undefined;
    let deliveryClass: string = classifyChannelDelivery(record, event);
    let recipientId: string | null = null;
    if (deliveryClass === 'async_personal') {
      recipientId = await this.verifiedPersonalRecipient(record as Json | undefined);
      if (!recipientId) deliveryClass = 'interactive';
    }
    return { deliveryClass, recipientId };
  }
  /** Queues one outgoing message per idempotency key; a key already queued, now or by a racing writer, keeps its row. */
  private async queue(e: ChannelEvent, content: Json, key: string, source?: string, protection?: Json, registered = false, direct = false, update?: string, resources: string[] = [], replyTarget?: ResolvedReplyTarget, extra?: { rich_card?: boolean; card_id?: string; card_fallback?: string }): Promise<string> {
    const previous = await channelGet(this.store, 'SELECT id FROM channel_outbox WHERE idempotency_key=?', key); if (previous) return previous.id;
    const explicitReply = !direct && replyTarget?.reply_to && !replyTarget.reply_to.startsWith('card-act-')
      ? { reply_to: replyTarget.reply_to, reply_in_thread: !!replyTarget.reply_in_thread, ...(replyTarget.thread_id ? { reply_thread_id: replyTarget.thread_id } : {}) }
      : {};
    const id = randomId(), delivery: ChannelDelivery = { receive_id: direct ? e.actor_id : e.chat_id, receive_id_type: direct ? 'open_id' : 'chat_id', content, resources, format_version: 2,
      ...explicitReply, ...(update ? { message_id: update } : {}), ...(extra ?? {}) };
    const classified = await this.classifyOutbox(protection, e);
    if (!(await channelRun(this.store, 'INSERT OR IGNORE INTO channel_outbox(id,connector_id,idempotency_key,source_event,payload,state,next_attempt,created_at,delivery_class,profile_recipient_id) VALUES(?,?,?,?,?,?,?,?,?,?)', id, e.connector_id, key, source ?? null,
      this.store.secrets.seal({ event: {...e,content:'',raw_content:''}, delivery, protection }, 'channel-outbox:' + id), registered ? 'registered' : 'queued', Date.now(), Date.now(), classified.deliveryClass, classified.recipientId)).changes)
      return (await channelGet(this.store, 'SELECT id FROM channel_outbox WHERE idempotency_key=?', key))!.id;
    return id;
  }
  private async process(row: Row): Promise<void> {
    const e = this.store.secrets.open(row.payload, 'channel-event:' + row.id) as unknown as ChannelEvent;
    if (['uninstalled', 'audience_changed', 'message_recalled', 'bot_removed', 'chat_archived'].includes(e.kind)) { await channelRun(this.store, "UPDATE channel_inbox SET state='completed' WHERE id=?", row.id); return; }
    await this.sourceNow(e);
    if (e.kind === 'bot_added') {
      // The join card carries the pending group's id so a maintainer lands on that group's binding page (#21).
      // The page and the save both re-check identity, membership and project authority; the link itself grants nothing.
      const chat = await channelGet(this.store, 'SELECT id FROM channel_chats WHERE provider=? AND app_id=? AND installation_tenant=? AND chat_id=?',
        e.provider, e.app_id, e.installation_tenant, e.chat_id);
      const link = this.options.origin && chat ? `${this.options.origin}/#/identity/feishu/groups/${String(chat.id)}` : undefined;
      // Only promise a button when one can be attached: an origin-less deployment still gets the console path in words.
      const body = link
        ? '机器人会在应用获准的可见范围内记录本群消息并同步历史，仅查询本地记录；平台不可见或未同步的内容会标明。要另行启用群聊助手，请由已绑定飞书、仍在本群且对目标仓库有配置权限的维护人点击下方按钮，为这个群选择仓库范围、权限与模型。'
        : '机器人会在应用获准的可见范围内记录本群消息并同步历史，仅查询本地记录；平台不可见或未同步的内容会标明。群聊助手须由已绑定飞书、对相关仓库有配置权限的维护人在控制台「个人设置 → 我的飞书」点击「创建群绑定」另行启用，并选择仓库范围、权限与助手模型。';
      await this.queue(e, card(body, link, undefined, '为这个群创建绑定'), row.id + ':notice', row.id);
      await channelRun(this.store, "UPDATE channel_inbox SET state='completed' WHERE id=?", row.id); return;
    }
    // Result cards no longer carry refresh actions; a click on an older card is answered as stale.
    if (e.kind === 'card') return fail(409, 'channel_card_stale');
    // No /chat or /project syntax (#312): anything else is natural language for the assistant.
    const content = (e.command_text ?? e.content).trim();
    const lower = content.toLowerCase();
    const reply = (message: string, link?: string, label?: string) => this.queue(e, card(message, link, undefined, label), row.id + ':reply', row.id);
    const explicitCode = /^(?:\/bind|\/reauth)\s+(\S.*)$/i.exec(content) ?? /^(?:绑定|重新绑定|重新认证)\s+([A-Za-z0-9\-－—_\s]+)$/i.exec(content);
    if (explicitCode) {
      // Explicit prefixed short code works for both first-time binding and rebinding an already-bound account.
      await this.markMessageSensitive(e);
      const bound = await this.bindings.redeem(explicitCode[1]!.trim(), e);
      await this.recordPersonalOwnerAfterBind(e, bound.principal_id);
      await this.queueBindingSuccessCard(e, bound, row.id + ':reply', row.id);
    } else if (['绑定', '/bind', '重新绑定', '重新认证', '/reauth'].includes(lower)) {
      if (e.chat_type !== 'p2p') fail(403, 'binding_private_chat_required');
      await this.queueBindingPrompt(e, row.id + ':reply', row.id);
    } else if (['解绑', '/unbind'].includes(lower)) {
      await this.bindings.unlink(e); await reply('已解绑。后续消息和旧卡片将重新检查当前身份。');
    } else if (['身份', '/identity'].includes(lower)) {
      if (e.chat_type !== 'p2p') fail(403, 'binding_private_chat_required');
      const principal = await this.bindings.identities.resolveExternalPrincipal(this.bindings.credential(e));
      if (principal) {
        const accountName = await this.accountDisplayName(principal);
        const c = this.connectors.get(e.connector_id) ?? await this.connectorNow(e.connector_id);
        const orgNames = applicationOrganizationsView(this.store, c).map(o => o.name);
        const scopeDesc = !orgNames.length ? '全平台权限范围' : orgNames.length === 1 ? `仅限组织 ${orgNames[0]} 内权限` : `仅限指定组织（${orgNames.join('、')}）内权限`;
        await reply(`此飞书身份已绑定到平台账户 ${accountName}（${scopeDesc}）。发送「绑定」或「重新绑定 <8位码>」可重新绑定，发送「解绑」可解除关联。`, this.options.origin ? `${this.options.origin.replace(/\/+$/, '')}/#/identity/feishu` : undefined, '查看绑定状态');
      } else {
        await this.queueBindingPrompt(e, row.id + ':reply', row.id, { intro: '当前飞书账号尚未绑定平台账户。' });
      }
    } else {
      const chat = (await channelGet(this.store, 'SELECT * FROM channel_chats WHERE provider=? AND app_id=? AND installation_tenant=? AND chat_id=?', e.provider,e.app_id,e.installation_tenant,e.chat_id));
      // A bound group is served by its service role; legacy employees no longer receive messages.
      const binding = chat && e.chat_type==='group' ? await this.serviceBindings.active(chat.id) : undefined;
      if(e.chat_type==='p2p'){
        if(!chat)return fail(403,'channel_chat_not_found');
        const principal = await this.bindings.identities.resolveExternalPrincipal(this.bindings.credential(e));
        // Unbound private chat accepts bare 8-char binding codes directly without requiring a prefix;
        // bound users keep ordinary messages free of accidental short-code matches.
        if (!principal && (normalizeBindingCode(content) !== null || /^[A-Za-z0-9]{4}[\s\-－—]+[A-Za-z0-9]{4}$/.test(content))) {
          await this.markMessageSensitive(e);
          const bound = await this.bindings.redeem(content, e);
          await this.recordPersonalOwnerAfterBind(e, bound.principal_id);
          await this.queueBindingSuccessCard(e, bound, row.id + ':reply', row.id);
          await channelRun(this.store, "UPDATE channel_inbox SET state='completed' WHERE id=?", row.id); return;
        }
        // While a GitHub check for the chat's owner runs (#846), its later messages wait behind the first, in order.
        if(this.business.has(chat.id)){await channelRun(this.store, "UPDATE channel_inbox SET state='queued' WHERE id=?",row.id);return;}
        await this.personalMessage(row,e,chat,content);return;
      }
      if (binding && chat) {
        if (this.business.has(chat.id)) {
          if(!this.turnMessages.merge(chat.id,row,this.needsReply(e,binding)))await channelRun(this.store, "UPDATE channel_inbox SET state='queued' WHERE id=?",row.id);
          else void this.members.resolve(chat,[{id:e.actor_id,tenant:e.actor_tenant}],0);
          return;
        }
        const work = this.serviceMessage(row,e,chat,binding).catch(async error=>{
          // A turn paused for an update (#1463) keeps what it took in; its message waits to continue it, with no failure card.
          if(isPaused(error)){await channelRun(this.store, "UPDATE channel_inbox SET state='queued',error=? WHERE id=?",error.code,row.id);return;}
          const turn=(await channelGet(this.store, 'SELECT id,error_detail FROM channel_service_turns WHERE chat_id=? AND source_message=?',chat.id,row.id));
          // Read before the release: it returns the turn's merged inputs to the inbox.
          const mergedDirect=turn?await this.turnHasDirectMention(String(turn.id)):false;
          if(turn)await this.turnMessages.release(turn.id);
          if(this.stopped)return;
          await channelRun(this.store, "UPDATE channel_inbox SET state='failed',error=? WHERE id=?",errorCode(error),row.id);
          await this.handleGroupServiceFailure(row,e,chat,binding,error,turn?.error_detail?String(turn.error_detail):undefined,mergedDirect,turn?.id?String(turn.id):undefined);
        }).catch(error=>console.error('[channels] group message failure not recorded:',errorCode(error))).finally(()=>this.business.delete(chat.id));
        this.business.set(chat.id,work);return;
      }
      await reply('本群尚未绑定群聊助手。已绑定飞书的维护人可以在控制台「个人设置 → 我的飞书」点击「创建群绑定」为本群配置项目范围、权限、模型与提示词；个人绑定请在机器人私聊发送任意消息或「绑定」。');
    }
    await channelRun(this.store, "UPDATE channel_inbox SET state='completed' WHERE id=?", row.id);
  }
  private async personalMessage(row:Row,e:ChannelEvent,chat:Row,content:string):Promise<void>{
    let actor=await this.actor(e);
    const confined=Boolean(confinedTenants(actor));
    // A lapsed GitHub proof is checked first (#846). The check runs in the background and the message waits in the inbox, so a
    // slow GitHub never holds up other chats; the next tick takes the message again with the grants the check left.
    const renewal=await this.startRenewal([actor.principal_id],{confined});
    if(renewal){
      this.business.set(chat.id,renewal.done.finally(()=>this.business.delete(chat.id)));
      await channelRun(this.store, "UPDATE channel_inbox SET state='queued' WHERE id=?",row.id);return;
    }
    // Through an organization's app, a super administrator's grants come from the member cache (their platform grant is
    // stripped there): reconcile them once before deciding the person has nothing to manage.
    if(confined&&!this.management.service.projects(actor).length&&!await this.proofLapsed(actor.principal_id,{confined:true})){
      await this.syncPrincipalFromCache(actor.principal_id);
      actor=await this.actor(e);
    }
    await this.employees.personalOwner(chat.id,e,actor);
    // Through a restricted app a person without any project in its allowlisted organizations has nothing to manage;
    // one whose GitHub authorization GitHub no longer accepts is told to sign in again instead.
    if(confinedTenants(actor)&&!this.management.service.projects(actor).length)
      fail(403,(await githubProof(this.store,actor.principal_id))?.state==='reauthorize'?'github_reauthorization_required':'channel_application_tenant_forbidden');
    const revision=chat.context_revision;
    // Authorization calls this guard synchronously: it sees a stop. The person's hold on the chat and the chat's context
    // revision are read again by the conversation's source guard (management.sourceGuard) before each model step.
    restrictActor(actor,()=>{ if(this.stopped)fail(409,'channel_stopped'); });
    let session=await this.session(actor,e);
    if((await this.store.pg.sql`SELECT 1 FROM management_messages WHERE conversation_id=${String(session.conversation_id)} AND state IN ('pending','running') LIMIT 1`).length){
      if(!this.turnMessages.merge(chat.id,row,true))await channelRun(this.store, "UPDATE channel_inbox SET state='queued' WHERE id=?",row.id);
      else void this.members.resolve(chat,[{id:e.actor_id,tenant:e.actor_tenant}],0);
      return;
    }
    // Per-chat order: an earlier message waiting again (one the last turn took in but did not answer) starts the next turn,
    // and this one joins it; the last turn may have ended while this message was being taken.
    if((await channelGet(this.store, "SELECT 1 FROM channel_inbox WHERE chat_ref=? AND state='queued' AND id<>? AND created_at<?",chat.id,row.id,row.created_at))){
      await channelRun(this.store, "UPDATE channel_inbox SET state='queued' WHERE id=?",row.id);return;
    }
    if(e.created_at<session.last_message_at)fail(409,'channel_message_out_of_order');
    if(session.context_revision!==revision||session.connector_revision!==e.connector_revision){
      // Only authorization changes or explicit history erasure replace the conversation.
      const conversation=((await this.management.create(actor,{scope:this.personalScope(actor)})).conversation as Json).id;
      await channelRun(this.store, 'UPDATE channel_sessions SET conversation_id=?,context_revision=?,connector_revision=? WHERE id=?',String(conversation),revision,e.connector_revision,session.id);
      session=(await channelGet(this.store, 'SELECT * FROM channel_sessions WHERE id=?',session.id))!;
    }
    const request=privateMessageText(content);
    // The turn starts inside send and finds its source by conversation (media, incoming messages, progress): link it first.
    await channelRun(this.store, 'UPDATE channel_inbox SET conversation_id=?,context_revision=? WHERE id=?',session.conversation_id,revision,row.id);
    let message:Json;
    try{message=await this.management.send(actor,session.conversation_id,{content:request,source_message:'feishu:'+row.id},{origin:'feishu'});}
    catch(error){
      await channelRun(this.store, 'UPDATE channel_inbox SET conversation_id=?,context_revision=? WHERE id=?',row.conversation_id??null,row.context_revision??null,row.id);
      throw error;
    }
    await channelRun(this.store, 'UPDATE channel_sessions SET last_message_at=? WHERE id=?',e.created_at,session.id);
    await channelRun(this.store, "UPDATE channel_inbox SET state='submitted',conversation_id=?,message_id=?,context_revision=? WHERE id=?",session.conversation_id,String(message.id),revision,row.id);
  }
  private async businessFence(chat:Row):Promise<string> {
    // Source fence of legacy employee tasks' results; a private chat's legacy tasks use the same shape with no grants.
    const visible=await this.employees.visibleProjects(chat.id);
    const facts=(await channelGet(this.store, 'SELECT (SELECT context_revision FROM channel_chats WHERE id=?) AS context,(SELECT revision FROM channel_audiences WHERE chat_id=?) AS audience',chat.id,chat.id))!;
    const grants=await channelAll(this.store, 'SELECT * FROM channel_employee_grants WHERE chat_id=? ORDER BY id',chat.id);
    const revisions=new Map(await Promise.all([...new Set(grants.map(g=>String(g.project_id)))].map(async id=>[id,(await currentRoleConfiguration(this.store,id)).revision] as const)));
    return digest(JSON.stringify({context:facts.context??undefined,
      audience:facts.audience??undefined,
      grants:grants.map(g=>[g.id,g.revision,g.enabled,
        this.store.directory.principal(String(g.principal_id))?.authorization_revision,
        this.store.directory.principal(String(g.maintainer_id))?.authorization_revision,revisions.get(String(g.project_id)),
        visible.includes(g.project_id)])}));
  }
  /** One message in a bound group: participation decides whether to answer; the reply is protected by the turn's fence. */
  private needsReply(event:ChannelEvent,binding:Row):boolean {
    return !!event.addressed||binding.participation==='all'||binding.participation==='questions'&&asksForHelp(event.content);
  }
  private async serviceMessage(row:Row,e:ChannelEvent,chat:Row,binding:Row):Promise<void> {
    const content=e.content.trim();
    if(!e.addressed&&binding.participation!=='all'&&!(binding.participation==='questions'&&asksForHelp(content))){await channelRun(this.store, "UPDATE channel_inbox SET state='completed',conversation_id=? WHERE id=?",chat.id,row.id);return;}
    const message=((await this.ledger.query(chat.id,{message_id:e.message_id})).messages as Json[])[0];
    if(!message||message.sensitive||message.deleted)fail(403,'channel_sensitive_message');
    await channelRun(this.store, 'UPDATE channel_inbox SET conversation_id=? WHERE id=?',chat.id,row.id);
    // The group runs on its grantors' authority: lapsed GitHub proofs are checked before it is read (#846).
    await this.renewal(this.serviceBindings.grants(binding).map(g=>String(g.grantor_id)));
    // The binding may have changed while the check ran: decide on the current one, as the turn itself would.
    let currentBinding: Row;
    try { currentBinding = await this.serviceBindings.assertUsable(binding); }
    catch (error) {
      if (e.addressed && error instanceof HttpError && error.code === 'channel_service_scope_outside_organization') {
        const reach = this.serviceBindings.reach(binding);
        const notice = reach.paused.length
          ? await pausedGroupNotice(this.store, reach.paused)
          : managementFailure('channel_service_scope_outside_organization');
        await this.queue(e, card(notice), row.id + ':paused', row.id);
        await channelRun(this.store, "UPDATE channel_inbox SET state='completed' WHERE id=?", row.id);
        return;
      }
      throw error;
    }
    const reach = this.serviceBindings.reach(currentBinding);
    if(e.addressed&&!reach.projects.length&&reach.paused.length){
      // Nothing in scope is usable: say who has to act instead of answering as if the group had no repositories.
      await this.queue(e,card(await pausedGroupNotice(this.store,reach.paused)),row.id+':paused',row.id);
      await channelRun(this.store, "UPDATE channel_inbox SET state='completed' WHERE id=?",row.id);return;
    }
    const protection=(fence:string,turn:string)=>({kind:'service_binding',chat_id:chat.id,binding_id:binding.id,binding_revision:binding.revision,source_message:row.id,source_fence:fence,turn_id:turn});
    // Progress messages (#435) and final replies post to the main stream unless the assistant explicitly chose a target (#1385).
    const result=await this.serviceSessions.run({chat,binding,source_message:row.id,event:e,request:content,allowSilence:!e.addressed,
      stage:async m=>this.queue(e,card(m.text),row.id+':stage:'+m.sequence,row.id,{...protection(m.fence,m.turn_id),stage:m.sequence},false,false,undefined,[],
        m.reply_target?await revalidateReplyTarget(this.store,chat.id,m.reply_target,{projects:[bindingScope(binding.id)],fence:m.fence}):undefined)});
    const replyTarget=result.reply_target?await revalidateReplyTarget(this.store,chat.id,result.reply_target,{projects:[bindingScope(binding.id)],fence:result.fence}):undefined;
    // A message recovered after its live event was lost (#1399) is answered late: the answer says so.
    const late=e.recovered?recoveredNote:undefined;
    await channelTransaction(this.store, async () => {
      // An explicit stay_silent (#489) or an empty answer sends nothing.
      const outbox = !result.silent && result.card
        ? await this.queueRichCard(e, chat, result.card, row.id + ':business-result', row.id, { ...protection(result.fence, result.id), resource_fence: result.fence },
            { kind: 'group', id: binding.id, fence: result.fence }, { resources: result.attachments, replyTarget, footerNote: late })
        : !result.silent && (result.message.trim() || result.attachments?.length)
          ? await this.queue(e, card(late ? late + '\n\n' + result.message : result.message), row.id + ':business-result', row.id, { ...protection(result.fence, result.id), resource_fence: result.fence },
              false, false, undefined, result.attachments, replyTarget)
          : undefined;
      const stagedRow = outbox ? undefined : await channelGet(
        this.store,
        'SELECT outbox_id FROM channel_service_turn_messages WHERE turn_id=? AND outbox_id IS NOT NULL ORDER BY sequence DESC LIMIT 1',
        result.id,
      );
      const effectiveOutbox = outbox ?? (stagedRow?.outbox_id ? String(stagedRow.outbox_id) : undefined);
      await this.schedules.completeMergedForTurn(result.id, effectiveOutbox ? 'completed' : 'silent', effectiveOutbox);
      await this.turnMessages.complete(result.id, effectiveOutbox);
      // A message whose turn was paused for an update (#1463) carried maintenance_paused while it waited; it succeeded now.
      await channelRun(this.store, "UPDATE channel_inbox SET state='completed',message_id=?,error=NULL WHERE id=?",result.id,row.id);
    });
    this.clearGroupFailureCooldown(String(chat.id));
  }
  /** Clears per-group failure notice cooldowns once any group turn succeeds so a later recurrence notifies promptly. */
  clearGroupFailureCooldown(chatId:string):void {
    const prefix=chatId+':';
    for(const key of this.groupFailureNotices.keys())if(key.startsWith(prefix))this.groupFailureNotices.delete(key);
  }
  private pruneFailureCooldowns(now:number):void {
    if(this.groupFailureNotices.size>256){
      for(const [k,at] of this.groupFailureNotices)if(now-at>=GROUP_FAILURE_NOTICE_COOLDOWN_MS)this.groupFailureNotices.delete(k);
    }
    if(this.maintainerFailureAlerts.size>256){
      for(const [k,entry] of this.maintainerFailureAlerts)if(now-entry.at>=MAINTAINER_FAILURE_ALERT_COOLDOWN_MS)this.maintainerFailureAlerts.delete(k);
    }
  }
  private async turnHasDirectMention(turnId:string):Promise<boolean> {
    for(const row of await channelAll(this.store,
      "SELECT m.source_event,i.payload FROM channel_turn_inputs m JOIN channel_inbox i ON i.id=m.source_event WHERE m.turn_id=? AND m.state<>'changed'",
      turnId,
    )){
      try{
        const event=this.turnMessages.event({id:row.source_event,payload:row.payload});
        if(event.addressed||directMention(event))return true;
      }catch{}
    }
    return false;
  }
  private async resolveMaintainerAlertChat(chat:Row,binding:Row):Promise<{dmChat:Row;ownerId:string}|null> {
    const ownerId=String(binding.owner_id??'');
    if(!ownerId)return null;
    if(!this.store.directory.activePerson(ownerId))return null;
    const groupAppTenants=this.applicationTenants(chat);
    const grantTenants=[...new Set(this.serviceBindings.grants(binding).map(g=>String(g.tenant_id??'')).filter(Boolean))];
    const targetTenants=grantTenants.length>0?grantTenants:groupAppTenants;
    const candidates=await channelAll(this.store,
      `SELECT c.id FROM channel_chats c JOIN channel_personal_owners o ON o.chat_id=c.id
       WHERE o.principal_id=? AND c.chat_type='p2p' AND c.state='active'
       ORDER BY CASE WHEN c.connector_id=? THEN 0 ELSE 1 END, c.created_at DESC`,
      ownerId,
      chat.connector_id,
    );
    for(const candidate of candidates){
      try{
        const dmChat=await this.employees.chat(String(candidate.id));
        const dmAppTenants=this.applicationTenants(dmChat);
        if(dmAppTenants.length){
          const matchesTenant=targetTenants.length>0&&targetTenants.every(t=>dmAppTenants.includes(t));
          if(!matchesTenant)continue;
        }
        await this.schedules.owner(dmChat,ownerId);
        return {dmChat,ownerId};
      }catch(error){
        if(!(error instanceof HttpError))throw error;
      }
    }
    return null;
  }
  private async notifyGroupMaintainerFailure(
    chat:Row,
    binding:Row,
    code:string,
    category:ServiceFailureCategory,
    rawDetail:string|undefined,
    meta:{source:'message'|'schedule'|'task_result'|'event_subscription';sourceId:string;label?:string},
  ):Promise<{notified:boolean;queued:boolean;reason?:string}> {
    const now=this.clock();
    this.pruneFailureCooldowns(now);
    const ownerId=String(binding.owner_id??'');
    try{
      const target=await this.resolveMaintainerAlertChat(chat,binding);
      const alertKey=`${chat.id}:${target?.ownerId??ownerId}:${category}`;
      const prev=this.maintainerFailureAlerts.get(alertKey);
      if(!target){
        const reason=!ownerId||!this.store.directory.activePerson(ownerId)?'owner_inactive':'no_personal_chat';
        if(!prev||prev.notified||now-prev.at>=MAINTAINER_FAILURE_ALERT_COOLDOWN_MS){
          this.maintainerFailureAlerts.set(alertKey,{at:now,notified:false});
          try{this.store.audit(ownerId||'system','channel.group_failure_alert.skipped',`${chat.id}:${code}:${reason}`);}catch{}
        }
        return {notified:false,queued:false,reason};
      }
      if(prev?.notified&&now-prev.at<MAINTAINER_FAILURE_ALERT_COOLDOWN_MS){
        return {notified:true,queued:false,reason:'cooldown'};
      }
      const groupName=String((await chatProfile(this.store,String(chat.id))).display_name||chat.chat_id);
      const detail=rawDetail?publicText(rawDetail,registeredRedactor(this.store)):undefined;
      let conversationAccess:'daily'|'admin'|'none'='none';
      try{
        const ownerActor=resolvePrincipalActor(this.store,target.ownerId,null,undefined,'service');
        conversationAccess=await this.conversationLinkTarget(ownerActor,String(chat.id));
      }catch{
        conversationAccess='none';
      }
      const alertText=groupMaintainerFailureAlert({
        groupName,
        chatId:String(chat.id),
        code,
        category,
        detail,
        origin:this.options.origin,
        sourceLabel:meta.label,
        conversationAccess,
      });
      const key=`group-failure-alert:${chat.id}:${category}:${meta.source}:${meta.sourceId}`;
      await this.post(
        target.dmChat,
        alertText,
        key,
        `group-failure:${meta.source}:${meta.sourceId}`,
        {kind:'group_failure_alert',chat_id:target.dmChat.id,principal_id:target.ownerId,group_chat_id:chat.id,binding_id:binding.id,code},
      );
      this.maintainerFailureAlerts.set(alertKey,{at:now,notified:true});
      try{this.store.audit(target.ownerId,'channel.group_failure_alert.queued',`${chat.id}:${code}`);}catch{}
      return {notified:true,queued:true};
    }catch{
      const alertKey=`${chat.id}:${ownerId}:${category}`;
      const prev=this.maintainerFailureAlerts.get(alertKey);
      if(!prev||prev.notified||now-prev.at>=MAINTAINER_FAILURE_ALERT_COOLDOWN_MS){
        this.maintainerFailureAlerts.set(alertKey,{at:now,notified:false});
        try{this.store.audit(ownerId||'system','channel.group_failure_alert.failed',`${chat.id}:${code}`);}catch{}
      }
      return {notified:false,queued:false,reason:'post_failed'};
    }
  }
  /**
   * Sends a redacted private-chat ops alert to the group's maintainer for background group failures without posting to the
   * group. Never fails its caller: the alert is a side channel of a failure the caller is already handling.
   */
  async notifyGroupBackgroundFailure(chatId:string,error:unknown,meta:{source:'schedule'|'task_result'|'event_subscription';sourceId:string;label?:string}):Promise<void> {
    if(this.stopped||isPaused(error))return;
    const code=errorCode(error);
    const category=serviceFailureCategory(code);
    if(!category)return;
    try{
      const chat=await channelGet(this.store,'SELECT * FROM channel_chats WHERE id=?',chatId);
      const binding=chat?await this.serviceBindings.get(String(chat.id)):undefined;
      if(!chat||!binding)return;
      const turn=meta.source==='schedule'
        ? await channelGet(this.store,'SELECT id,error_detail FROM channel_service_turns WHERE chat_id=? AND source_message=?',chat.id,'schedule:'+meta.sourceId)
        : meta.source==='event_subscription'
        ? await channelGet(this.store,'SELECT id,error_detail FROM channel_service_turns WHERE chat_id=? AND source_message=?',chat.id,'event_sub:'+meta.sourceId)
        : await channelGet(this.store,'SELECT id,error_detail FROM channel_service_turns WHERE chat_id=? AND (source_message=? OR source_message LIKE ?) ORDER BY created_at DESC,seq DESC LIMIT 1',
            chat.id,'task_result:'+meta.sourceId,'task_result:'+meta.sourceId+':r%');
      const known=error instanceof HttpError||error instanceof TaskError;
      const turnDetail=turn?.error_detail?String(turn.error_detail):undefined;
      const rawDetail=(error instanceof TaskError&&error.detail?error.detail:undefined)
        ??turnDetail
        ??(!known?unexpectedErrorSummary(error,[configuredRedactor(this.store)]):undefined);
      if(!known&&!turnDetail){
        console.error('[channels] unexpected group background error:',{
          chat_id:String(chat.id),
          source:meta.source,
          source_id:meta.sourceId,
          ...(turn?.id?{turn_id:String(turn.id)}:{}),
          code,
          detail:rawDetail,
        });
      }
      await this.notifyGroupMaintainerFailure(chat,binding,code,category,rawDetail,meta);
    }catch(failure){console.error('[channels] group failure alert not sent:',errorCode(failure));}
  }
  private async handleGroupServiceFailure(
    row:Row,
    e:ChannelEvent,
    chat:Row,
    binding:Row,
    error:unknown,
    turnErrorDetail:string|undefined,
    mergedDirect:boolean,
    turnId?:string,
  ):Promise<void> {
    const code=errorCode(error);
    const category=serviceFailureCategory(code);
    const known=error instanceof HttpError||error instanceof TaskError;
    const rawDetail=(error instanceof TaskError&&error.detail?error.detail:undefined)
      ??turnErrorDetail
      ??(!known?unexpectedErrorSummary(error,[configuredRedactor(this.store)]):undefined);
    if(!known&&!turnErrorDetail){
      console.error('[channels] unexpected group service error:',{
        chat_id:String(chat.id),
        inbox_id:String(row.id),
        ...(turnId?{turn_id:turnId}:{}),
        code,
        detail:rawDetail,
      });
    }
    const alertResult=category
      ? await this.notifyGroupMaintainerFailure(chat,binding,code,category,rawDetail,{source:'message',sourceId:String(row.id)})
      : {notified:false,queued:false};
    const direct=Boolean(e.addressed||directMention(e)||mergedDirect);
    // Non-direct group triggers stay completely silent in the group chat; only records and maintainer alerts capture the fault.
    if(!direct)return;
    if(category){
      const now=this.clock();
      this.pruneFailureCooldowns(now);
      const noticeKey=`${chat.id}:${category}`;
      const lastSent=this.groupFailureNotices.get(noticeKey);
      if(lastSent!==undefined&&now-lastSent<GROUP_FAILURE_NOTICE_COOLDOWN_MS)return;
      try{
        this.source(e);
        await this.queue(e,card(serviceFailure(code,'群聊助手',rawDetail,{maintainerNotified:alertResult.notified})),row.id+':business-error',row.id);
        this.groupFailureNotices.set(noticeKey,now);
      }catch{}
      return;
    }
    try{
      this.source(e);
      await this.queue(e,card(serviceFailure(code,'群聊助手',rawDetail)),row.id+':business-error',row.id);
    }catch{}
  }
  private async result(row: Row): Promise<void> {
    const m = await readMessage(this.store, String(row.message_id));
    if (!m || ['pending', 'running'].includes(m.state)) return;
    const e = this.store.secrets.open(row.payload, 'channel-event:' + row.id) as unknown as ChannelEvent;
    // A message a safe shutdown kept (#1463) continues once nothing is paused, under the same actor it was sent with.
    if (['paused', 'queued'].includes(m.state)) { if (!safeShutdown.pausing) await this.management.resume(await this.actor(e), row.conversation_id, row.message_id); return; }
    const session = (await channelGet(this.store, 'SELECT * FROM channel_sessions WHERE conversation_id=? AND connector_id=? AND actor_id=? AND actor_tenant=? AND chat_id=?', row.conversation_id, e.connector_id, e.actor_id, e.actor_tenant, e.chat_id))!;
    const actor = await this.actor(e);
    if(session.project_id){await channelRun(this.store, "UPDATE channel_inbox SET state='failed',error='channel_project_session_retired' WHERE id=?",row.id);return;}
    const chat=(await channelGet(this.store, 'SELECT * FROM channel_chats WHERE connector_id=? AND chat_id=?',e.connector_id,e.chat_id))!;
    await this.employees.guardPersonal(chat.id,actor.principal_id,row.id);
    const message=m;
    if(message.authorization_revision!==actor.authorization_revision||session.context_revision!==chat.context_revision)fail(409,'conversation_source_changed');
    const selected=await lastEvent(this.store,String(row.message_id),'attachments');
    const cardEvent=m.state==='completed'?await lastEvent(this.store,String(row.message_id),'feishu_card'):undefined;
    const replyTargetEvent=m.state==='completed'?await lastEvent(this.store,String(row.message_id),'reply_target'):undefined;
    const failedOps=cardEvent?Number((await this.store.pg.sql`SELECT count(*) n FROM management_commands
      WHERE source_conversation=${String(message.conversation_id)} AND source_message=${String(message.source_message)} AND state<>'succeeded'`)[0]!.n):0;
    const stagedCard=cardEvent&&!failedOps?JSON.parse(String(cardEvent.data)).card as StagedFeishuCard:undefined;
    const attachments=m.state==='completed'&&selected?JSON.parse(String(selected.data)):{};
    const replyText=stagedCard?'':await this.personalReply(actor,message);
    const rawReplyTarget=replyTargetEvent?(JSON.parse(String(replyTargetEvent.data)).target as ResolvedReplyTarget|null):null;
    const replyTarget=rawReplyTarget?await revalidateReplyTarget(this.store,chat.id,rawReplyTarget):undefined;
    if (m.state !== 'completed') await this.turnMessages.release(message.id);
    await channelTransaction(this.store, async () => {
      const prot={principal_id:actor.principal_id,authorization_revision:actor.authorization_revision,
        personal_chat:chat.id,context_revision:chat.context_revision,source_message:row.id,management_message:message.id,resource_fence:attachments.fence??''};
      const outbox=stagedCard
        ? await this.queueRichCard(e,chat,stagedCard,row.id+':result',row.id,prot,
            {kind:'personal',id:actor.principal_id,fence:this.personalCardFence(chat,actor.principal_id)},
            {resources:attachments.resource_ids??[],replyTarget,consoleUrl:this.options.origin?this.url():undefined})
        : await this.queue(e,card(replyText,this.url()),row.id+':result',row.id,prot,false,false,undefined,attachments.resource_ids??[],replyTarget);
      if(m.state==='completed')await this.turnMessages.complete(message.id,outbox);
      await channelRun(this.store, "UPDATE channel_inbox SET state=? WHERE id=?",m.state==='completed'?'completed':'failed',row.id);
    });
  }
  private async deliver(row: Row): Promise<void> {
    const { event, delivery, protection } = this.store.secrets.open(row.payload, 'channel-outbox:' + row.id) as any;
    // Classify pre-upgrade rows once from trusted producer metadata, then defer async personal rows inside quiet hours
    // (or when the profile cannot be read) before any remote request, restoring the pre-claim state without a failure.
    let deliveryClass = String(row.delivery_class ?? 'legacy_unknown');
    let recipientId = row.profile_recipient_id ? String(row.profile_recipient_id) : null;
    if (deliveryClass === 'legacy_unknown') {
      const classified = await this.classifyOutbox(protection, event);
      deliveryClass = classified.deliveryClass; recipientId = classified.recipientId;
      row.delivery_class = deliveryClass; row.profile_recipient_id = recipientId;
      await channelRun(this.store, 'UPDATE channel_outbox SET delivery_class=?, profile_recipient_id=? WHERE id=?', deliveryClass, recipientId, row.id);
    }
    if (deliveryClass === 'async_personal' && recipientId) {
      const at = Date.now();
      const decision = await decideDeferredDelivery(this.store, recipientId, at, null, this.store.pg.sql, 'channel');
      if (decision.kind !== 'allowed') {
        // claimOutbox returns the attempt count from before this claim; restoring it leaves the retry budget and the
        // pre-claim state ('queued'/'retry') unchanged, and next_attempt returns to now (the pre-claim backoff was due).
        const original = Math.max(0, Number(row.attempts ?? 0));
        let lastError: string | null = typeof row.last_error === 'string' ? row.last_error : null;
        let profileClock = 0;
        if (decision.kind === 'unavailable') { const backoff = profileUnavailableBackoff(lastError, at); profileClock = backoff.until; lastError = backoff.lastError; }
        else { profileClock = decision.combinedUntil; if (lastError?.startsWith('profile_unavailable:')) lastError = null; }
        await channelRun(this.store, "UPDATE channel_outbox SET state=?,attempts=?,next_attempt=?,profile_deferred_until=?,last_error=? WHERE id=? AND state='sending' AND next_attempt=?",
          original > 0 ? 'retry' : 'queued', original, at, profileClock, lastError, row.id, row.next_attempt);
        return;
      }
    }
    const c = await this.sourceNow(event);
    // Each kind below has two checks: `verify` reads what decides whether the message may still go, and the adapter runs it
    // before each Feishu send, after the token exchange; `guard` is the part that needs no query (the guard view and a stop).
    if (protection?.kind === 'card_update') {
      const queuedRev = Number(String(row.idempotency_key ?? '').split(':').pop());
      const guard = () => { this.source(event); if (this.stopped) fail(409, 'channel_stopped'); };
      const verify = async () => {
        guard();
        const cardRow = await this.cards.get(String(protection.card_id), c.id);
        const chat = (await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', String(protection.chat_id)));
        if (!cardRow || !chat) return fail(409, 'channel_card_stale');
        await this.guardInteractiveCard(cardRow, chat);
        if (Number.isSafeInteger(queuedRev) && Number(cardRow.revision) > queuedRev) fail(409, 'channel_card_stale');
      };
      const remote = await this.adapter(c, verify).update(delivery);
      if (!this.stopped) {
        const chat = (await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', String(protection.chat_id)));
        await channelTransaction(this.store, async () => {
          const cardRow = await this.cards.get(String(protection.card_id), c.id);
          if (chat && (!Number.isSafeInteger(queuedRev) || Number(cardRow?.revision ?? 0) <= queuedRev)
            && await channelGet(this.store, 'SELECT 1 FROM channel_messages WHERE chat_id=? AND message_id=?', chat.id, remote)) {
            await this.ledger.merge(chat, { message_id: remote, sender_id: c.bot_open_id, sender_tenant: c.installation_tenant, sender_type: 'app',
              message_type: 'interactive', content: cardText(delivery.content), raw_content: JSON.stringify(delivery.content),
              created_at: Date.now(), updated_at: Date.now(), parent_id: '', root_id: '', thread_id: '', deleted: false }, 'live');
          }
          await channelRun(this.store, "UPDATE channel_outbox SET state='sent',last_error=NULL,remote_message_id=? WHERE id=?", remote, row.id);
        });
      }
      return;
    }
    if(['employee','personal_conversation','personal_task','service_binding','service_binding_notice','service_task','channel_schedule','channel_event_subscription','delivery_weekly_report','onboarding_request','group_failure_alert','platform_alert'].includes(protection?.kind)){
      if(protection.task_id&&['employee','personal_conversation','service_task'].includes(protection.kind))await this.checkManaged(String(protection.task_id));
      const guard=()=>{this.source(event);if(this.stopped)fail(409,'channel_stopped');};
      const verify=async()=>{
        if(['service_binding','service_task','channel_schedule','channel_event_subscription'].includes(String(protection.kind))&&protection.binding_id){
          const binding=await this.serviceBindings.get(String(protection.chat_id));
          if(!binding||binding.id!==protection.binding_id)fail(409,'conversation_source_changed');
          await this.serviceBindings.verifyRole(binding!);
        }else if(protection.turn_id&&['employee','personal_conversation'].includes(String(protection.kind))){
          const [turn]=await this.store.pg.sql`SELECT state,fence,reply FROM role_conversation_turns WHERE id=${String(protection.turn_id)}`;
          if(turn?.state!=='completed'||turn.reply===null||turn.fence!==protection.source_fence)fail(409,'conversation_source_changed');
        }
        guard();
        // A start request notice (#933): still the person's own chat, through an application allowed for the repository, and a
        // notice for super administrators only while the recipient still is one.
        if(protection.kind==='onboarding_request'){
          const chat=await this.employees.chat(String(protection.chat_id));await this.schedules.owner(chat,String(protection.principal_id));
          const tenants=this.applicationTenants(chat);if(tenants.length&&!tenants.includes(String(protection.tenant)))fail(403,'channel_application_tenant_mismatch');
          if(protection.audience==='super_admin'&&!(this.store.directory.userOfPrincipal(String(protection.principal_id))?.role==='super_admin'&&this.store.directory.userOfPrincipal(String(protection.principal_id))?.active))fail(403,'super_admin_required');
          return;
        }
        // Operational alert to a bound group's active maintainer: recheck private-chat ownership and group binding owner.
        if(protection.kind==='group_failure_alert'){
          const dmChat=await this.employees.chat(String(protection.chat_id));await this.schedules.owner(dmChat,String(protection.principal_id));
          if(!this.store.directory.activePerson(String(protection.principal_id)))fail(403,'principal_inactive');
          const currentBinding=await this.serviceBindings.get(String(protection.group_chat_id));
          if(!currentBinding||currentBinding.id!==protection.binding_id||currentBinding.owner_id!==protection.principal_id)fail(409,'conversation_source_changed');
          return;
        }
        // Platform-wide operational alert: recheck personal chat ownership, platform-scope app, active super_admin role and
        // the recipient's own switch. A recovery waits for its alert and is dropped when that alert was never delivered.
        if(protection.kind==='platform_alert'){
          const dmChat=await this.employees.chat(String(protection.chat_id));await this.schedules.owner(dmChat,String(protection.principal_id));
          if(this.applicationTenants(dmChat).length>0)fail(403,'channel_application_tenant_mismatch');
          const recipient=this.store.directory.userOfPrincipal(String(protection.principal_id));
          if(!(recipient?.role==='super_admin'&&recipient?.active))fail(403,'super_admin_required');
          if(!await receivesPlatformAlerts(this.store,String(protection.principal_id)))fail(403,'platform_alert_turned_off');
          if(protection.state==='recovered'){
            const alert=await platformAlertDelivery(this.store,String(protection.principal_id),String(protection.alert_key),String(protection.incident_id));
            if(alert==='pending')fail(503,'platform_alert_pending');
            if(alert==='failed')fail(409,'platform_alert_not_delivered');
          }
          return;
        }
        if(protection.kind==='channel_schedule'){await this.schedules.guardDelivery(protection);return;}
        if(protection.kind==='channel_event_subscription'){await this.eventSubscriptions.guardDelivery(protection);return;}
        // A project delivery weekly report (#42 4b): still the configured project, target group and revision, and the
        // group binding still active, enabled and able to read this project. Any change drops the old report, never reroutes.
        if(protection.kind==='delivery_weekly_report'){
          const repoId=String(protection.repository_id??protection.project_id??'');
          const settings=await getDeliveryWeeklyReportSettings(this.store,repoId);
          if(!settings.enabled||settings.chat_id!==String(protection.chat_id)||settings.binding_id!==String(protection.binding_id)||settings.revision!==Number(protection.config_revision))fail(409,'delivery_weekly_report_config_changed');
          const targetError=await deliveryWeeklyReportTargetError(this.store,repoId,String(protection.chat_id),String(protection.binding_id),this);
          if(targetError)fail(409,targetError);
          return;
        }
        if(protection.kind==='personal_task'){await this.personalTaskAllowed(protection);return;}
        if(protection.kind==='service_task'){
          const binding=await this.serviceBindings.get(protection.chat_id);
          if(!binding||binding.id!==protection.binding_id)fail(409,'conversation_source_changed');
          await this.serviceBindings.assertUsable(binding!);
          if(!this.serviceBindings.reachable(binding!,protection.project_id,['tasks.read']))fail(403,'channel_service_scope_paused');
          const task=await readTask(this.store,String(protection.task_id));if(!task)fail(404,'task_not_found');this.resultAuthority(task!);
          if(protection.turn_id){
            if(binding!.revision!==protection.binding_revision)fail(409,'conversation_source_changed');
            await this.serviceTurnLive(protection);
          }
          return;
        }
        // Groups are no longer sent a capability card when their binding changes (#1123 follow-up): the bot speaks in a group
        // only when someone there addresses it. A card queued before the change is dropped, never sent.
        if(protection.kind==='service_binding_notice')fail(409,'conversation_source_changed');
        if(protection.kind==='service_binding'){
          const binding=await this.serviceBindings.get(protection.chat_id);
          if(!binding||binding.id!==protection.binding_id||binding.revision!==protection.binding_revision)fail(409,'conversation_source_changed');
          await this.serviceBindings.assertUsable(binding!);
          await this.serviceTurnLive(protection);
          return;
        }
        if(protection.kind==='personal_conversation')await this.employees.guardPersonal(protection.chat_id,protection.principal_id,protection.source_message);
        else{const grant=(await channelGet(this.store, 'SELECT * FROM channel_employee_grants WHERE id=?',protection.grant_id));
          if(!grant||grant.chat_id!==protection.chat_id||grant.project_id!==protection.project_id||grant.principal_id!==protection.principal_id||grant.revision!==protection.grant_revision)fail(403,'channel_employee_source_mismatch');
          await this.employees.assertGrant(grant!);if(!protection.task_id)await this.employees.caller(grant!.chat_id,grant!.project_id,protection.source_message);}
        if(protection.task_id){const task=await readTask(this.store,String(protection.task_id));if(!task)fail(404,'task_not_found');this.resultAuthority(task!);}
        if(protection.source_fence&&await this.businessFence((await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?',protection.chat_id))!)!==protection.source_fence)fail(409,'conversation_source_changed');
      };
      await verify();
      const remote=await this.sendParts(row,event,delivery,protection,guard,async(remote,part)=>{
        // Private timer/event-subscription results, operational alerts and private-chat task results are personal replies: they join no group's context.
        if(protection.kind==='personal_task'||protection.kind==='onboarding_request'||protection.kind==='group_failure_alert'||protection.kind==='platform_alert'||(protection.kind==='channel_schedule'||protection.kind==='channel_event_subscription')&&!protection.binding_id)return;
        const chat=(await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?',protection.chat_id))!;
        const content=part.message_type==='post'?String((part.content.zh_cn as any)?.content?.[0]?.[0]?.text??''):part.message_type==='image'?'[图片附件]':part.message_type==='file'?'[文件附件]':cardText(part.content);
        const replied=part.reply_to?(await channelGet(this.store, 'SELECT root_id,thread_id FROM channel_messages WHERE chat_id=? AND message_id=?',chat.id,part.reply_to)):undefined;
        const parentId=part.reply_to??'';
        const rootId=part.reply_to?String(replied?.root_id||part.reply_to):'';
        const threadId=part.reply_to&&part.reply_in_thread?String(part.reply_thread_id||replied?.thread_id||''):'';
        // The sent message and its scope commit together: a reader of the ledger never sees the message without its scope.
        await channelTransaction(this.store,async()=>{
        await this.ledger.merge(chat,{message_id:remote,sender_id:c.bot_open_id,sender_tenant:c.installation_tenant,sender_type:'app',message_type:part.message_type??'interactive',content,raw_content:JSON.stringify(part.content),created_at:Date.now(),updated_at:Date.now(),parent_id:parentId,root_id:rootId,thread_id:threadId,deleted:false},'live');
        const fence=protection.source_fence??await this.serviceBindings.fence(chat.id);
        await channelRun(this.store, 'INSERT INTO channel_message_scopes(chat_id,message_id,project_id,fence) VALUES(?,?,?,?) ON CONFLICT(chat_id,message_id) DO UPDATE SET project_id=excluded.project_id,fence=excluded.fence',chat.id,remote,['service_binding','service_task','channel_schedule','channel_event_subscription','delivery_weekly_report'].includes(protection.kind)?bindingScope(protection.binding_id):protection.project_id,fence);
        });
      },verify);
      // A private timer or event subscription result is a personal reply: it is not part of any group's context.
      if((protection.kind==='channel_schedule'||protection.kind==='channel_event_subscription')&&!protection.binding_id){if(!this.stopped)await channelRun(this.store, "UPDATE channel_outbox SET state='sent',last_error=NULL,remote_message_id=? WHERE id=?",remote,row.id);return;}
      if(!this.stopped)await channelRun(this.store, "UPDATE channel_outbox SET state='sent',last_error=NULL,remote_message_id=? WHERE id=?",remote,row.id);return;
    }
    const actor = protection ? await this.actor(event) : undefined;
    const guard = () => {
      const current = this.source(event);
      if (this.stopped || current.credential_ref !== c.credential_ref) fail(403, 'channel_connector_changed');
      if (protection && actor) {
        assertCurrent(actor);
        if (actor.principal_id !== protection.principal_id || protection.authorization_revision && actor.authorization_revision !== protection.authorization_revision) fail(403, 'authorization_changed');
        if(protection.project_id)this.management.service.authorizedProject(actor, protection.project_id);
        // Protected group replies come only from service bindings now; an older queued project reply to a group is not sent.
        if (event.chat_type === 'group' && delivery.receive_id_type === 'chat_id') fail(403, 'channel_group_reply_retired');
      }
    };
    const verify = async () => {
      guard();
      // A progress message (#435) is sent only while its management turn runs or after it completed, never once stopped:
      // read before each part (sendParts) and each update (the adapter's guard).
      if (protection && actor && protection.stage) await this.managementTurnLive(String(protection.management_message));
      if (protection && actor && protection.personal_chat) {
        await this.employees.guardPersonal(protection.personal_chat,actor.principal_id,protection.source_message);
        if((await channelGet(this.store, 'SELECT context_revision FROM channel_chats WHERE id=?',protection.personal_chat))?.context_revision!==protection.context_revision)fail(409,'conversation_source_changed');
      }
    };
    await verify();
    const adapter = this.adapter(c, verify), remote = delivery.message_id ? await adapter.update(delivery) : await this.sendParts(row,event,delivery,protection,guard,undefined,verify);
    if (!this.stopped) await channelRun(this.store, "UPDATE channel_outbox SET state='sent',last_error=NULL,remote_message_id=? WHERE id=?", remote, row.id);
  }
  /**
   * Who an outgoing message may really mention (#1529): only the group assistant's own writing in its group (replies, progress
   * messages, timer results) mentions current members or the sender it answers. Private chats, task results and notices get a
   * gate that admits nobody, so their mentions read as plain text.
   */
  private async mentionGate(event: ChannelEvent, protection: Json | undefined, text: string): Promise<MentionGate> {
    const own = protection?.kind === 'service_binding'
      || protection?.kind === 'channel_schedule' && !!protection.binding_id
      || protection?.kind === 'channel_event_subscription' && !!protection.binding_id
      || protection?.kind === 'service_task' && !!protection.turn_id;
    const chat = own && event.chat_type === 'group' ? (await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?', String(protection!.chat_id))) : undefined;
    const req = protection?.requester && typeof protection.requester === 'object' ? protection.requester as { id?: unknown; tenant?: unknown } : undefined;
    const sender = event.actor_id
      ? { id: event.actor_id, tenant: event.actor_tenant }
      : (typeof req?.id === 'string' && req.id ? { id: req.id, tenant: String(req.tenant ?? '') } : undefined);
    return chat ? await this.members.mentionGate(chat, sender, text) : new MentionGate();
  }
  /** One durable receipt and UUID per text chunk/resource. Uploading again is safe; sending an unknown part outside its dedup window is not. */
  private async sendParts(row:Row,event:ChannelEvent,delivery:ChannelDelivery,protection:Json|undefined,guard:()=>void,record?:(remote:string,part:ChannelDelivery)=>Promise<void>,verifyTurn?:()=>Promise<void>):Promise<string>{
    const store=this.store,elements=delivery.content.elements as any[]|undefined;
    // Mentions are decided once, when the parts are first written; a retry sends exactly those parts.
    const mentions=!(await channelGet(store, 'SELECT 1 FROM channel_outbox_parts WHERE outbox_id=?',row.id))?await this.mentionGate(event,protection,String(elements?.[0]?.text?.content??'')):undefined;
    if(mentions)await channelTransaction(store, async () => {
      if(await channelGet(store,'SELECT 1 FROM channel_outbox_parts WHERE outbox_id=?',row.id))return;
      const parts:{delivery:ChannelDelivery;resource_id?:string;legacy?:boolean;card_id?:string;fallback?:string}[]=[];
      // A pre-upgrade send may already have reached Feishu with the old UUID and interactive payload.
      if(row.attempts>0&&delivery.format_version!==2){parts.push({delivery:{...delivery,resources:undefined,message_type:'interactive'},legacy:true});}
      else if(delivery.rich_card){parts.push({delivery:{...delivery,resources:undefined,message_type:'interactive'},...(delivery.card_id?{card_id:delivery.card_id}:{}),...(delivery.card_fallback?{fallback:delivery.card_fallback}:{})});}
      else if(elements?.some(el=>el.tag==='action'&&el.actions?.some((a:any)=>a.value))){parts.push({delivery:{...delivery,resources:undefined,message_type:'interactive'}});}
      else{
        let value=String(elements?.[0]?.text?.content??'');
        for(const el of elements??[])for(const action of el.actions??[])if(typeof action.url==='string'&&/^https?:\/\//.test(action.url))value+='\n\n['+String(action.text?.content??'登录后台查看')+']('+action.url+')';
        for(const content of markdownPosts(publicText(value, configuredRedactor(store)),this.options.origin,mentions))parts.push({delivery:{...delivery,resources:undefined,content,message_type:'post'}});
      }
      for(const id of delivery.resources??[])parts.push({delivery:{...delivery,resources:undefined,content:{}},resource_id:id});
      for(const [i,part] of parts.entries())await channelRun(store, 'INSERT INTO channel_outbox_parts(outbox_id,part,payload,first_attempt) VALUES(?,?,?,?)',row.id,i,store.secrets.seal(part,'channel-outbox-part:'+row.id+':'+i),part.legacy?row.created_at:null);
    });
    const targetChatId = String(protection?.chat_id ?? protection?.personal_chat ?? '')
      || String((await channelGet(store, 'SELECT id FROM channel_chats WHERE provider=? AND app_id=? AND installation_tenant=? AND chat_id=?',
        event.provider, event.app_id, event.installation_tenant, event.chat_id))?.id ?? '');
    const targetVisibility = event.chat_type === 'group' && protection?.binding_id
      ? { projects: [bindingScope(String(protection.binding_id))], ...(protection.source_fence !== undefined ? { fence: String(protection.source_fence) } : {}) }
      : {};
    let last = '', droppedReplyTo: string | undefined;
    for(const part of (await channelAll(store, 'SELECT * FROM channel_outbox_parts WHERE outbox_id=? ORDER BY part',row.id))){
      if(part.state==='sent'){last=part.remote_id;continue;}
      await verifyTurn?.();guard();
      // Feishu's UUID only deduplicates for one hour. After that, an unknown send needs human reconciliation, never a fresh UUID.
      const checkUnknownWindow = () => {
        if (part.first_attempt && Date.now() - part.first_attempt > 55 * 60_000) fail(409, 'channel_delivery_unknown');
      };
      checkUnknownWindow();
      const payload=store.secrets.open(part.payload,'channel-outbox-part:'+row.id+':'+part.part) as any, next=payload.delivery as ChannelDelivery;
      const persistPart = async () => {
        await channelRun(store, 'UPDATE channel_outbox_parts SET payload=? WHERE outbox_id=? AND part=?',
          store.secrets.seal(payload, 'channel-outbox-part:' + row.id + ':' + part.part), row.id, part.part);
      };
      const stripReplyTarget = async (reason: 'ledger_revalidated' | 'feishu_rejected') => {
        delete next.reply_to;
        delete next.reply_in_thread;
        delete next.reply_thread_id;
        await persistPart();
        console.warn('feishu_reply_target_fallback', { outbox_id: row.id, part: part.part, chat_id: targetChatId || null, reason, mode: 'main_stream' });
      };
      // Re-check any selected reply target against the current local visible ledger right before sending this part (#1385).
      // Keep the part's original UUID intact across target fallbacks so an ambiguous prior attempt is deduplicated by Feishu
      // instead of sending a second copy; a definitive rejection never consumes the UUID.
      if (next.reply_to) {
        if (droppedReplyTo && next.reply_to === droppedReplyTo) {
          await stripReplyTarget('feishu_rejected');
        } else if (targetChatId) {
          const currentTarget = {
            reply_to: next.reply_to,
            reply_in_thread: !!next.reply_in_thread,
            ...(next.reply_thread_id ? { thread_id: next.reply_thread_id } : {}),
          };
          const revalidated = await revalidateReplyTarget(store, targetChatId, currentTarget, targetVisibility);
          if (!revalidated) {
            await stripReplyTarget('ledger_revalidated');
          } else if (revalidated.reply_to !== next.reply_to || revalidated.reply_in_thread !== !!next.reply_in_thread || revalidated.thread_id !== next.reply_thread_id) {
            next.reply_to = revalidated.reply_to;
            next.reply_in_thread = revalidated.reply_in_thread;
            if (revalidated.thread_id) next.reply_thread_id = revalidated.thread_id;
            else delete next.reply_thread_id;
            await persistPart();
            console.warn('feishu_reply_target_fallback', { outbox_id: row.id, part: part.part, chat_id: targetChatId, reason: 'ledger_revalidated', mode: 'reanchored' });
          }
        }
      }
      // The resource part's own checks, read again before each request that uses it.
      const checkResource=async()=>{
        guard();const resource=(await channelGet(store, 'SELECT * FROM channel_resources WHERE id=?',payload.resource_id));
        const chat=resource&&(await channelGet(store, 'SELECT * FROM channel_chats WHERE id=?',resource.chat_id));
        if(!resource||!chat||chat.connector_id!==event.connector_id||chat.chat_id!==event.chat_id||chat.app_id!==event.app_id||chat.installation_tenant!==event.installation_tenant)fail(403,'channel_resource_scope_changed');
        const message=(await channelGet(store, 'SELECT deleted,sensitive FROM channel_messages WHERE chat_id=? AND message_id=?',resource!.chat_id,resource!.message_id));
        if(!message||message.deleted||message.sensitive)fail(403,'channel_resource_unavailable');
        if(resource!.kind==='artifact'&&resource!.fence!==protection?.resource_fence)fail(403,'channel_resource_scope_changed');
        if(resource!.project_id){
          if(event.chat_type==='group'){
            const binding=await this.serviceBindings.active(chat!.id);if(!binding||!this.serviceBindings.reachable(binding,resource!.project_id,['tasks.read']))fail(403,'channel_resource_scope_changed');
          }else{
            const actor=this.personalActor(String(protection?.principal_id),chat!,'im');
            await this.management.service.scope(actor,resource!.project_id);
          }
        }
        if(event.chat_type==='group'){
          const scopes=protection?.binding_id?[bindingScope(String(protection.binding_id))]:[];
          if(!((await this.ledger.query(chat!.id,{message_id:resource!.message_id,limit:1},scopes,String(protection?.source_fence??''))).messages as Json[]).length)fail(403,'channel_resource_scope_changed');
        }
        return resource!;
      };
      if(payload.resource_id){
        const resource=await checkResource();
        if(!next.message_type){
          const file=await this.media.bytes(resource,guard,async()=>{await checkResource();});
          await checkResource();
          const key=await this.adapter(this.source(event),guard).upload(file.data,file.name,file.mime,file.image);
          await checkResource();next.message_type=file.image?'image':'file';next.content={ [file.image?'image_key':'file_key']:key };
          await persistPart();
        }
      }
      checkUnknownWindow();
      await channelRun(store, "UPDATE channel_outbox_parts SET state='sending',first_attempt=coalesce(first_attempt,?) WHERE outbox_id=? AND part=?",Date.now(),row.id,part.part);
      const check=async()=>{await verifyTurn?.();guard();if(payload.resource_id)await checkResource();};
      const partUuid = digest(payload.legacy ? row.id : row.id + ':' + part.part);
      const deliverPart = async (targetDelivery: ChannelDelivery): Promise<string> => {
        try {
          // The adapter checks right before the request, after its token exchange: a change meanwhile stops the send.
          const remote = await this.adapter(this.source(event), check).send(targetDelivery, partUuid);
          if (this.stopped) fail(409, 'channel_stopped');
          await channelTransaction(store, async () => {
            await channelRun(store, "UPDATE channel_outbox_parts SET state='sent',remote_id=? WHERE outbox_id=? AND part=?", remote, row.id, part.part);
            if (payload.card_id) await this.cards.attachMessage(String(payload.card_id), remote, row.id);
            await record?.(remote, targetDelivery);
          });
          return remote;
        } catch (error) {
          // If Feishu definitively rejected a rich Card JSON 2.0 (HTTP 400 / card schema error), degrade gracefully to native post Markdown.
          if (!(error instanceof HttpError && error.code === 'channel_card_rejected' && targetDelivery.rich_card)) throw error;
          const fallbackText = String(payload.fallback || cardText(targetDelivery.content));
          const fallbackPosts = markdownPosts(publicText(fallbackText, configuredRedactor(store)), this.options.origin, await this.mentionGate(event, protection, fallbackText));
          const sentFallbacks: { id: string; part: ChannelDelivery }[] = [];
          for (let fi = 0; fi < fallbackPosts.length; fi++) {
            const fallbackPart: ChannelDelivery = { ...targetDelivery, rich_card: undefined, card_id: undefined, card_fallback: undefined, content: fallbackPosts[fi]!, message_type: 'post' };
            const fallbackKey = digest(row.id + ':' + part.part + ':fallback:' + fi);
            await check();
            const sentId = await this.adapter(this.source(event), check).send(fallbackPart, fallbackKey);
            sentFallbacks.push({ id: sentId, part: fallbackPart });
          }
          if (this.stopped) fail(409, 'channel_stopped');
          const finalId = sentFallbacks.at(-1)?.id ?? '';
          await channelTransaction(store, async () => {
            await channelRun(store, "UPDATE channel_outbox_parts SET state='sent',remote_id=? WHERE outbox_id=? AND part=?", finalId, row.id, part.part);
            for (const item of sentFallbacks) await record?.(item.id, item.part);
          });
          return finalId;
        }
      };
      try {
        last = await deliverPart(next);
      } catch (error) {
        // If Feishu definitively rejected the reply target (e.g. withdrawn remotely before recall arrived locally), retry once directly to the main stream.
        if (!(error instanceof HttpError && error.code === 'channel_reply_target_rejected' && next.reply_to)) throw error;
        droppedReplyTo = next.reply_to;
        await stripReplyTarget('feishu_rejected');
        last = await deliverPart(next);
      }
    }
    return last;
  }
  async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.busy) {
      const now = Date.now();
      if (now - this.lastBusyReactionAt >= 250) {
        this.lastBusyReactionAt = now;
        void this.sources().then(() => this.reactions.tick()).catch(() => {});
      }
      if (!this.started || now - this.lastSourcesProbeAt >= 5000) {
        this.lastSourcesProbeAt = now;
        void this.followSources().catch(() => {});
      }
      return;
    }
    this.busy = true;
    try {
      await this.sources();
      const now = Date.now();
      // Local writes reload via onChannelSources and cross-process writes notify channel_sources; periodic hashing is a 5 s safety net.
      const checkSources = !this.started || !this.sourcesSeen || now - this.lastSourcesProbeAt >= 5000;
      if (checkSources) this.lastSourcesProbeAt = now;
      // One round trip finds the tick's work: waiting inbox events, due outbox messages, due reactions, unsettled task
      // results, and (periodically) whether the guard view changed. An idle tick reads nothing else.
      const [probe] = await this.store.pg.sql.unsafe(`SELECT
        (SELECT coalesce(json_agg(i ORDER BY i.created_at, i.seq), '[]') FROM (SELECT * FROM channel_inbox
          WHERE state IN ('queued','submitted') ORDER BY created_at, seq LIMIT 50) i) AS inbox,
        EXISTS(SELECT 1 FROM channel_outbox WHERE state IN ('queued','retry','sending') AND GREATEST(next_attempt, profile_deferred_until)<=$1) AS outbox,
        EXISTS(SELECT 1 FROM channel_reactions WHERE state IN ('pending','adding','active','removing') AND next_attempt<=$1) AS reactions,
        coalesce((SELECT max(id) FROM channel_task_results)>(SELECT sequence FROM channel_result_cursor WHERE id=1), false) AS results,
        (coalesce((SELECT max(id) FROM channel_event_feed)>coalesce((SELECT sequence FROM event_feed_cursors WHERE consumer_id='channel_event_subscriptions'), 0), false)
          OR EXISTS(SELECT 1 FROM channel_event_task_queue WHERE state='pending' AND next_attempt<=$1)
          OR EXISTS(SELECT 1 FROM channel_event_deliveries WHERE state='pending' AND deliver_after<=$1)) AS event_subs,
        EXISTS(SELECT 1 FROM channel_schedule_runs WHERE state='running' AND pending_dispatch=1) AS pending_schedules,
        ${checkSources ? sourcesFingerprint : 'NULL::text'} AS sources`, [now] as never) as unknown as { inbox: Row[] | string; outbox: boolean; reactions: boolean; results: boolean; event_subs: boolean; pending_schedules: boolean; sources: string | null }[];
      if (checkSources && probe!.sources !== null && probe!.sources !== this.sourcesSeen) await this.loadSources(probe!.sources);
      if (probe!.reactions) void this.reactions.tick().catch(() => {});
      if (probe!.event_subs) void this.eventSubscriptions.tick().catch(() => {});
      if (probe!.pending_schedules) void this.schedules.tick().catch(() => {});
      const inbox = (typeof probe!.inbox === 'string' ? JSON.parse(probe!.inbox) as Row[] : probe!.inbox).map(({ seq: _, ...row }) => row as Row);
      let handled = false;
      for (const row of inbox) {
        if (this.stopped) return;
        // Safe shutdown (#1463): accepted messages wait while paused; replies of finished turns still go out.
        if(row.state==='queued'&&safeShutdown.pausing)continue;
        const chat=row.state==='queued'&&row.chat_ref?String(row.chat_ref):undefined;
        // While the chat's turn or GitHub check runs and no turn takes messages in, process would only put the message
        // back: it waits unclaimed instead of showing as running between ticks (#857). An opening turn takes it in.
        if(chat&&this.business.has(chat)&&!this.turnMessages.accepting(chat))continue;
        // Opening a turn may have claimed later rows from this snapshot already. A chat's messages start in the order they
        // arrived: one this tick's snapshot missed (a turn that ended while the tick awaited returned it) goes first, and this
        // one joins its turn or follows it (#458). One query reads both.
        const fresh=await channelGet(this.store, `SELECT i.state,(SELECT q.id FROM channel_inbox q WHERE q.chat_ref=i.chat_ref AND q.state='queued'
          ORDER BY q.created_at,q.seq LIMIT 1) AS first FROM channel_inbox i WHERE i.id=?`,row.id);
        if(fresh?.state!==row.state)continue;
        if(chat&&fresh!.first!==row.id)continue;
        handled = true;
        try {
          if (row.state === 'submitted') await this.result(row);
          else {
            // The claim: a row another tick or process took first is left to it.
            if (!(await channelRun(this.store, "UPDATE channel_inbox SET state='running' WHERE id=? AND state='queued'", row.id)).changes) continue;
            await this.process(row);
          }
        } catch (error) {
          if (this.stopped) return;
          if(row.state==='submitted')await this.turnMessages.release(row.message_id);
          const code = errorCode(error);
          if (!(error instanceof HttpError || error instanceof TaskError)) {
            console.error('[channels] unexpected inbox error:', {
              chat_id: chat ?? null,
              inbox_id: String(row.id),
              code,
              detail: unexpectedErrorSummary(error, [configuredRedactor(this.store)]),
            });
          }
          await channelRun(this.store, "UPDATE channel_inbox SET state='failed',error=? WHERE id=?", code, row.id);
          // Stable public diagnostics never contain request contents, project data or credentials.
          const e = this.store.secrets.open(row.payload, 'channel-event:' + row.id) as unknown as ChannelEvent;
          // A group message nobody addressed to the bot fails silently: only the inbox record keeps the fault.
          if (e.chat_type === 'group' && !e.addressed && !directMention(e)) continue;
          try {
            this.source(e);
            const code = errorCode(error);
            if (e.chat_type === 'p2p') {
              if (code === 'external_binding_required') {
                await this.queueBindingPrompt(e, row.id + ':error', row.id);
              } else if (code === 'binding_wrong_connector') {
                await this.queueWrongConnectorCard(e, error instanceof HttpError ? error.detail : undefined, row.id + ':error', row.id);
              } else if (['binding_code_invalid', 'binding_expired', 'binding_replayed', 'binding_superseded', 'binding_session_changed'].includes(code)) {
                const bindUrl = this.bindConsoleUrl(e.connector_id);
                await this.queue(e, card(managementFailure(code), bindUrl || undefined, undefined, '前往控制台获取绑定码'), row.id + ':error', row.id);
              } else if (code === 'channel_application_tenant_forbidden') {
                const c = this.connectors.get(e.connector_id);
                const orgNames = applicationOrganizationsView(this.store, c).map(o => o.name);
                const text = orgNames.length > 1
                  ? `这个飞书机器人仅限指定组织（${orgNames.join('、')}）使用，经它只能使用你在这些组织内的权限，而你在这些组织中还没有可访问的项目。请改用其他机器人，或请组织管理员为你授权。`
                  : managementFailure(code);
                await this.queue(e, card(text, this.url()), row.id + ':error', row.id);
              } else {
                await this.queue(e, card(managementFailure(code), this.url()), row.id + ':error', row.id);
              }
            } else {
              await this.queue(e, card('未执行或无法展示：' + code + '。请登录后台检查；绑定需在私聊发起。', this.url()), row.id + ':error', row.id);
            }
          } catch { /* An uninstalled connector cannot send. */ }
        }
      }
      if (this.stopped) return;
      // What the events above queued goes out in this tick too.
      if (probe!.outbox || handled) for (const due of (await channelAll(this.store, "SELECT id FROM channel_outbox WHERE state IN ('queued','retry','sending') AND GREATEST(next_attempt, profile_deferred_until)<=? ORDER BY GREATEST(next_attempt, profile_deferred_until),created_at LIMIT 20", Date.now()))) {
        if (this.stopped) return;
        const row = await this.claimOutbox(String(due.id));
        if (!row) continue;
        try { await this.deliver(row); } catch (error) {
          if (this.stopped) return;
          const resultEvent=await channelGet(this.store, 'SELECT * FROM channel_task_results WHERE outbox_id=?',row.id);
          const retry = resultEvent ? this.retryResult(error) : error instanceof HttpError && error.status >= 500 && row.attempts < 4;
          if(resultEvent)await this.resultFailure(resultEvent,error,!retry,'delivery');
          await channelRun(this.store, 'UPDATE channel_outbox SET state=?,last_error=?,next_attempt=? WHERE id=?', retry ? 'retry' : 'failed', errorCode(error), Date.now() + 1000 * 2 ** Math.min(row.attempts, 6), row.id);
          await channelRun(this.store, 'UPDATE channel_connectors SET last_error=? WHERE id=?', errorCode(error), row.connector_id);
          if(!retry){
            const payload=this.store.secrets.open(row.payload,'channel-outbox:'+row.id) as any;
            // A changed source can invalidate a completed draft before its first delivery. Return its unanswered inputs,
            // but never auto-repeat a final answer that already has a confirmed sent part.
            const turn=payload.protection?.turn_id??payload.protection?.management_message;
            if(turn&&!payload.protection?.stage&&/changed|inactive|mismatch|revoked|forbidden|stopped|unavailable/.test(errorCode(error))&&
              !(await channelGet(this.store, "SELECT 1 FROM channel_outbox_parts WHERE outbox_id=? AND state='sent'",row.id)))await this.turnMessages.release(turn,true);
            if(payload.delivery.resources?.length){
              const code=errorCode(error),notice=code==='channel_resource_permission_required'?'附件未全部送达。请管理员在控制台飞书连接设置中补齐图片与文件权限，并在飞书发布生效后重新请求发送。'
                :code==='channel_delivery_unknown'?'部分消息或附件的送达结果无法确认，自动重发已停止。请管理员核对原会话与控制台的逐项发送记录，避免重复发送。'
                :code==='channel_resource_too_large'?'附件超过大小限制：接收最多 100 MiB，发送图片最多 10 MiB、文件最多 30 MiB。已确认送达的部分会保留，请缩小附件后重新请求。'
                :'附件发送未全部确认；已确认送达的部分会保留。请先核对原会话和控制台发送记录，再处理剩余附件，避免重复发送。';
              await this.queue(payload.event,card(notice),row.id+':delivery-notice',row.source_event,payload.protection);
            }
          }
        }
      }
      if (this.stopped) return;
      // A tick that handled events reads the cursor again; an idle one has the probe's answer.
      if (handled) await this.processTaskResults(); else if (probe!.results) await this.processTaskResults(true);
      if (handled && !probe!.reactions) void this.reactions.tick().catch(() => {});
      await this.resultHistoryWrites;
      const active = inbox.length > 0 || probe!.outbox || probe!.reactions || probe!.results || probe!.event_subs || probe!.pending_schedules || handled
        || this.business.size > 0 || this.taskResultRuns.size > 0 || this.reactions.hasActive();
      if (active) {
        this.lastWorkAt = Date.now();
        this.idleStep = 0;
        this.nextPollAt = 0;
      } else if (this.started && !this.stopped) {
        const idleDelays = [100, 250, 500, 1000, 2000];
        if (Date.now() - this.lastWorkAt < 3000) {
          this.idleStep = 0;
          this.nextPollAt = 0;
        } else {
          this.idleStep = Math.min(this.idleStep + 1, idleDelays.length - 1);
          this.nextPollAt = Date.now() + idleDelays[this.idleStep]!;
        }
      }
    } catch (error) {
      // A tick that a close overtook between its awaits finds the store closed: nothing is left to do.
      if (!this.stopped) throw error;
    } finally {
      this.busy = false;
    }
  }
  /**
   * Takes one due outbox row for sending, or undefined when another sender has it. The row's next_attempt is its lease
   * while it is sending: a sender that stopped without a verdict (a crash) leaves it to expire, and the row is taken again
   * with the part receipts and Feishu UUIDs that make a repeated send safe. The returned row counts the attempts before
   * this one.
   */
  private async claimOutbox(id: string, now = Date.now()): Promise<Row | undefined> {
    // One statement: a second sender waits on the row lock and then finds the lease in the future.
    const [claimed] = (await channelRun(this.store, `UPDATE channel_outbox SET state='sending',attempts=attempts+1,next_attempt=? WHERE id=?
      AND state IN ('queued','retry','sending') AND GREATEST(next_attempt, profile_deferred_until)<=? RETURNING *`, now + outboxLease, id, now)).rows;
    return claimed && { ...claimed, attempts: Number(claimed.attempts) - 1 };
  }
  /** Pending results have independent retry clocks; a failing old result never blocks later cards or other groups. */
  private async processTaskResults(behind?:boolean):Promise<void> {
    // Every result that is not settled lies above the cursor: with none there, a tick takes no transaction (it runs every
    // 100 ms). The tick's probe has read this already.
    if(behind===undefined)[{behind}]=await this.store.pg.sql`SELECT coalesce((SELECT max(id) FROM channel_task_results)>(SELECT sequence FROM channel_result_cursor WHERE id=1),false) AS behind`;
    if(!behind)return;
    const seenTasks=new Set<string>();
    for(const event of await channelAll(this.store, "SELECT * FROM channel_task_results WHERE id>(SELECT sequence FROM channel_result_cursor WHERE id=1) AND state='pending' AND next_attempt<=? ORDER BY id LIMIT 50",Date.now())){
      if(this.stopped)break;
      const taskId=String(event.task_id);
      if(seenTasks.has(taskId))continue;
      seenTasks.add(taskId);
      await this.checkManaged(taskId);
      if(this.stopped)break;
      const serviceLink=(await channelGet(this.store, 'SELECT * FROM channel_service_tasks WHERE task_id=?',event.task_id));
      if(serviceLink){
        let launch:(()=>void)|undefined;
        try{await channelTransaction(this.store, async()=>{launch=await this.prepareServiceTaskResult(event,serviceLink);});}
        catch(error){
          try{await this.resultFailure(event,error,!this.retryResult(error),'queue');}
          catch{console.error('channel_result_failure_record_failed',{task_id:event.task_id,result_id:event.id,error_code:errorCode(error)});break;}
        }
        // Start immediately so exclusive(chat.id) marks this group busy before any later event for the same chat runs.
        if(launch&&!this.stopped)launch();
        continue;
      }
      // A private-chat result's card lists the task's deliveries, which are read before the transaction that queues it.
      let personalCard:{stateKey:string;card:Json}|undefined;
      try{personalCard=await this.personalTaskCard(event);}
      catch(error){
        try{await this.resultFailure(event,error,!this.retryResult(error),'queue');}
        catch{console.error('channel_result_failure_record_failed',{task_id:event.task_id,result_id:event.id,error_code:errorCode(error)});break;}
        continue;
      }
      if(this.stopped)break;
      try{await channelTransaction(this.store, async () => {
        const pendingRows=await channelAll(this.store, "SELECT id FROM channel_task_results WHERE task_id=? AND state='pending' ORDER BY id FOR UPDATE",event.task_id);
        const pendingIds=pendingRows.map(r=>Number(r.id));
        if(!pendingIds.includes(Number(event.id)))return;
        const state=await this.taskForResult(event.task_id);
        if(state.kind==='resumed'){
          await channelRun(this.store, "UPDATE channel_task_results SET state='suppressed',outbox_id=NULL,last_error=? WHERE id=ANY(?::bigint[]) AND state='pending'",'task_result_superseded',pendingIds);
          this.resultHistory(event,'suppressed','task_result_superseded','queue');
          return;
        }
        if(state.kind==='missing'){
          await channelRun(this.store, "UPDATE channel_task_results SET state='suppressed',outbox_id=NULL,last_error=NULL WHERE id=ANY(?::bigint[]) AND state='pending'",pendingIds);
          this.resultHistory(event,'suppressed','task_result_destination_unavailable','queue');
          return;
        }
        const personal=await channelGet(this.store, 'SELECT * FROM channel_personal_tasks WHERE task_id=?',event.task_id);
        // Task state changed between building the card and locking the pending row: defer one tick to render the latest state.
        if(personal&&(!personalCard||personalCard.stateKey!==this.taskStateKey(state.task)))return;
        const outbox=await this.queueTaskResult(event,state.task,personal,personalCard?.card);
        await channelRun(this.store, "UPDATE channel_task_results SET state=?,outbox_id=?,last_error=NULL WHERE id=ANY(?::bigint[]) AND state='pending'",outbox?'queued':'suppressed',outbox??null,pendingIds);
        if(!outbox)this.resultHistory(event,'suppressed','task_result_destination_unavailable','queue');
      });}catch(error){
        try{await this.resultFailure(event,error,!this.retryResult(error),'queue');}
        catch{console.error('channel_result_failure_record_failed',{task_id:event.task_id,result_id:event.id,error_code:errorCode(error)});break;}
      }
    }
    // The cursor denotes terminal results, not just attempted enqueue operations. The per-result state lets later
    // deliveries continue while an earlier one retries, and survives restart without repeating a confirmed send.
    // Results settle in the transaction that moves the cursor: a reader sees both or neither.
    await channelTransaction(this.store, async () => {
      // Ids are taken before their rows commit, so a later id can be visible while an earlier one is not yet: the cursor
      // waits for the task updates still adding rows (they hold the lock shared); each statement below reads after them.
      await this.store.pg.sql`SELECT pg_advisory_xact_lock(hashtextextended('channel_task_results', 0))`;
      for(const event of await channelAll(this.store, "SELECT r.* FROM channel_task_results r JOIN channel_outbox o ON o.id=r.outbox_id WHERE r.state='queued' AND o.state='sent'"))
        this.resultHistory(event,'delivered','','delivery');
      await channelRun(this.store, "UPDATE channel_task_results SET state='delivered' WHERE state='queued' AND outbox_id IN (SELECT id FROM channel_outbox WHERE state='sent')");
      await channelRun(this.store, "UPDATE channel_task_results SET state='suppressed' WHERE state='queued' AND outbox_id IN (SELECT id FROM channel_outbox WHERE state='failed')");
      await channelRun(this.store, `UPDATE channel_result_cursor SET sequence=max(sequence,coalesce(
        (SELECT min(id)-1 FROM channel_task_results WHERE id>sequence AND state IN ('pending','running','queued')),
        (SELECT max(id) FROM channel_task_results),sequence)) WHERE id=1`);
    });
  }
  private retryResult(error:unknown):boolean {
    if(error instanceof HttpError)return [408,425,429].includes(error.status)||error.status>=500;
    if(error instanceof TaskError)return !/authority_changed|source_changed|revoked|forbidden|scope_paused|inactive|not_found|delivery_unknown/.test(error.code);
    return true; // Transport and local storage faults are retryable; never silently discard an unclassified failure.
  }
  private async resultFailure(event:Row,error:unknown,terminal:boolean,phase:string):Promise<void> {
    const code=errorCode(error);
    if(phase==='queue')await channelRun(this.store, 'UPDATE channel_task_results SET state=?,attempts=attempts+1,last_error=?,next_attempt=? WHERE id=?',terminal?'suppressed':'pending',code,Date.now()+Math.min(300000,1000*2**Math.min(event.attempts,9)),event.id);
    this.resultHistory(event,terminal?'suppressed':'retry',code,phase);
  }
  /** Appends a timeline row of the result's delivery once the change it reports committed; tick() and callbacks wait for it. */
  private resultHistory(event:Row,state:string,code:string,phase:string):void {
    void this.store.pg.afterCommit(()=>{
      this.resultHistoryWrites=this.resultHistoryWrites.then(async()=>{
        await new TaskRecords(this.store).history(event.task_id,'channel_result_delivery',await this.resultHistoryData(event,state,code,phase));
      }).then(()=>{},error=>console.error('channel_result_history_failed',{task_id:event.task_id,result_id:event.id,error_code:errorCode(error)}));
    });
  }
  private async resultHistoryData(event:Row,state:string,code:string,phase:string):Promise<Json> {
    const destination=(await channelGet(this.store, `SELECT c.id,c.connector_id,c.chat_type,EXISTS(SELECT 1 FROM channel_personal_tasks WHERE task_id=?) AS personal
      FROM channel_chats c WHERE c.id=coalesce(
      (SELECT chat_id FROM channel_service_tasks WHERE task_id=?),(SELECT chat_id FROM channel_personal_tasks WHERE task_id=?),
      (SELECT conversation_id FROM task_origins WHERE task_id=?))`,event.task_id,event.task_id,event.task_id,event.task_id));
    // A private-chat result (#844) stops for reasons its creator can act on; name them instead of the bare code.
    const personal=destination?.personal?personalResultReasons[code]:undefined;
    return {result_id:event.id,task_id:event.task_id,channel:destination?.id??null,connector_id:destination?.connector_id??null,state,error_code:code||null,phase,
      message:state==='delivered'?'结果已发送到飞书'+(destination?.chat_type==='p2p'?'私聊':'群')
        :state==='silent'?'群聊助手已接收任务结果并选择静默（未打扰群聊）'
        :state==='fallback'?'群聊助手回报失败，已降级发送结构化结果卡片'+(code?'（'+code+'）':'')
        :state==='retry'?'结果投递失败，稍后重试'
        :personal?'结果未投递：'+personal
        :code==='task_result_authority_changed'?'结果未投递：权限已变化'
        :code==='task_result_superseded'?'结果未投递：任务已进入新一轮执行，旧结果回调已取消'
        :code==='task_result_external_continuation'?'结果未投递：任务已向群完成回报，后续 GitHub 自动续跑不再重复播报'
        :code==='task_result_destination_unavailable'?'结果未投递：目标或权限不可用'
        :'结果未投递：'+code+'（已停止自动重试）'};
  }
  private async queueTaskResult(event:Row,finished:Row,personal?:Row,personalCard?:Json):Promise<string|undefined> {
    if(personal)return this.personalTaskResult(personal,finished,personalCard);
    // The finished task (the result key and the authority checks read the same row); its origin's chat here.
    const origin=await channelGet(this.store, `SELECT o.conversation_id,o.principal_id,o.source_message FROM task_origins o
      JOIN channel_chats c ON c.id=o.conversation_id WHERE o.task_id=? AND c.state='active'`,event.task_id);
    if(!origin)return;
    const task:Row={...finished,...origin};
    const key='task-result:'+task.id+':'+digest(JSON.stringify([task.status,task.result,task.error_code,await this.contractRevision(task.id)]));
    const existing=await channelGet(this.store, 'SELECT id FROM channel_outbox WHERE idempotency_key=?',key);if(existing)return existing.id;
    this.resultAuthority(task);
    const chat=(await channelGet(this.store, 'SELECT * FROM channel_chats WHERE id=?',task.conversation_id))!,receipt=(await channelGet(this.store, 'SELECT payload FROM channel_inbox WHERE id=?',task.source_message));
    if(!receipt)return;
    const original=this.store.secrets.open(receipt.payload,'channel-event:'+task.source_message) as unknown as ChannelEvent,c=await this.connectorNow(chat.connector_id);
    const source={...original,connector_id:c.id,connector_revision:c.revision};
    let protection:Json={kind:'personal_conversation',chat_id:chat.id,project_id:task.repository_id,principal_id:task.principal_id,source_message:task.source_message,task_id:task.id,source_fence:await this.businessFence(chat)};
    if(chat.chat_type==='group'){
      const grant=(await channelGet(this.store, 'SELECT * FROM channel_employee_grants WHERE chat_id=? AND project_id=? AND principal_id=?',chat.id,task.repository_id,task.principal_id));if(!grant)return;
      await this.employees.assertGrant(grant);protection={...protection,kind:'employee',grant_id:grant.id,grant_revision:grant.revision};
    }
    let summary='';try{const result=JSON.parse(task.result??'null');summary=String(result?.summary??result?.report?.summary??result?.pr_url??'');}catch{}
    return this.queue(source,card(`任务 ${task.id}\n状态：${task.status}\n${summary||task.summary}${task.error_code?'\n原因：'+task.error_code:''}`,`${this.options.origin??''}/#/tasks/${encodeURIComponent(task.id)}`),key,task.source_message,protection);
  }
  private async serviceTaskSnapshotKey(task:Row):Promise<string> {
    return 'service-task-result:'+task.id+':'+digest(JSON.stringify([task.status,task.result,task.error_code,await this.contractRevision(task.id)]));
  }
  private taskStateKey(task:Row):string {
    return JSON.stringify([task.status??null,task.result??null,task.error_code??null]);
  }
  /** Classifies a task for result delivery: missing, resumed into a non-terminal state, or at a reportable terminal state. */
  private async taskForResult(id:unknown):Promise<{kind:'finished';task:Row}|{kind:'resumed';task:Row}|{kind:'missing'}>{
    const task=await readTask(this.store,String(id));
    if(!task)return {kind:'missing'};
    if(['completed','succeeded','pr_opened','cancelled','failed'].includes(String(task.status)))return {kind:'finished',task:task as Row};
    return {kind:'resumed',task:task as Row};
  }
  /** Settles older or same-snapshot pending duplicate result rows for a task in the same transaction as the active row. */
  private async settlePendingResultSiblings(
    taskId:string,
    eventId:number,
    keys:readonly string[],
    settled:{state:string;outboxId:string|null;turnId:string|null;snapshotKey:string|null;lastError?:string|null},
  ):Promise<void>{
    const uniqueKeys=[...new Set(keys.filter(Boolean))];
    if(uniqueKeys.length){
      await channelRun(this.store,
        `UPDATE channel_task_results
         SET state=?,outbox_id=?,turn_id=?,snapshot_key=coalesce(?,snapshot_key),last_error=?
         WHERE task_id=? AND state='pending' AND id<>? AND (id<? OR snapshot_key=ANY(?::text[]))`,
        settled.state,settled.outboxId,settled.turnId,settled.snapshotKey,settled.lastError??null,
        taskId,eventId,eventId,uniqueKeys,
      );
      return;
    }
    await channelRun(this.store,
      `UPDATE channel_task_results
       SET state=?,outbox_id=?,turn_id=?,snapshot_key=coalesce(?,snapshot_key),last_error=?
       WHERE task_id=? AND state='pending' AND id<>? AND id<?`,
      settled.state,settled.outboxId,settled.turnId,settled.snapshotKey,settled.lastError??null,
      taskId,eventId,eventId,
    );
  }
  /**
   * True when a group-delegated task has already completed at least one callback report (`delivered`/`silent`)
   * and its latest continuation was driven purely by an external GitHub event (`task_continued`) with no newer
   * explicit `task.*` command from that group. Mirrors the guard in `channel_task_result_rows()`.
   */
  private async isSuppressedExternalContinuation(link:Row,eventId:number):Promise<boolean>{
    const taskId=String(link.task_id),chatId=String(link.chat_id);
    const [row]=await this.store.pg.sql`
      SELECT (
        EXISTS (
          SELECT 1 FROM channel_task_results r
           WHERE r.task_id = ${taskId} AND r.id <> ${eventId} AND r.state IN ('delivered', 'silent')
        )
        AND EXISTS (
          SELECT 1 FROM (
            SELECT max(created_at) AS last_continued_at
              FROM task_history
             WHERE task_id = ${taskId} AND type = 'task_continued'
          ) c
           WHERE c.last_continued_at IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM management_commands m
                WHERE m.channel = 'im'
                  AND m.source_conversation = ${chatId}
                  AND m.state IN ('pending', 'executing', 'succeeded')
                  AND m.operation LIKE 'task.%'
                  AND m.operation <> 'task.create'
                  AND pg_input_is_valid(m.target, 'jsonb')
                  AND m.target::jsonb ->> 'task_id' = ${taskId}
                  AND m.updated_at >= c.last_continued_at
             )
        )
      ) AS suppressed`;
    return Boolean(row?.suppressed);
  }
  /** The task's contract revision; undefined without a record (as the result keys always had it). */
  private async contractRevision(id:unknown):Promise<number|undefined>{
    return (await this.store.pg.sql`SELECT revision FROM task_records WHERE task_id=${String(id)}`)[0]?.revision;
  }
  /** Authorizes a management command issued during a live task-result callback turn (#1544). */
  private async sourceOfTaskResultCommand(command:Row,run:string):Promise<void> {
    const match=/^task_result:(\d+)(?::r\d+)?$/.exec(run);
    if(!match)fail(403,'channel_command_source_required');
    const row=(await channelGet(this.store, `SELECT r.id,r.state,r.task_id,s.chat_id,s.binding_id FROM channel_task_results r
      JOIN channel_service_tasks s ON s.task_id=r.task_id WHERE r.id=?`,Number(match![1])));
    if(!row||row.state!=='running'||row.chat_id!==command.source_conversation)fail(403,'channel_command_source_required');
    const chat=(await channelGet(this.store, "SELECT * FROM channel_chats WHERE id=? AND state='active'",row!.chat_id));
    if(!chat)fail(403,'channel_chat_inactive');
    const binding=await this.serviceBindings.get(chat!.id);
    if(!binding||binding.id!==row!.binding_id)fail(403,'channel_service_binding_disabled');
    await this.serviceBindings.assertUsable(binding!);
  }
  /** Authorizes a management command a console stop of one of this group's turns issued (#56): the turn must exist, belong to
   * this group and still stand under the group's current binding, as a message or a callback does. */
  private async sourceOfTurnStopCommand(command:Row,run:string):Promise<void> {
    const turn=run.slice('turn_stop:'.length);
    if(!/^[a-f0-9]{48}$/.test(turn))fail(403,'channel_command_source_required');
    const row=(await channelGet(this.store,'SELECT id,chat_id,binding_id FROM channel_service_turns WHERE id=?',turn));
    if(!row||row.chat_id!==command.source_conversation)fail(403,'channel_command_source_required');
    const chat=(await channelGet(this.store,"SELECT * FROM channel_chats WHERE id=? AND state='active'",row!.chat_id));
    if(!chat)fail(403,'channel_chat_inactive');
    const binding=await this.serviceBindings.get(chat!.id);
    if(!binding||binding.id!==row!.binding_id)fail(403,'channel_service_binding_disabled');
    await this.serviceBindings.assertUsable(binding!);
  }
  private async verifyServiceTaskAuthority(link:Row,options?:{allowResumed?:boolean}):Promise<{task:Row;chat:Row;binding:Row}> {
    const chat=(await channelGet(this.store, "SELECT * FROM channel_chats WHERE id=? AND state='active'",link.chat_id));
    if(!chat)return fail(403,'channel_chat_inactive');
    await this.connectorNow(chat.connector_id);
    const binding=await this.serviceBindings.get(chat.id);
    if(!binding||binding.id!==link.binding_id)return fail(403,'channel_service_binding_disabled');
    await this.serviceBindings.assertUsable(binding);
    const state=await this.taskForResult(link.task_id);
    if(state.kind==='missing')return fail(404,'task_not_found');
    if(state.kind==='resumed'&&!options?.allowResumed)return fail(409,'task_result_superseded');
    const task=state.task;
    if(!this.serviceBindings.reachable(binding,task.repository_id,['tasks.read']))return fail(403,'channel_service_scope_paused');
    this.resultAuthority(task);
    return {task,chat,binding};
  }
  private async resolveTaskResultSourceMessage(chatId:string,eventId:number,bindingId:string,fence:string):Promise<string> {
    const base='task_result:'+eventId;
    const turns=(await channelAll(this.store,
      'SELECT source_message,binding_id,fence,state,reply FROM channel_service_turns WHERE chat_id=? AND (source_message=? OR source_message LIKE ?) ORDER BY created_at DESC,seq DESC',
      chatId,base,base+':r%',
    ));
    if(!turns.length)return base;
    const latest=turns[0]!;
    if(latest.binding_id===bindingId&&latest.fence===fence&&((latest.state==='completed'&&latest.reply)||latest.state==='paused')){
      return String(latest.source_message);
    }
    return `${base}:r${turns.length}`;
  }
  private async resolveServiceTaskSourceRef(chat:Row,link:Row):Promise<{ref:ServiceTaskSourceRef;requester?:{id:string;tenant:string}}> {
    const source=String(link.source_message??'');
    if(source.startsWith('schedule:')){
      const runId=source.slice(9);
      const row=(await channelGet(this.store, 'SELECT s.name FROM channel_schedule_runs r JOIN channel_schedules s ON s.id=r.schedule_id WHERE r.id=?',runId));
      return {ref:{kind:'group_schedule',schedule_run_id:runId,schedule_name:row?.name?String(row.name):null}};
    }
    if(source.startsWith('task_result:'))return {ref:{kind:'task_result'}};
    const receipt=(await channelGet(this.store, 'SELECT payload FROM channel_inbox WHERE id=?',source));
    if(!receipt)return {ref:{kind:'unknown'}};
    try{
      const original=this.store.secrets.open(receipt.payload,'channel-event:'+source) as unknown as ChannelEvent;
      const stored=original.message_id
        ? (await channelGet(this.store, 'SELECT parent_id,root_id,thread_id,deleted,sensitive FROM channel_messages WHERE chat_id=? AND message_id=?',chat.id,original.message_id))
        : undefined;
      const visible=Boolean(stored&&!stored.deleted&&!stored.sensitive);
      const sender={id:original.actor_id,tenant:original.actor_tenant};
      const senderName=original.actor_id?(await this.members.namer(chat,[sender]))(sender):undefined;
      const relations=messageRelationFields({
        parent_id:stored?.parent_id||original.parent_id,
        root_id:stored?.root_id||original.root_id,
        thread_id:stored?.thread_id||original.thread_id,
      });
      return {
        ref:{
          kind:'group_message',
          ...(original.message_id?{message_id:original.message_id}:{}),
          ...(original.actor_id?{sender_id:original.actor_id}:{}),
          ...(senderName?{sender_name:senderName}:{}),
          ...relations,
          visible_in_ledger:visible,
        },
        ...(original.actor_id?{requester:{id:original.actor_id,tenant:original.actor_tenant}}:{}),
      };
    }catch{
      return {ref:{kind:'unknown'}};
    }
  }
  /** Synchronous pre-flight check & atomic claim for a group-delegated task result callback (#1544). */
  private async prepareServiceTaskResult(event:Row,link:Row):Promise<(()=>void)|undefined> {
    // Lock pending rows for this task before reading `tasks` so trigger-side dedup (FOR UPDATE) and consumer claims linearize.
    const pendingRows=await channelAll(this.store, "SELECT id,snapshot_key,next_attempt FROM channel_task_results WHERE task_id=? AND state='pending' ORDER BY id FOR UPDATE",link.task_id);
    const pendingIds=pendingRows.map(r=>Number(r.id));
    const eventId=Number(event.id);
    if(!pendingIds.includes(eventId))return;
    const suppress=async(code='task_result_destination_unavailable')=>{
      await channelRun(this.store, "UPDATE channel_task_results SET state='suppressed',outbox_id=NULL,last_error=? WHERE id=ANY(?::bigint[]) AND state='pending'",
        code==='task_result_destination_unavailable'?null:code,pendingIds);
      this.resultHistory(event,'suppressed',code,'queue');
    };
    const state=await this.taskForResult(link.task_id);
    if(state.kind==='resumed'){await suppress('task_result_superseded');return;}
    if(state.kind==='missing'){await suppress('task_not_found');return;}
    const task=state.task;
    const chat=(await channelGet(this.store, "SELECT * FROM channel_chats WHERE id=? AND state='active'",link.chat_id));
    if(!chat){await suppress();return;}
    const snapshotKey=await this.serviceTaskSnapshotKey(task);
    const existingOutbox=await channelGet(this.store, 'SELECT id,state FROM channel_outbox WHERE idempotency_key=?',snapshotKey);
    if(existingOutbox){
      const nextState=existingOutbox.state==='sent'?'delivered':existingOutbox.state==='failed'?'suppressed':'queued';
      await channelRun(this.store, "UPDATE channel_task_results SET state=?,outbox_id=?,snapshot_key=?,last_error=NULL WHERE id=ANY(?::bigint[]) AND state='pending'",
        nextState,existingOutbox.id,snapshotKey,pendingIds);
      return;
    }
    const sibling=await channelGet(this.store,
      "SELECT id,state,outbox_id,turn_id FROM channel_task_results WHERE task_id=? AND snapshot_key=? AND id<>? AND state IN ('running','queued','delivered','silent') ORDER BY id ASC LIMIT 1",
      task.id,snapshotKey,eventId,
    );
    if(sibling){
      if(sibling.state==='running'){
        await channelRun(this.store, "UPDATE channel_task_results SET snapshot_key=? WHERE id=ANY(?::bigint[]) AND state='pending' AND snapshot_key IS NULL",snapshotKey,pendingIds);
        return;
      }
      if(sibling.state==='silent'){
        await channelRun(this.store, "UPDATE channel_task_results SET state='silent',outbox_id=NULL,turn_id=?,snapshot_key=?,last_error=NULL WHERE id=ANY(?::bigint[]) AND state='pending'",
          sibling.turn_id??null,snapshotKey,pendingIds);
        return;
      }
      await channelRun(this.store, "UPDATE channel_task_results SET state=?,outbox_id=?,turn_id=?,snapshot_key=?,last_error=NULL WHERE id=ANY(?::bigint[]) AND state='pending'",
        sibling.state,sibling.outbox_id??null,sibling.turn_id??null,snapshotKey,pendingIds);
      return;
    }
    // An earlier pending row already holds this exact snapshot (backing off or paused for maintenance): let it lead.
    const earlierPending=pendingRows.find(r=>Number(r.id)<eventId&&r.snapshot_key===snapshotKey);
    if(earlierPending){
      await channelRun(this.store, "UPDATE channel_task_results SET snapshot_key=?,next_attempt=GREATEST(next_attempt,?) WHERE id=? AND state='pending'",
        snapshotKey,Number(earlierPending.next_attempt??0),eventId);
      return;
    }
    if(await this.isSuppressedExternalContinuation(link,eventId)){
      await suppress('task_result_external_continuation');
      return;
    }
    const binding=await this.serviceBindings.get(chat.id);
    if(!binding||binding.id!==link.binding_id){await suppress();return;}
    await this.serviceBindings.assertUsable(binding);
    if(!this.serviceBindings.reachable(binding,task.repository_id,['tasks.read'])){await suppress();return;}
    this.resultAuthority(task);
    await this.connectorNow(chat.connector_id);
    const isSystemSource=String(link.source_message).startsWith('schedule:')||String(link.source_message).startsWith('task_result:');
    const receipt=isSystemSource?undefined:(await channelGet(this.store, 'SELECT payload FROM channel_inbox WHERE id=?',link.source_message));
    if(!isSystemSource&&!receipt){await suppress();return;}
    // Safe shutdown (#1463) and per-chat serialization: defer cleanly until idle without counting as a retry failure.
    if(safeShutdown.pausing||this.chatBusy(chat.id)||this.taskResultRuns.has(eventId))return;
    const claimed=await channelRun(this.store, "UPDATE channel_task_results SET state='running',snapshot_key=?,last_error=NULL WHERE id=? AND state='pending'",snapshotKey,eventId);
    if(!claimed.changes)return;
    const otherPendingIds=pendingIds.filter(id=>id!==eventId);
    if(otherPendingIds.length){
      await channelRun(this.store, "UPDATE channel_task_results SET snapshot_key=? WHERE id=ANY(?::bigint[]) AND state='pending' AND snapshot_key IS NULL",snapshotKey,otherPendingIds);
    }
    return ()=>this.startServiceTaskResult({...event,state:'running',snapshot_key:snapshotKey},link,chat,snapshotKey);
  }
  private startServiceTaskResult(event:Row,link:Row,chat:Row,snapshotKey:string):void {
    const eventId=Number(event.id);
    const run=this.exclusive(String(chat.id),()=>this.executeServiceTaskResult(event,link,snapshotKey))
      .catch(error=>{
        if(this.stopped)return;
        console.error('channel_service_task_callback_unexpected_error',{task_id:link.task_id,result_id:eventId,error_code:errorCode(error)});
      })
      .finally(()=>{this.taskResultRuns.delete(eventId);});
    this.taskResultRuns.set(eventId,run);
  }
  /** Runs one group assistant callback turn for a delegated project task result, with graceful fallback card (#1544). */
  private async executeServiceTaskResult(event:Row,link:Row,initialSnapshotKey:string):Promise<void> {
    const eventId=Number(event.id);
    let completedTurnId:string|null=null;
    let currentSnapshotKey=initialSnapshotKey;
    try{
      await this.checkManaged(String(link.task_id));
      const initial=await this.verifyServiceTaskAuthority(link);
      await this.renewal(this.serviceBindings.grants(initial.binding).map(g=>String(g.grantor_id)));
      if(this.stopped)return;
      await this.checkManaged(String(link.task_id));
      const {task,chat,binding}=await this.verifyServiceTaskAuthority(link);
      const snapshotKey=await this.serviceTaskSnapshotKey(task);
      currentSnapshotKey=snapshotKey;
      if(snapshotKey!==initialSnapshotKey){
        await channelRun(this.store, "UPDATE channel_task_results SET snapshot_key=? WHERE id=? AND state='running'",snapshotKey,eventId);
      }
      const existingOutbox=await channelGet(this.store, 'SELECT id,state FROM channel_outbox WHERE idempotency_key=?',snapshotKey);
      if(existingOutbox){
        const nextState=existingOutbox.state==='sent'?'delivered':existingOutbox.state==='failed'?'suppressed':'queued';
        await channelTransaction(this.store, async () => {
          await channelRun(this.store, "UPDATE channel_task_results SET state=?,outbox_id=?,snapshot_key=?,last_error=NULL WHERE id=? AND state='running'",
            nextState,existingOutbox.id,snapshotKey,eventId);
          await this.settlePendingResultSiblings(String(task.id),eventId,[initialSnapshotKey,snapshotKey],{state:nextState,outboxId:String(existingOutbox.id),turnId:null,snapshotKey});
        });
        return;
      }
      const sibling=await channelGet(this.store,
        "SELECT id,state,outbox_id,turn_id FROM channel_task_results WHERE task_id=? AND snapshot_key=? AND id<>? AND state IN ('queued','delivered','silent') ORDER BY id ASC LIMIT 1",
        task.id,snapshotKey,eventId,
      );
      if(sibling){
        const outboxId=sibling.state==='silent'?null:(sibling.outbox_id?String(sibling.outbox_id):null);
        const turnId=sibling.turn_id?String(sibling.turn_id):null;
        await channelTransaction(this.store, async () => {
          await channelRun(this.store, "UPDATE channel_task_results SET state=?,outbox_id=?,turn_id=?,snapshot_key=?,last_error=NULL WHERE id=? AND state='running'",
            sibling.state,outboxId,turnId,snapshotKey,eventId);
          await this.settlePendingResultSiblings(String(task.id),eventId,[initialSnapshotKey,snapshotKey],{state:String(sibling.state),outboxId,turnId,snapshotKey});
        });
        return;
      }
      // Pre-turn checks require the task to still be at a terminal state; once a turn is created and running, live guards
      // still enforce chat/binding/scope/resultAuthority/existence without aborting an active report as task_not_found when
      // a long-lived task starts its next round (matching deliver()).
      const checkGuard=async(allowResumed:boolean)=>{
        if(this.stopped)fail(409,'channel_stopped');
        // Only this run moves its claimed result out of running (every write below keeps AND state='running'); the run is live
        // while it is registered.
        if(!this.taskResultRuns.has(eventId))fail(409,'task_result_run_inactive');
        const current=await this.verifyServiceTaskAuthority(link,{allowResumed});
        if(current.binding.revision!==binding.revision)fail(409,'conversation_source_changed');
      };
      const preTurnGuard=()=>checkGuard(false);
      const turnGuard=()=>checkGuard(true);
      await preTurnGuard();

      const priorCounts=await channelGet(this.store,
        `SELECT count(*) AS total, sum(CASE WHEN state IN ('delivered','queued') THEN 1 ELSE 0 END) AS posted
         FROM channel_task_results
         WHERE task_id=? AND id<? AND state IN ('delivered','queued','silent')
           AND (snapshot_key IS NULL OR snapshot_key<>?)`,
        task.id,eventId,snapshotKey,
      );
      const previousReports=Number(priorCounts?.total??0);
      const previousPostedReports=Number(priorCounts?.posted??0);
      const {ref:sourceRef,requester}=await this.resolveServiceTaskSourceRef(chat,link);
      const callback=await buildServiceTaskCallbackRequest({
        store:this.store,task,origin:this.options.origin,previousReports,previousPostedReports,sourceRef,
      });

      const fence=await this.serviceBindings.fence(chat.id);
      const turnSource=await this.resolveTaskResultSourceMessage(String(chat.id),eventId,String(binding.id),fence);
      // Re-verify right before creating channel_service_turns so a resumed task suppresses cleanly without creating a turn.
      await this.checkManaged(String(link.task_id));
      await preTurnGuard();
      const result=await this.serviceSessions.run({
        chat,binding,source_message:turnSource,request:callback.request,allowSilence:true,
        taskResult:{event_id:eventId,task_id:String(task.id),repository:callback.repoName,guard:turnGuard,...(requester?{requester}:{})},
      });
      completedTurnId=result.id;
      await channelRun(this.store, "UPDATE channel_task_results SET turn_id=? WHERE id=? AND state='running'",result.id,eventId);

      await turnGuard();
      if(!result.silent&&!result.message.trim()&&!result.card)fail(502,'conversation_reply_invalid');
      const replyTarget=!result.silent&&result.reply_target
        ? await revalidateReplyTarget(this.store,String(chat.id),result.reply_target,{projects:[bindingScope(String(binding.id))],fence:result.fence})
        : undefined;
      const protection:Json={kind:'service_task',chat_id:chat.id,binding_id:binding.id,binding_revision:binding.revision,
        project_id:task.repository_id,task_id:task.id,source_message:link.source_message,turn_id:result.id,source_fence:result.fence,
        ...(requester?{requester}:{})};

      await this.checkManaged(String(link.task_id));
      await channelTransaction(this.store, async () => {
        await turnGuard();
        let outbox:string|undefined;
        if(result.silent){
          await channelRun(this.store, "UPDATE channel_task_results SET state='silent',outbox_id=NULL,turn_id=?,snapshot_key=?,last_error=NULL WHERE id=? AND state='running'",
            result.id,snapshotKey,eventId);
          await this.settlePendingResultSiblings(String(task.id),eventId,[initialSnapshotKey,snapshotKey],{state:'silent',outboxId:null,turnId:result.id,snapshotKey});
          this.resultHistory(event,'silent','','assistant');
        }else if(result.card){
          outbox=await this.postCard(chat,result.card,snapshotKey,turnSource,protection,
            {kind:'group',id:String(binding.id),fence:result.fence},
            {...(replyTarget?{replyTarget}:{}),...(this.options.origin?{consoleUrl:`${this.options.origin}/#/tasks/${encodeURIComponent(String(task.id))}`}:{})});
          await channelRun(this.store, "UPDATE channel_task_results SET state='queued',outbox_id=?,turn_id=?,snapshot_key=?,last_error=NULL WHERE id=? AND state='running'",
            outbox,result.id,snapshotKey,eventId);
          await this.settlePendingResultSiblings(String(task.id),eventId,[initialSnapshotKey,snapshotKey],{state:'queued',outboxId:outbox,turnId:result.id,snapshotKey});
        }else{
          outbox=await this.post(chat,result.message,snapshotKey,turnSource,protection,replyTarget);
          await channelRun(this.store, "UPDATE channel_task_results SET state='queued',outbox_id=?,turn_id=?,snapshot_key=?,last_error=NULL WHERE id=? AND state='running'",
            outbox,result.id,snapshotKey,eventId);
          await this.settlePendingResultSiblings(String(task.id),eventId,[initialSnapshotKey,snapshotKey],{state:'queued',outboxId:outbox,turnId:result.id,snapshotKey});
        }
        await this.turnMessages.complete(result.id,outbox);
      });
      this.clearGroupFailureCooldown(String(chat.id));
      completedTurnId=null;
    }catch(error){
      if(completedTurnId)await this.turnMessages.release(completedTurnId);
      if(this.stopped)return;
      const code=errorCode(error);
      if(isPaused(error)){
        await channelRun(this.store, "UPDATE channel_task_results SET state='pending',last_error=?,next_attempt=0 WHERE id=? AND state='running'",code,eventId);
        return;
      }
      if(code==='conversation_stopped'||code==='task_result_superseded'){
        await channelTransaction(this.store, async () => {
          await channelRun(this.store, "UPDATE channel_task_results SET state='suppressed',outbox_id=NULL,last_error=? WHERE id=? AND state='running'",code,eventId);
          if(code==='task_result_superseded'){
            await this.settlePendingResultSiblings(String(link.task_id),eventId,[initialSnapshotKey,currentSnapshotKey],{state:'suppressed',outboxId:null,turnId:null,snapshotKey:null,lastError:code});
          }
        });
        this.resultHistory(event,'suppressed',code,'assistant');
        return;
      }
      // Re-verify authority before retrying or degrading: an unauthorized group or a resumed task never receives a fallback card.
      await this.checkManaged(String(link.task_id));
      try{await this.verifyServiceTaskAuthority(link);}catch(authError){
        const authCode=errorCode(authError),terminal=!this.retryResult(authError);
        await channelTransaction(this.store, async () => {
          await channelRun(this.store, "UPDATE channel_task_results SET state=?,attempts=attempts+?,last_error=?,next_attempt=? WHERE id=? AND state='running'",
            terminal?'suppressed':'pending',authCode==='task_result_superseded'?0:1,authCode,terminal?0:Date.now()+Math.min(300000,1000*2**Math.min(Number(event.attempts??0),9)),eventId);
          if(authCode==='task_result_superseded'){
            await this.settlePendingResultSiblings(String(link.task_id),eventId,[initialSnapshotKey,currentSnapshotKey],{state:'suppressed',outboxId:null,turnId:null,snapshotKey:null,lastError:authCode});
          }
        });
        this.resultHistory(event,terminal?'suppressed':'retry',authCode,'assistant');
        return;
      }
      const nextAttempts=Number(event.attempts??0)+1;
      const shouldFallback=isNonRetryableAssistantError(error)||nextAttempts>=MAX_SERVICE_TASK_CALLBACK_ATTEMPTS;
      if(!shouldFallback){
        const backoff=Math.min(10000,1000*2**Math.min(Number(event.attempts??0),3));
        await channelRun(this.store, "UPDATE channel_task_results SET state='pending',attempts=attempts+1,last_error=?,next_attempt=? WHERE id=? AND state='running'",
          code,Date.now()+backoff,eventId);
        this.resultHistory(event,'retry',code,'assistant');
        return;
      }
      await this.notifyGroupBackgroundFailure(String(link.chat_id),error,{source:'task_result',sourceId:String(eventId),label:`任务结果汇报（${link.task_id}）`});
      try{
        // The card lists the task's deliveries, read before the transaction that queues it.
        const fallbackCard=await this.taskResultCard((await this.verifyServiceTaskAuthority(link)).task,{concise:true});
        await channelTransaction(this.store, async () => {
          const current=await this.verifyServiceTaskAuthority(link);
          const snapshotKey=await this.serviceTaskSnapshotKey(current.task);
          const outbox=await this.queue(
            this.chatEvent(current.chat),
            fallbackCard,
            snapshotKey,
            link.source_message,
            {kind:'service_task',chat_id:current.chat.id,binding_id:current.binding.id,project_id:current.task.repository_id,task_id:current.task.id,source_message:link.source_message},
          );
          await channelRun(this.store, "UPDATE channel_task_results SET state='queued',outbox_id=?,snapshot_key=?,attempts=attempts+1,last_error=? WHERE id=? AND state='running'",
            outbox,snapshotKey,code,eventId);
          await this.settlePendingResultSiblings(String(current.task.id),eventId,[initialSnapshotKey,currentSnapshotKey,snapshotKey],{state:'queued',outboxId:outbox,turnId:null,snapshotKey});
          this.resultHistory(event,'fallback',code,'assistant');
        });
      }catch(fallbackError){
        const fbCode=errorCode(fallbackError),terminal=!this.retryResult(fallbackError);
        await channelTransaction(this.store, async () => {
          await channelRun(this.store, "UPDATE channel_task_results SET state=?,attempts=attempts+?,last_error=?,next_attempt=? WHERE id=? AND state='running'",
            terminal?'suppressed':'pending',fbCode==='task_result_superseded'?0:1,fbCode,terminal?0:Date.now()+Math.min(300000,1000*2**Math.min(nextAttempts,9)),eventId);
          if(fbCode==='task_result_superseded'){
            await this.settlePendingResultSiblings(String(link.task_id),eventId,[initialSnapshotKey,currentSnapshotKey],{state:'suppressed',outboxId:null,turnId:null,snapshotKey:null,lastError:fbCode});
          }
        });
        this.resultHistory(event,terminal?'suppressed':'retry',fbCode,'assistant');
      }
    }finally{
      await this.resultHistoryWrites;
    }
  }
  /** What a private chat (or a degraded group fallback) is told about a finished task: repository, clean title, state, summary, PR/Issue links and failure code. */
  private async taskResultCard(task:Row,options?:{concise?:boolean}):Promise<Json>{
    const formatted=await formatTaskResultCardText(this.store,task,options);
    return card(formatted.text,this.options.origin?`${this.options.origin}/#/tasks/${encodeURIComponent(task.id)}`:undefined);
  }
  /**
   * A task the management assistant created in a private chat (#844) is linked to that chat and the message that asked for it,
   * so its result comes back there. Console conversations, group bindings and timer runs have no such source message.
   */
  private async linkPersonalTask(command:Row,task:string):Promise<void>{
    if(command.channel!=='im'||command.operation!=='task.create')return;
    const source=(await channelGet(this.store, 'SELECT id,chat_ref FROM channel_inbox WHERE conversation_id=? AND id=?',command.source_conversation,String(command.source_message).replace(/^feishu:/,'')));
    const chat=source&&(await channelGet(this.store, `SELECT c.id FROM channel_chats c JOIN channel_personal_owners o ON o.chat_id=c.id
      WHERE c.id=? AND c.chat_type='p2p' AND o.principal_id=?`,source.chat_ref,command.principal_id));
    if(chat)await channelRun(this.store, 'INSERT OR IGNORE INTO channel_personal_tasks(task_id,chat_id,principal_id,source_message,command_id,created_at) VALUES(?,?,?,?,?,?)',task,chat.id,command.principal_id,source.id,command.id,Date.now());
  }
  /** A private-chat task's result goes out only while its creator still owns the chat through an active Feishu binding and may
   * still read the repository within the chat's current app organization allowlist. Checked when queued and before every send. */
  private async personalTaskAllowed(target:{chat_id:string;principal_id:string;source_message:string;project_id:string}):Promise<void>{
    await this.employees.guardPersonal(target.chat_id,target.principal_id,target.source_message,false);
    const chat=await this.employees.chat(target.chat_id);
    this.assertApplicationProject(chat,target.project_id);
    authorize(this.personalActor(target.principal_id,chat,'im'),'tasks.read',{project_id:target.project_id});
  }
  /** The card of a private-chat task's result, while the task is finished; undefined for other results. */
  private async personalTaskCard(event:Row):Promise<{stateKey:string;card:Json}|undefined>{
    if(!(await channelGet(this.store, 'SELECT 1 FROM channel_personal_tasks WHERE task_id=?',event.task_id)))return;
    const state=await this.taskForResult(event.task_id);
    if(state.kind!=='finished')return;
    return {stateKey:this.taskStateKey(state.task),card:await this.taskResultCard(state.task)};
  }
  private async personalTaskResult(link:Row,task:Row,resultCard?:Json):Promise<string|undefined>{
    const chat=(await channelGet(this.store, "SELECT * FROM channel_chats WHERE id=? AND state='active'",link.chat_id));
    if(!chat||!resultCard)return;
    const key='personal-task-result:'+task.id+':'+digest(JSON.stringify([task.status,task.result,task.error_code,await this.contractRevision(task.id)]));
    const existing=await channelGet(this.store, 'SELECT id FROM channel_outbox WHERE idempotency_key=?',key);if(existing)return existing.id;
    const target={chat_id:chat.id,principal_id:link.principal_id,source_message:link.source_message,project_id:task.repository_id};
    await this.personalTaskAllowed(target);
    const receipt=(await channelGet(this.store, 'SELECT payload FROM channel_inbox WHERE id=?',link.source_message));if(!receipt)return;
    const original=this.store.secrets.open(receipt.payload,'channel-event:'+link.source_message) as unknown as ChannelEvent,c=await this.connectorNow(chat.connector_id);
    return this.queue({...original,connector_id:c.id,connector_revision:c.revision},resultCard,key,link.source_message,{kind:'personal_task',...target,task_id:task.id});
  }
  /** A group turn's output may still be sent: its fence is current, and it completed (the answer) or still runs or completed
   * (a progress message, #435). Shared by message answers and group timers. */
  async serviceTurnLive(protection:Json):Promise<void>{
    const turn=(await channelGet(this.store, 'SELECT state,fence FROM channel_service_turns WHERE id=?',String(protection.turn_id)));
    if(!turn||turn.fence!==protection.source_fence||await this.serviceBindings.fence(String(protection.chat_id))!==protection.source_fence)fail(409,'conversation_source_changed');
    if(protection.stage?!['running','completed'].includes(turn!.state):turn!.state!=='completed')fail(409,protection.stage?'conversation_turn_inactive':'conversation_source_changed');
  }
  /** A management turn's progress message is sent only while the turn runs or after it completed. */
  async managementTurnLive(message:string):Promise<void>{
    const [row]=await this.store.pg.sql`SELECT state FROM management_messages WHERE id=${message}`;
    if(!['running','completed'].includes(String(row?.state)))fail(409,'conversation_turn_inactive');
  }
  /**
   * Stops a running group answer from the console (#435): for whoever may manage the group's binding (#424). It sends nothing
   * more to the group; the progress messages already sent stay. The receipt also lists the project tasks that turn dispatched
   * (#56): `tasks` says what becomes of them — reported as they are (`keep`, the default) or cancelled through the group's own
   * binding (`cancel`). A cancel that is refused or fails never fails the stop; it is that task's outcome.
   */
  async stopServiceTurn(actor:ActorContext,chat:string,turn:string,options:{tasks?:'keep'|'cancel'}={}):Promise<Json>{
    assertCurrent(actor);
    const requested=options.tasks??'keep';
    if(requested!=='keep'&&requested!=='cancel')return fail(400,'invalid_field','tasks');
    const row=(await channelGet(this.store, 'SELECT * FROM channel_service_turns WHERE id=? AND chat_id=?',turn,chat));
    if(!row)return fail(404,'conversation_turn_not_found');
    if(!(await this.serviceBindings.canManage(actor,chat)))fail(403,'channel_service_binding_forbidden');
    if(await this.serviceSessions.cancel(turn))this.store.audit(actor.principal_id,'channel.service_turn.stopped',turn,chat);
    // What the turn dispatched is final only once its own teardown ended; the wait is bounded, and the receipt says so.
    const settled=await this.serviceSessions.settle(turn,TURN_SETTLE_TIMEOUT_MS);
    const state=String((await channelGet(this.store, 'SELECT state FROM channel_service_turns WHERE id=?',turn))!.state);
    const items=await this.turnTasks(actor,chat,row,requested==='cancel');
    if(requested==='cancel')this.store.audit(actor.principal_id,'channel.service_turn.tasks.cancel_requested',turn,chat);
    return {id:turn,state,stopped:state==='stopped',tasks:{requested,settled,count:items.length,items}};
  }
  /** Whether the operator may read the task's project: a task they may not see is left out of the receipt entirely, and never cancelled. */
  private mayReadTask(actor:ActorContext,project:string):boolean{
    try{authorize(actor,'tasks.read',{project_id:project});return true;}
    catch(error){if(error instanceof HttpError&&[403,404].includes(error.status))return false;throw error;}
  }
  /**
   * The project tasks one turn dispatched: every `task.create` command it submitted, oldest first, each with what this stop did
   * to it. A command that never produced a task is listed as incomplete; a task the group does not own is reported, never
   * cancelled; a task that already ended is reported as such instead of being cancelled a second time.
   */
  private async turnTasks(actor:ActorContext,chat:string,turn:Row,cancel:boolean):Promise<Json[]>{
    const commands=await channelAll(this.store, `SELECT id,project_id,result,state FROM management_commands
      WHERE source_conversation=? AND source_message=? AND operation='task.create' ORDER BY created_at,id`,chat,'feishu:'+String(turn.source_message));
    if(!commands.length)return [];
    const binding=await this.serviceBindings.get(chat),redactor=configuredRedactor(this.store);
    const items:Json[]=[];
    for(const command of commands){
      const projectId=String(command.project_id),project=this.store.directory.project(projectId)?.full_name??projectId;
      let created:unknown;try{created=JSON.parse(String(command.result??'null'))?.id;}catch{}
      const item:Json={task_id:typeof created==='string'?created:null,project_id:projectId,project,summary:null,status:null,error_code:null,console_url:null,
        outcome:'skipped',reason:'command_incomplete',command_id:String(command.id),children:[]};
      if(command.state!=='succeeded'||typeof created!=='string'||!created){items.push(item);continue;}
      const task=await readTask(this.store,created);
      if(!task){item.reason='task_not_found';items.push(item);continue;}
      const taskId=String(task.id),repositoryId=String(task.repository_id);
      if(!this.mayReadTask(actor,repositoryId))continue;
      item.summary=publicText(formatTaskTitle(task.summary,120),redactor);
      item.status=String(task.status??'');
      item.error_code=task.error_code?String(task.error_code):null;
      item.console_url=this.options.origin?`${this.options.origin}/#/tasks/${encodeURIComponent(taskId)}`:null;
      // Ownership is the link the group created the task through: this turn's own binding, whatever the binding is now.
      if(!(await channelGet(this.store,'SELECT 1 AS owned FROM channel_service_tasks WHERE task_id=? AND binding_id=?',taskId,String(turn.binding_id)))){
        item.reason='not_group_owned';items.push(item);continue;
      }
      item.children=await this.turnTaskChildren(actor,task,redactor);
      if(!cancel){item.outcome='kept';item.reason=null;items.push(item);continue;}
      if(TERMINAL_TASK_STATUSES.includes(String(item.status))){item.outcome='already_terminal';item.reason='task_already_delivered';items.push(item);continue;}
      const result=await this.cancelTurnTask(binding,chat,String(turn.id),task);
      item.outcome=result.outcome;item.reason=result.reason;
      if(result.command_id)item.command_id=result.command_id;
      items.push(item);
    }
    return items;
  }
  /** The tasks one group task spawned: reported, never cancelled — the group may act only on what its own binding dispatched. */
  private async turnTaskChildren(actor:ActorContext,task:Row,redactor:ReturnType<typeof configuredRedactor>):Promise<Json[]>{
    const rows=oldRows(await this.store.pg.sql`SELECT id,repository_id,summary,status FROM tasks
      WHERE source_task_id=${String(task.id)} OR id IN (SELECT child_id FROM task_children WHERE parent_id=${String(task.id)})
      ORDER BY created_at,id LIMIT 20`);
    const children:Json[]=[];
    for(const child of rows){
      const projectId=String(child.repository_id),taskId=String(child.id);
      if(!this.mayReadTask(actor,projectId))continue;
      children.push({task_id:taskId,project_id:projectId,summary:publicText(formatTaskTitle(child.summary,120),redactor),status:String(child.status??''),
        console_url:this.options.origin?`${this.options.origin}/#/tasks/${encodeURIComponent(taskId)}`:null,outcome:'skipped',reason:'child_of_group_task'});
    }
    return children;
  }
  /**
   * Cancels one task of a stopped turn as the group's own binding — the command the group's assistant would run, so the task's
   * result still comes back to the group. The group may cancel only what it owns, checked before anything is written. Never
   * throws: a refusal is this task's outcome, and the stop goes on.
   */
  private async cancelTurnTask(binding:Row|undefined,chat:string,turn:string,task:Row):Promise<{outcome:'cancelled'|'failed';reason:string|null;command_id?:string}>{
    const projectId=String(task.repository_id),taskId=String(task.id);
    try{
      if(!binding)return {outcome:'failed',reason:'channel_service_binding_disabled'};
      // The same refusal the group's own command meets when it executes (guardCommand), answered before anything is written.
      await this.serviceBindings.checkOperation(binding,'task.cancel',true,taskId,'channel_service_permission_revoked');
      const actor=await this.serviceBindings.actor(binding,projectId,['tasks.read','tasks.write']);
      const receipt=await this.management.service.submit(actor,{operation:'task.cancel',target:{project_id:projectId,task_id:taskId},arguments:{},
        expected_revision:await this.management.service.taskRevision({project_id:projectId,task_id:taskId}),
        idempotency_key:digest('turn_stop:'+turn+':'+taskId),source_conversation:chat,source_message:'turn_stop:'+turn});
      const code=(receipt.result as Json|null)?.error;
      if(receipt.state==='succeeded')return {outcome:'cancelled',reason:null,command_id:String(receipt.id)};
      return {outcome:'failed',reason:typeof code==='string'?code:'management_tool_failed',command_id:String(receipt.id)};
    }catch(error){
      return {outcome:'failed',reason:error instanceof HttpError||error instanceof TaskError?error.code:'management_tool_failed'};
    }
  }
  /**
   * Runs the result-authority checks of the task (its current row) for the synchronous code that follows: its managed
   * execution, and that no role's sources changed since the role ran (both read PostgreSQL). Never throws.
   */
  private async checkManaged(taskId:string):Promise<void>{
    const task=await readTask(this.store,taskId);
    let outcome:unknown=true;
    if(task)try{
      await assertManagedExecution(this.store,task);
      for(const instance of await this.store.pg.sql`SELECT role,source_fence FROM role_instances WHERE task_id=${String(task.id)}`)
        if(instance.source_fence&&instance.source_fence!==await taskAuthorizationFence(this.store,task,instance.role))fail(403,'task_result_authority_changed');
    }catch(error){outcome=error;}
    this.managedChecks.delete(taskId);this.managedChecks.set(taskId,outcome);
    if(this.managedChecks.size>1000)this.managedChecks.delete(this.managedChecks.keys().next().value!);
  }
  /** The outcome of the last checkManaged of the task; a task never checked is refused. */
  private resultAuthority(task:Row):void{
    const managed=this.managedChecks.get(String(task.id));
    if(managed===undefined)throw new Error('the result authority of task '+task.id+' was not checked');
    if(managed!==true)throw managed;
  }
}
