import { sshTargetsApi } from './projects/ssh-targets.js';
import { describeAutomationScriptSdk, describeEventSchemas, EVENT_SURFACES, type EventSurface } from './events/index.js';
import { personalMeApi } from './personal-delegates/api.js';
import { stewardAuthorizationApi } from './steward/api.js';
import { PersonalDelegateEngine, type PersonalDelegateEngineOptions } from './personal-delegates/runner.js';
import { beginWorkingAppDelegateOAuth, completeWorkingAppDelegateOAuth, isDelegateOAuthState } from './personal-delegates/auth.js';
import { onboardingObject } from './onboarding/settings.js';
import { projectSecretsApi } from './projects/secrets.js';
import { secretAccess } from './projects/secret-access.js';
import { RelayBinariesService, resolveRelayBinariesDir } from './projects/relay-binaries.js';
import { bindStoreClusterHub, unbindStoreClusterHub } from './projects/ssh-access.js';
import { knowledgeFilesApi } from './projects/knowledge-files.js';
import { reviewLearningsApi } from './review/learnings.js';
import { registerKnowledge } from './memory/management.js';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { consoleAssets } from './console/assets.js';
import { readStaticAsset } from './console/modules.js';
import { type Store } from './storage/database.js';
import { actor, publicActor, repository, sessionToken, superAdmin } from './app/auth.js';
import { createSession, createUser, endSessions, usersChanged } from './identity/users.js';
import { sendBrowserEvidence } from './browser/evidence.js';
import { management } from './app/management.js';
import { readBody, readJsonInput } from './app/request-body.js';
import { profileApi } from './identity/profile/api.js';
import { accountSwitchApi } from './app/account-switch.js';
import { orgGithubAppsApi } from './app/org-github-apps.js';
import { canManageAnyOrgGithubApp } from './app/account-scope.js';
import { models } from './app/models.js';
import { queriesAsync } from './app/queries.js';
import { taskChecksApi } from './tasks/external-links.js';
import { boardApi } from './board/api.js';
import { requiredChecksApi } from './board/required-checks.js';
import { workbenchApi } from './board/workbench.js';
import { overviewApi } from './caretaking/api.js';
import { prMetricsApi } from './pr-metrics/api.js';
import { approvalPolicyApi } from './approval/api.js';
import { approvalBreakGlassApi } from './approval/break-glass/api.js';
import { approvalTighteningApi } from './approval/tightening/api.js';
import { approvalProposalApi } from './approval/assistant/api.js';
import { mergeQueueApi, PlatformMergeQueueService, type PlatformMergeQueueOptions } from './merge-queue/index.js';
import { reviewPruningApi } from './review/pruning/api.js';
import type { PrMetricsBackfillWorker } from './pr-metrics/backfill.js';
import { DeliveryWeeklyReportWorker, type DeliveryWeeklyReportWorkerOptions } from './pr-metrics/weekly-report-worker.js';
import { costsApi } from './metrics/api.js';
import { acceptWebhook } from './app/webhook.js';
import { WebhookProcessor, type WebhookProcessorOptions } from './app/webhook-processor.js';
import { type ProjectService } from './projects/service.js';
import { type TaskEngine } from './agent/engine.js';
import { type InstallationSync, installationApi } from './app/installations.js';
import { githubAppInstallUrl } from './identity/github-status.js';
import { Onboarding } from './onboarding/service.js';
import { type IntegrationChecker } from './projects/integrations.js';
import { integrationsApi } from './app/integrations.js';
import { retiredApi } from './app/retired.js';
import { RuleService } from './rules/service.js';
import { managerApi } from './dispatch/api.js';
import { evalTaskBankUiEnabled, evalSkillCandidatesUiEnabled, evalSkillVariantsPairingEnabled, evalSkillPromotionEnabled, evalPrReplayEnabled, settingsApi } from './app/settings.js';
import { agentToolsApi } from './app/agent-tools.js';
import { AgentToolManager, DEFAULT_AGENT_TOOLS_ROOT } from './harness/agent-tools.js';
import { cliSubscriptionsApi } from './subscriptions/api.js';
import { antigravityAccess, registerStoreSubscriptionService } from './subscriptions/gateway.js';
import { CliSubscriptionService } from './subscriptions/service.js';
import { activeCliVersions } from './roles/role-run.js';
import { StorageReport } from './app/storage.js';
import { serviceRolesApi } from './service-roles/api.js';
import { trustedOrganizationsApi } from './app/trusted-organizations.js';
import { ProjectRemoval } from './projects/removal.js';
import { DEFAULT_PROJECT_TOOLS_ROOT, ProjectToolsService } from './projects/tools.js';
import { listNotesOrphans, NotesReclaimer, notesOrphanIntents, orphanTrajectoryDirectories, type ReclaimReport } from './projects/reclaim.js';
import { ReleaseService } from './releases/service.js';
import type { ActionsScheduleGuard } from './actions/schedule-guard.js';
import { HttpError, digest, fail, fields, hashPassword, object, password, randomId, text, verifyPassword, type Json } from './core/security.js';

import type { JWTVerifyGetKey } from 'jose';
import { PublicBoards } from './public-board/service.js';
import { publicBoardApi } from './public-board/api.js';
import { createBoardOidcHttpHandler } from './public-board/oidc-http.js';
import { configurePublicBoard, independentBoardOrigin } from './public-board/state.js';
import { hostMatchesOrigin, sameOriginHostname } from './onboarding/public-url.js';
import { InstallationSetup, githubSetupErrorReturnPath, githubSetupReturnPath, untrackedGithubSetupStatus } from './installations/setup.js';
import { type GitHubIdentity, type GitHubOAuthConfig } from './identity/github.js';
import { GitHubLogin } from './identity/github-login.js';
import { identityApi } from './identity/api.js';
import { assertCurrent, authorize } from './identity/authorization.js';
import { resolveActor } from './identity/authorization.js';
import { ManagementService } from './management/service.js';
import { ManagementApi } from './management/api.js';
import {
  AgentApiService,
  PersonalAgentEventConsumer,
  PersonalAgentEventsService,
  PersonalEventBroker,
  agentTokensConsoleApi,
  createAgentApiHttpHandler,
  handleAgentSkillDocs,
  type AgentEventsServiceOptions,
  type PersonalAgentEventConsumerOptions,
  type PersonalEventBrokerOptions,
} from './agent-api/index.js';
import { TaskCommands } from './tasks/commands.js';
import { ConfigurationPR } from './management/configuration-pr.js';
import { ChannelService, type ChannelOptions } from './channels/service.js';
import { ChannelApi } from './channels/api.js';
import { ChannelConnections } from './channels/connections.js';
import { onChannelSources } from './channels/repo.js';
import { applicationConsole } from './channels/applications.js';
import { ScheduleService } from './schedules/service.js';
import { Scheduler } from './schedules/worker.js';
import { registerScheduledChecks } from './dispatch/schedule.js';
import { migrateDailyReports, migrateNotificationSubscriptions } from './schedules/migration.js';
import type { StallMonitor } from './core/stalls.js';
import { DispatchBacklogMonitor } from './dispatch/backlog.js';
import { registerDefaultRuntimeGauges, RuntimeHealthMonitor } from './core/runtime-health.js';
import { slowStatements } from './storage/sql-telemetry.js';
import { ResourceMetrics } from './core/resource-metrics.js';
import { loginBucket } from './core/client-address.js';
import { invokesHostedMedia, serveHostedMedia } from './github/hosted-pr-media.js';
import { AssistantComputerService, assistantComputersApi } from './service-roles/assistant-computers.js';
import type { GitCache } from './agent/git-cache.js';
import { MemoryConsolidationService, type ConsolidationRunContext, type ConsolidationSubmission } from './memory/consolidation-engine.js';
import { MemoryConsolidationApi } from './memory/consolidation-api.js';
import { feedbackApi } from './feedback/api.js';
import { evalApi } from './eval/api.js';
import { rsiConsoleApi } from './eval/rsi-console.js';
import { skillLibraryApi } from './roles/skill-library-api.js';
import { skillCandidateEvalsApi } from './roles/skill-candidate-evals.js';
import { skillPromotionApi } from './roles/skill-promotion.js';
import { skillCandidatesApi } from './roles/skill-candidates.js';
import { createDefaultSyncRuntime, syncTokensApi, type CreateDefaultSyncRuntimeOptions, type SyncRuntime } from './sync/index.js';
import { clusterApi, ClusterManager } from './cluster/index.js';
import { defaultWaitMs, readPauseStatus, safeShutdown } from './maintenance/safe-shutdown.js';

interface Options { store: Store; staticDirectory: string; secureCookies?: boolean;
  // BOT_PUBLIC_ORIGIN: the deployment's own origin, always a valid Origin for writes; the wizard's verified address takes over URLs.
  publicOrigin?: string;
  // BOT_PUBLIC_BOARD_ORIGIN: optional dedicated public-board origin (distinct hostname from the console).
  publicBoardOrigin?: string; maxBodyBytes?: number; projects?: ProjectService; engine?: TaskEngine; gitCache?: GitCache;
  installations?: InstallationSync; onboarding?: Onboarding;
  integrations?: IntegrationChecker; githubUrl?: string; releases?: ReleaseService; actionsScheduleGuard?: ActionsScheduleGuard;
  prMetricsBackfill?: PrMetricsBackfillWorker;
  // BOT_IMAGE_TAG of the running deployment; unset when the control plane runs from a source checkout.
  imageTag?: string; boards?: PublicBoards;
  /** Optional JWKS override for GitHub Actions OIDC board data ingest (used in offline tests). */
  boardOidcKeys?: JWTVerifyGetKey;
  /** Where the assistant computers' HOME volume is mounted (#457); without it they are not offered. */
  assistantHomes?: string;
  /** Read-only CLI tool volume manager (#705), mounted at /opt/agent-tools. */
  agentTools?: AgentToolManager;
  /** Platform-level multi-account CLI subscription pool (e.g. Antigravity CLI OAuth accounts). */
  cliSubscriptions?: CliSubscriptionService;
  /** Per-project isolated binary tool volume service (#1322), mounted at /project-tools. */
  projectTools?: ProjectToolsService;
  /** Optional root directory for per-project tool snapshots when projectTools instance is not passed. */
  projectToolsDir?: string;
  installationSetup?: InstallationSetup; githubOAuth?: GitHubOAuthConfig; githubIdentity?: GitHubIdentity; githubLogin?: GitHubLogin;
  /** Times requests and reports a blocked event loop with the requests in flight. */
  stalls?: StallMonitor;
  // The storage page's report; main.ts starts its background refresh, otherwise the first view refreshes it.
  storage?: StorageReport;
  /** Periodically monitors dispatch_events pending backlog and sends deduplicated super-admin operational alerts. */
  dispatchBacklog?: DispatchBacklogMonitor;
  onDispatchBacklog?: (monitor: DispatchBacklogMonitor) => void;
  /** Unified control-plane runtime health monitor (memory, multi-queue backlog, stall/slow-SQL storms, gauges). */
  runtimeHealth?: RuntimeHealthMonitor;
  onRuntimeHealth?: (monitor: RuntimeHealthMonitor) => void;
  /** Orphaned notes volumes `/readyz` tolerates before it reports the deployment unhealthy (#771). */
  notesOrphanThreshold?: number;
  /** Age at which an unreclaimed notes volume fails readiness, and the warning tier below it, in milliseconds. */
  notesOrphanMaxAgeMs?: number; notesOrphanWarnAgeMs?: number;
  /** The long-lived reclaimer started with the control plane; readiness reads its counters, never a fresh instance (#771). */
  notesReclaimer?: NotesReclaimer;
  channels?: ChannelOptions; onChannels?: (service: ChannelService) => void;
  /** Project delivery weekly report worker (#42 4b); the deployment entry starts and closes it. */
  deliveryWeeklyReport?: DeliveryWeeklyReportWorkerOptions; onDeliveryWeeklyReport?: (worker: DeliveryWeeklyReportWorker) => void;
  schedules?: { clock?: () => number; automatic?: boolean }; onSchedules?: (scheduler: Scheduler) => void;
  consolidation?: { clock?: () => number; tickMs?: number; firstDelayMs?: number; automatic?: boolean; runner?: (ctx: ConsolidationRunContext) => Promise<ConsolidationSubmission> };
  onConsolidation?: (service: MemoryConsolidationService) => void;
  /** Optional pre-built FileSyncEngine runtime or override options for the unified `/sync/:namespace/:scope/*` API (#1377). */
  sync?: SyncRuntime;
  syncOptions?: Partial<CreateDefaultSyncRuntimeOptions>;
  /** Optional distributed Linux Docker compute cluster router (#1380). */
  cluster?: ClusterManager;
  /** Optional directory holding pre-built `bot-ssh-relay` binaries (#1443). */
  relayBinariesDir?: string;
  /** Optional configuration for the async webhook_inbox consumer (#1402). */
  webhooks?: Omit<WebhookProcessorOptions, 'githubUrl' | 'engine'> & { automatic?: boolean };
  onWebhooks?: (processor: WebhookProcessor) => void;
  /** Optional configuration for the isolated personal delegates execution engine. */
  personalDelegates?: PersonalDelegateEngineOptions & { automatic?: boolean };
  onPersonalDelegates?: (engine: PersonalDelegateEngine) => void;
  /** Optional configuration for Personal Agent event subscriptions, consumer, and real-time WS/SSE broker (#340). */
  agentEvents?: AgentEventsServiceOptions & PersonalAgentEventConsumerOptions & PersonalEventBrokerOptions & { automatic?: boolean };
  onAgentEvents?: (runtime: { service: PersonalAgentEventsService; consumer: PersonalAgentEventConsumer; broker: PersonalEventBroker }) => void;
  /** Optional configuration for LaunchPad's platform-managed serial merge queue (#609). */
  mergeQueue?: PlatformMergeQueueOptions & { automatic?: boolean };
  onMergeQueue?: (service: PlatformMergeQueueService) => void; }
function respond(res: ServerResponse, status: number, value: Json): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value));
}
/**
 * The rest of a body that was answered before it was read (#56): what the client still sends is dropped as it arrives and
 * never kept, so the answer reaches it and the connection stays usable. A client that keeps sending past the grace period
 * loses its connection; destroying a socket a client is still writing to would reset it and take the answer with it.
 */
function dropRestOfBody(req: IncomingMessage, res: ServerResponse, graceMs = 5000): void {
  if (req.readableEnded || req.destroyed) return;
  const discard = () => {};
  const stop = () => { clearTimeout(timer); req.off('data', discard); };
  const timer = setTimeout(() => { stop(); res.socket?.destroy(); }, graceMs);
  timer.unref?.();
  req.on('data', discard);
  req.once('end', stop); req.once('close', stop); req.once('error', stop);
}
// The notes-volume half of readiness: the volumes the manager still owns for repositories this deployment no longer has,
// with their count, their oldest age and the tiers that decide when the deployment reports itself unhealthy (#771).
async function notesReport(store: Store, options: Options): Promise<ReclaimReport> {
  const threshold = options.notesOrphanThreshold ?? 10, maxAgeMs = options.notesOrphanMaxAgeMs ?? 7 * 24 * 3600_000;
  const warnAgeMs = options.notesOrphanWarnAgeMs ?? 24 * 3600_000;
  // One instance per process: a reclaimer created per readiness call would report retrying/abandoned as zero forever.
  const reclaimer = options.notesReclaimer ?? (options.projects ? new NotesReclaimer(store, options.projects) : null);
  if (reclaimer) return await reclaimer.report(threshold, maxAgeMs, warnAgeMs);
  const intents = await notesOrphanIntents(store), ages = intents.map(intent => Date.parse(intent.first_failed_at)).filter(Number.isFinite);
  const oldest = ages.length ? Math.max(0, Math.round((Date.now() - Math.min(...ages)) / 1000)) : null;
  return { orphans: intents.length, threshold, oldest_seconds: oldest, max_age_seconds: Math.round(maxAgeMs / 1000), warn_age_seconds: Math.round(warnAgeMs / 1000),
    retrying: 0, abandoned: 0, trajectory_orphans: orphanTrajectoryDirectories(store).length,
    over_threshold: intents.length > threshold, over_age: oldest !== null && oldest * 1000 > maxAgeMs };
}
/**
 * Whether an HTTP request targets a route that intentionally holds the response open (SSE, NDJSON/HTTP long-polling,
 * or streaming model proxy) and therefore must be excluded from `StallMonitor.request(...)` `[slow]` request alerts.
 */
export function isLongRunningStreamRequest(method: string | undefined, rawUrl: string | undefined): boolean {
  const m = (method || 'GET').toUpperCase();
  let path = '/';
  let query = '';
  try {
    const parsed = new URL(rawUrl || '/', 'http://localhost');
    path = parsed.pathname;
    query = parsed.search;
  } catch {
    const [p = '/', q = ''] = (rawUrl || '/').split('?', 2);
    path = p;
    query = q ? '?' + q : '';
  }
  if (path === '/api/agent/v1/events/stream') return true;
  if (m === 'GET' && /^\/api\/management\/conversations\/[a-f0-9]+\/events$/.test(path)) {
    return new URLSearchParams(query).get('stream') === '1';
  }
  if (m === 'GET' && path === '/cluster/nodes/poll') return true;
  if (path === '/cluster/nodes/model-proxy') return true;
  return false;
}

export const DEFAULT_MAX_LOGIN_ATTEMPT_BUCKETS = 10_000;
export const DEFAULT_LOGIN_ATTEMPT_WINDOW_MS = 15 * 60_000;
export const DEFAULT_LOGIN_MAX_ATTEMPTS = 20;

/**
 * Fail-closed bounded in-memory rate limiter for `/api/auth/login` buckets.
 * Prunes expired buckets on check, guarantees `size <= maxBuckets`, and rejects unseen keys with
 * `429 login_rate_limited` when full while allowing already-tracked keys below `maxAttempts` to proceed.
 */
export class LoginAttemptLimiter {
  private readonly buckets = new Map<string, { n: number; until: number }>();
  readonly maxBuckets: number;
  readonly windowMs: number;
  readonly maxAttempts: number;
  private readonly now: () => number;

  constructor(options: { maxBuckets?: number; windowMs?: number; maxAttempts?: number; now?: () => number } = {}) {
    this.maxBuckets = Math.max(1, Math.floor(options.maxBuckets ?? DEFAULT_MAX_LOGIN_ATTEMPT_BUCKETS));
    this.windowMs = Math.max(1000, Math.floor(options.windowMs ?? DEFAULT_LOGIN_ATTEMPT_WINDOW_MS));
    this.maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? DEFAULT_LOGIN_MAX_ATTEMPTS));
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.buckets.size;
  }

  prune(now = this.now()): void {
    for (const [ip, count] of this.buckets) {
      if (count.until <= now) this.buckets.delete(ip);
    }
  }

  /** Consumes one attempt for `key`; returns false when rate-limited (fail-closed if full for an unseen key). */
  consume(key: string, now = this.now()): boolean {
    this.prune(now);
    const existing = this.buckets.get(key);
    if (existing) {
      if (existing.n >= this.maxAttempts) return false;
      existing.n++;
      this.buckets.delete(key);
      this.buckets.set(key, existing);
      return true;
    }
    if (this.buckets.size >= this.maxBuckets) return false;
    this.buckets.set(key, { n: 1, until: now + this.windowMs });
    return true;
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  clear(): void {
    this.buckets.clear();
  }
}

// Deployment-level trust for the password-login limit, kept out of the shared options object: only the login route
// reads it, and it never travels with requests into the rest of the control plane.
export function createControlPlane(options: Options, security: { trustedProxies?: readonly string[] } = {}) {
  const { store } = options;
  if (options.publicOrigin && options.publicBoardOrigin && sameOriginHostname(options.publicOrigin, options.publicBoardOrigin)) {
    throw new Error('publicBoardOrigin must use a different hostname from publicOrigin');
  }
  configurePublicBoard(store, {
    ...(options.publicOrigin !== undefined ? { publicOrigin: options.publicOrigin } : {}),
    ...(options.publicBoardOrigin !== undefined ? { publicBoardOrigin: options.publicBoardOrigin } : {}),
  });
  const githubLogin = options.githubLogin || new GitHubLogin(store, {
    identity: options.githubIdentity, environment: () => options.githubOAuth, defaultOrigin: options.publicOrigin,
    apiUrl: options.githubUrl || options.githubOAuth?.apiUrl, webUrl: options.githubOAuth?.webUrl,
  });
  if (options.installations && !options.installations.onSynced) {
    options.installations.onSynced = () => githubLogin.identity?.scheduleMemberSync();
  }
  const onboarding = options.onboarding || new Onboarding(store, options.githubUrl ? { githubUrl: options.githubUrl } : undefined);
  onboarding.options.githubLogin = githubLogin;
  const installationSetup = options.installationSetup || new InstallationSetup(store, {
    verifyInstallation: (session, installation) => githubLogin.identity?.verifyInstallation(session, installation) || Promise.resolve(null),
  });
  const rules = options.engine?.rules || new RuleService(store, options.projects?.manager);
  const taskCommands = new TaskCommands(store,{active:id=>!!options.engine?.active.has(id),tick:()=>options.engine?.tick()});
  const sharedManagement = new ManagementService(store,rules,taskCommands,options.projects?.manager??options.engine?.manager,options.githubUrl);
  const assistants = new AssistantComputerService(store, options.projects?.manager ?? options.engine?.manager, options.assistantHomes);
  const toolsManager = options.projects?.manager ?? options.engine?.manager;
  const agentTools = options.agentTools ?? new AgentToolManager({
    volumeRoot: process.env.BOT_AGENT_TOOLS_DIR || DEFAULT_AGENT_TOOLS_ROOT,
    protectedVersions: cli => activeCliVersions(store, cli),
    ...(toolsManager ? {
      acpBuilder: async req => {
        await toolsManager.call('POST', '/v1/agent-tools/install-acp', {
          product: req.product,
          version: req.version,
          source_dir: req.containerSourceDir,
          uv_bin: req.containerUvBin,
          offline: Boolean(req.offline),
        }, 20 * 60_000);
      },
    } : {}),
  });
  const cliSubscriptions = options.cliSubscriptions ?? new CliSubscriptionService({
    store,
    toolsRoot: agentTools.volumeRoot,
    onAccountDisabledOrDeleted: accountId => {
      void antigravityAccess.revokeAccount(accountId);
    },
  });
  registerStoreSubscriptionService(store, cliSubscriptions);
  const projectTools = options.projectTools ?? new ProjectToolsService(store, {
    root: options.projectToolsDir ?? process.env.BOT_PROJECT_TOOLS_DIR ?? (options.assistantHomes ? DEFAULT_PROJECT_TOOLS_ROOT : undefined),
    manager: toolsManager,
    reconcile: () => { void options.projects?.reconcile().catch(() => {}); },
  });
  const sync = options.sync ?? createDefaultSyncRuntime({
    store,
    manager: options.cluster ?? toolsManager,
    projectTools,
    agentToolsRoot: agentTools.volumeRoot,
    assistantHomes: assistants.homes,
    assistantHomesRoot: options.assistantHomes,
    ...(options.cluster?.getSyncTokens() ? { tokens: options.cluster.getSyncTokens() } : {}),
    ...options.syncOptions,
  });
  const cluster = options.cluster ?? new ClusterManager({
    store,
    localManager: toolsManager,
    syncTokens: sync.tokens,
    imageTag: options.imageTag,
  });
  if (!cluster.getSyncTokens()) cluster.setSyncTokens(sync.tokens);
  bindStoreClusterHub(store, cluster.hub);
  const relayBinaries = new RelayBinariesService(resolveRelayBinariesDir(options.relayBinariesDir));
  sharedManagement.assistants = assistants;
  sharedManagement.projectTools = projectTools;
  sharedManagement.gitCache = options.gitCache ?? options.engine?.gitCache;
  sharedManagement.boards = options.boards;
  sharedManagement.actionsScheduleGuard = options.actionsScheduleGuard;
  if (options.engine && options.boards && !options.engine.boards) options.engine.boards = options.boards;
  sharedManagement.reconcileProjects = () => {
    void options.projects?.reconcile().catch(() => {});
    githubLogin.identity?.scheduleMemberSync();
  };
  registerKnowledge(sharedManagement);
  sharedManagement.register('configuration.pr',new ConfigurationPR(sharedManagement,options.githubUrl));
  const managementApi = new ManagementApi(sharedManagement);
  // Feishu turns renew a lapsed GitHub proof the way console writes do (#846), with the deployment's current GitHub login.
  const channels = new ChannelService(store, managementApi.agent, { ...options.channels, githubUrl:options.channels?.githubUrl??options.githubUrl, manager:options.channels?.manager??options.projects?.manager??options.engine?.manager,
    platformAlertIntervalMs: options.channels?.platformAlertIntervalMs ?? options.runtimeHealth?.config.pushIntervalMs,
    github: () => githubLogin.identity, get origin() { return options.channels?.origin || githubLogin.origin || options.publicOrigin; } });
  const channelApi = new ChannelApi(channels), channelConnections = new ChannelConnections(channels);
  options.onChannels?.(channels);
  const deliveryWeeklyReport = new DeliveryWeeklyReportWorker(store, channels, options.deliveryWeeklyReport);
  sharedManagement.deliveryWeeklyReportWorker = deliveryWeeklyReport;
  options.onDeliveryWeeklyReport?.(deliveryWeeklyReport);
  const schedules = new ScheduleService(store, sharedManagement, channels, options.schedules?.clock);
  registerScheduledChecks(schedules);
  const scheduler = new Scheduler(schedules); options.onSchedules?.(scheduler);
  const consolidation = new MemoryConsolidationService({
    store,
    manager: options.projects?.manager ?? options.engine?.manager,
    management: sharedManagement,
    channels,
    assistants,
    engine: options.engine,
    projects: options.projects,
    clock: options.consolidation?.clock,
    tickMs: options.consolidation?.tickMs,
    firstDelayMs: options.consolidation?.firstDelayMs,
    runner: options.consolidation?.runner,
  });
  const consolidationApi = new MemoryConsolidationApi(store, consolidation, sharedManagement, channels, assistants);
  const prevOnDisabled = channels.serviceBindings.onDisabled;
  channels.serviceBindings.onDisabled = chatId => { prevOnDisabled?.(chatId); void consolidation.stopScope('group_assistant', chatId).catch(error => console.error('[memory-consolidation] stopping a disabled group failed:', error)); };
  options.onConsolidation?.(consolidation);
  const personalDelegates = new PersonalDelegateEngine(store, {
    githubUrl: options.githubUrl,
    consoleOrigin: options.publicOrigin ?? null,
    assistants,
    gitCache: options.gitCache ?? options.engine?.gitCache,
    ...options.personalDelegates,
  });
  options.onPersonalDelegates?.(personalDelegates);
  const platformMergeQueue = new PlatformMergeQueueService(store, {
    githubUrl: options.githubUrl,
    ...options.mergeQueue,
  });
  options.onMergeQueue?.(platformMergeQueue);
  const webhooks = new WebhookProcessor(store, {
    githubUrl: options.githubUrl,
    boards: options.boards,
    engine: options.engine,
    actionsScheduleGuard: options.actionsScheduleGuard,
    personalDelegates,
    ...options.webhooks,
  });
  options.onWebhooks?.(webhooks);
  const removal = new ProjectRemoval(store, options.installations, options.projects, options.engine, 120_000, projectTools, consolidation, webhooks, options.boards);
  const dispatchBacklog = options.dispatchBacklog ?? new DispatchBacklogMonitor(store);
  dispatchBacklog.setNotifier(payload => channels.notifyPlatformAlert(payload));
  options.onDispatchBacklog?.(dispatchBacklog);
  const ownedRuntimeHealth = !options.runtimeHealth;
  const runtimeHealth = options.runtimeHealth ?? new RuntimeHealthMonitor({
    store,
    stalls: options.stalls,
    slowStatements,
    dispatchBacklog,
  });
  registerDefaultRuntimeGauges(runtimeHealth, {
    store,
    activeTasks: () => options.engine?.active.size ?? 0,
    webhookProcessor: () => webhooks.stats(),
  });
  runtimeHealth.setNotifier(payload => channels.notifyPlatformAlert(payload));
  options.onRuntimeHealth?.(runtimeHealth);
  const storage = options.storage ?? new StorageReport(store, options.projects?.manager, {}, undefined, undefined, options.stalls, dispatchBacklog, runtimeHealth,
    new ResourceMetrics({ store, manager: options.projects?.manager, runtimeHealth, dispatchBacklog }));
  const releases = options.releases || new ReleaseService(store, options.githubUrl);
  const loginAttempts = new LoginAttemptLimiter();
  const requestOrigin = (req: IncomingMessage) => `${options.secureCookies ? 'https' : 'http'}://${req.headers.host}`;
  const deploymentOrigin = (req: IncomingMessage) => options.publicOrigin || requestOrigin(req);
  const agentApiOrigin = (req: IncomingMessage) => githubLogin.entry || githubLogin.savedOrigin || deploymentOrigin(req);
  const agentEventsService = new PersonalAgentEventsService(store, {
    githubUrl: options.githubUrl,
    ...options.agentEvents,
  });
  const agentEventsConsumer = new PersonalAgentEventConsumer(store, {
    githubUrl: options.githubUrl,
    ...options.agentEvents,
  });
  const agentEventsBroker = new PersonalEventBroker(store, agentEventsService, options.agentEvents);
  options.onAgentEvents?.({ service: agentEventsService, consumer: agentEventsConsumer, broker: agentEventsBroker });
  const agentApiService = new AgentApiService(store, sharedManagement, agentEventsService);
  const handleAgentApi = createAgentApiHttpHandler({
    store,
    service: agentApiService,
    broker: agentEventsBroker,
    resolveOrigin: agentApiOrigin,
    version: options.imageTag || 'dev',
  });
  const handleBoardOidc = createBoardOidcHttpHandler({
    store,
    boards: options.boards,
    fallbackOrigin: options.publicOrigin,
    oidcKeys: options.boardOidcKeys,
  });
  const loopback = (req: IncomingMessage) => { try { return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL('http://' + req.headers.host).hostname); } catch { return false; } };
  // Writes come from the deployment origin, the single public entry, or a console address saved before the single entry.
  // A browser on this machine stays writable even when those name another address: DNS rebinding cannot send a loopback Host.
  const writableOrigins = (req: IncomingMessage) => [deploymentOrigin(req), githubLogin.entry, githubLogin.savedOrigin, ...(loopback(req) ? [requestOrigin(req)] : [])];
  const secureCookie = (req: IncomingMessage) => {
    if (options.secureCookies) return true;
    // Login/logout POSTs have already passed the Origin fence; a new alias must not change local recovery cookies.
    if (req.method === 'POST' && req.headers.origin) return req.headers.origin.startsWith('https:');
    return options.publicOrigin?.startsWith('https:') ||
      [githubLogin.entry, githubLogin.savedOrigin].some(origin => origin?.startsWith('https:') && new URL(origin).host === req.headers.host);
  };
  const cookie = (req: IncomingMessage, token: string, age = 43200) => `bot_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${age}${secureCookie(req) ? '; Secure' : ''}`;
  const browserCookie = (req: IncomingMessage, token: string) => `bot_oauth=${token}; HttpOnly; SameSite=Lax; Path=/auth/github; Max-Age=600${secureCookie(req) ? '; Secure' : ''}`;
  const browserToken = (req: IncomingMessage) => req.headers.cookie?.split(';').map(c => c.trim()).find(c => c.startsWith('bot_oauth='))?.slice(10) || '';
  // Setup creates the first super administrator, the last one can be neither demoted nor deleted, and GitHub sign-in
  // (which creates project administrators) only starts once set up: a super administrator exists exactly when set up.
  const initialized = () => store.directory.users().some(u => u.role === 'super_admin');
  // Errors contain stable codes only: never echo a request, credential, SQL statement or stack.
  const wrap = (fn: (req: IncomingMessage, res: ServerResponse) => Promise<void>) => async (req: IncomingMessage, res: ServerResponse) => {
    const done = isLongRunningStreamRequest(req.method, req.url)
      ? undefined
      : options.stalls?.request(req.method || 'GET', req.url?.includes('/pr-media') ? '/pr-media' : req.url);
    if (done) res.on('close', done);
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff');
    const consoleBoardOrigin = independentBoardOrigin(store);
    const consoleFrameSrc = consoleBoardOrigin ? `frame-src 'self' ${consoleBoardOrigin}` : `frame-src 'self'`;
    res.setHeader('Content-Security-Policy', `default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' https://avatars.githubusercontent.com; ${consoleFrameSrc}; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://github.com`);
    try { await fn(req, res); }
    catch (error) {
      if (!res.headersSent) respond(res, error instanceof HttpError ? error.status : 503, { error: error instanceof HttpError ? error.code : 'service_unavailable', ...(error instanceof HttpError && error.field ? { field: error.field } : {}),
        ...(error instanceof HttpError && error.detail ? { detail: error.detail } : {}) });
      else res.end();
    }
  };
  // Public boards are served exclusively on a dedicated independent board origin, never on the console host.
  const BOARD_INDEPENDENT_CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; worker-src 'self' blob:; img-src 'self' https: data: blob:; font-src 'self' data:; connect-src 'self' https:; object-src 'none'; frame-src 'self'; frame-ancestors 'self'; base-uri 'self'";
  // The single business listener. GitHub and Feishu deliveries and public boards come first: each
  // authenticates itself (signature or published board) and never needs a browser session, Origin or CSRF token.
  // Public boards require an independent origin: Host-based isolation runs before every other route so the board origin
  // never touches cookies, auth, /api/* or console assets, while the console host redirects board paths when configured
  // and returns 404 when no independent board origin is configured (never serving boards on the console origin).
  const server = createServer(wrap(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost'), path = url.pathname, method = req.method || 'GET';
    const boardOrigin = independentBoardOrigin(store);
    const isBoardHost = !!boardOrigin && hostMatchesOrigin(req.headers.host, boardOrigin);
    if (isBoardHost) {
      res.setHeader('Referrer-Policy', 'same-origin');
      res.setHeader('Content-Security-Policy', BOARD_INDEPENDENT_CSP);
      if (method === 'GET' && path === '/.well-known/bot-webhook-probe') {
        respond(res, 200, onboarding.probe(url.searchParams.get('nonce') || ''));
        return;
      }
      if (path === '/' && ['GET', 'HEAD'].includes(method)) {
        res.writeHead(308, { Location: '/dashboard/' });
        res.end();
        return;
      }
      if (options.boards && /^\/(dashboard|boards)(\/|$)/.test(path)) {
        if (await options.boards.serve(req, res, url, { independentHost: true })) return;
      }
      return fail(404, 'not_found');
    }
    if (invokesHostedMedia(req.url || '')) return await serveHostedMedia(store, req, res);
    if (method === 'GET' && path === '/.well-known/bot-webhook-probe') { respond(res, 200, onboarding.probe(url.searchParams.get('nonce') || '')); return; }
    if (/^\/(dashboard|boards)(\/|$)/.test(path)) {
      if (boardOrigin && ['GET', 'HEAD'].includes(method)) {
        res.writeHead(307, { Location: `${boardOrigin}${path}${url.search}` });
        res.end();
        return;
      }
      return fail(404, 'not_found');
    }
    // Degraded opaque-origin sandbox preview on console host when no independent board origin is configured:
    // token-authenticated before session handling so cookies are never read or issued, and enforced via sandbox CSP.
    if (options.boards && /^\/board-preview(\/|$)/.test(path)) {
      if (await options.boards.serveSandboxPreview(req, res, url)) return;
      return fail(404, 'not_found');
    }
    if (req.method === 'GET' && path === '/healthz') { if (store.isClosed) fail(503, 'closed'); respond(res, 200, { ok: true }); return; }
    // Readiness carries the data condition liveness must not (#771): a deletion answers 200 once its rows commit and
    // reclaims the notes volume afterwards (#758), so a volume left behind is a promise to watch, not to restart for.
    if (req.method === 'GET' && path === '/readyz') {
      await store.pg.sql`SELECT 1`;
      const report = await notesReport(store, options);
      respond(res, report.over_threshold || report.over_age ? 503 : 200, { ok: !report.over_threshold && !report.over_age, notes_volumes: report }); return;
    }
    const feishu = /^\/hooks\/feishu\/([a-f0-9]{48})$/.exec(path);
    if (req.method === 'POST' && feishu) {
      const raw = await readBody(req, 2 * 1024 * 1024); if (!raw.complete) fail(413, 'payload_too_large');
      respond(res, 200, await channels.receiveHTTP(feishu[1]!, req.headers, raw.bytes)); return;
    }
    if (await sync.handleHttp(req, res, url)) return;
    if (await cluster.hub.handleHttp(req, res, url)) return;
    if (await relayBinaries.handlePublicHttp(req, res, url)) return;
    const match = /^\/hooks\/github\/([a-f0-9]{48})\/([a-f0-9]{48})$/.exec(path);
    if (method === 'POST' && match) {
      const input = await readBody(req, options.maxBodyBytes ?? 2 * 1024 * 1024);
      const result = await acceptWebhook(store, match[1]!, match[2]!, req.headers, input.bytes, input.complete);
      respond(res, result.status, result.response);
      // Downstream processing (external GitHub preflight, task/dispatch fan-out, board queue, branch cleanup)
      // runs asynchronously off the HTTP request path via webhook_inbox (#1402).
      if (result.status === 200) {
        if (result.queued && options.webhooks?.automatic !== false) webhooks.wake();
        const refs = result.memberSync;
        if (result.sync && options.installations) {
          void options.installations.sync(match[1]!).then(
            () => githubLogin.identity?.scheduleMemberSync(refs.length ? refs : undefined),
            () => { if (refs.length) githubLogin.identity?.scheduleMemberSync(refs); },
          );
        } else {
          if (result.sync) await githubLogin.identity?.reconcileAllGrants();
          if (refs.length) githubLogin.identity?.scheduleMemberSync(refs);
        }
      }
      return;
    }
    const githubIdentity = githubLogin.identity;
    if (method === 'GET' && path === '/api/auth/github/status') { respond(res, 200, { enabled: !!githubIdentity }); return; }
    if (method === 'GET' && path === '/auth/github/start') {
      if (!initialized()) return fail(409, 'local_recovery_setup_required');
      if (!githubIdentity) return fail(503, 'github_login_not_configured');
      const browser = randomId(), result = await githubIdentity.begin(browser, 'login');
      res.setHeader('Set-Cookie', browserCookie(req, browser)); res.writeHead(303, { Location: result.url }); res.end(); return;
    }
    if (method === 'GET' && path === '/auth/github/delegate/start') {
      if (!initialized()) return fail(409, 'local_recovery_setup_required');
      const currentUser = actor(store, req);
      const principalId = currentUser.context?.principal_id || currentUser.id;
      const accountId = url.searchParams.get('account_id') || '';
      const returnTo = url.searchParams.get('return_to') || undefined;
      const browser = randomId();
      const result = await beginWorkingAppDelegateOAuth(store, {
        principalId,
        browser,
        sessionRef: sessionToken(req),
        accountId,
        returnTo,
        consoleOrigin: deploymentOrigin(req),
        webUrl: options.githubOAuth?.webUrl,
      });
      res.setHeader('Set-Cookie', browserCookie(req, browser));
      res.writeHead(303, { Location: result.url });
      res.end();
      return;
    }
    if (method === 'GET' && path === '/auth/github/callback') {
      res.setHeader('Referrer-Policy', 'no-referrer');
      const oauthState = url.searchParams.get('state') || '';
      const oauthCode = url.searchParams.get('code') || '';
      if (await isDelegateOAuthState(store, oauthState)) {
        try {
          const outcome = await completeWorkingAppDelegateOAuth(store, browserToken(req), oauthState, oauthCode, sessionToken(req), {
            consoleOrigin: deploymentOrigin(req),
            apiUrl: options.githubUrl || options.githubOAuth?.apiUrl,
            webUrl: options.githubOAuth?.webUrl,
          });
          res.setHeader('Set-Cookie', browserCookie(req, ''));
          res.writeHead(303, { Location: '/?delegate_auth=1' + outcome.return_to.slice(1) });
          res.end();
        } catch (error) {
          const code = error instanceof HttpError ? error.code : 'github_oauth_unavailable';
          res.setHeader('Set-Cookie', browserCookie(req, ''));
          res.writeHead(303, { Location: '/?delegate_auth_error=' + encodeURIComponent(code) + '#/me/delegates' });
          res.end();
        }
        return;
      }
      if (!githubIdentity) return fail(503, 'github_login_not_configured');
      try {
        const result = await githubIdentity.callback(browserToken(req), oauthState, oauthCode, sessionToken(req));
        if (githubLogin.identity !== githubIdentity) return fail(409, 'github_login_configuration_changed');
        const credentials = await githubIdentity.issueSession(result.principal_id, result.identity_id);
        if (result.setup_state) await installationSetup.bindIdentity(result.setup_state, githubIdentity.sessionReference(credentials.token));
        res.setHeader('Set-Cookie', [cookie(req, credentials.token), browserCookie(req, '')]); res.writeHead(303, { Location: '/?github_auth=1#/identity' }); res.end();
      } catch (error) {
        const code = error instanceof HttpError ? error.code : 'github_oauth_unavailable';
        res.writeHead(303, { Location: '/?auth_error=' + encodeURIComponent(code) + '#/identity' }); res.end();
      } return;
    }
    if (method === 'GET' && path === '/onboarding/github/callback') {
      const outcome = await onboarding.callback(url.searchParams.get('code') || '', url.searchParams.get('state') || '');
      res.writeHead(303, { Location: outcome.redirect }); res.end(); return;
    }
    if (method === 'GET' && path === '/onboarding/github/setup') {
      res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
      const state = url.searchParams.get('state') || '';
      const installationId = url.searchParams.get('installation_id') || '';
      const action = url.searchParams.get('setup_action') || 'install';
      if (!state) {
        const untracked = untrackedGithubSetupStatus(installationId, action);
        if (untracked) {
          res.writeHead(303, { Location: githubSetupReturnPath(untracked) }); res.end(); return;
        }
      }
      try {
        const result = await installationSetup.callback(state, installationId, action);
        const rawStatus = result && typeof result === 'object' && !Array.isArray(result) && typeof (result as { status?: unknown }).status === 'string' ? (result as { status: string }).status : 'ready';
        const status = rawStatus === 'waiting_identity' && action === 'request' ? 'waiting_approval_identity' : rawStatus;
        res.writeHead(303, { Location: githubSetupReturnPath(status) }); res.end();
      } catch (error) {
        const code = error instanceof HttpError ? error.code : 'github_setup_failed';
        res.writeHead(303, { Location: githubSetupErrorReturnPath(code) }); res.end();
      } return;
    }
    if (await handleAgentSkillDocs(req, res, url, options.staticDirectory, agentApiOrigin)) return;
    const asset = consoleAssets[path];
    if (method === 'GET' && asset) {
      const [name, mime] = asset; const bytes = await readStaticAsset(options.staticDirectory, name);
      const type = mime.startsWith('image/') ? mime : `${mime}; charset=utf-8`;
      res.writeHead(200, { 'Content-Type': type }); res.end(bytes); return;
    }
    if (!path.startsWith('/api/')) return fail(404, 'not_found');
    if (path === '/api/agent/v1' || path.startsWith('/api/agent/v1/')) {
      if (path === '/api/agent/v1/events/stream') {
        req.setTimeout(0);
        res.setTimeout(0);
      } else if (method === 'POST' && (path === '/api/agent/v1/mcp' || path === '/api/agent/v1/tools/board_extension_run' || /\/board\/extensions\/[^/]+\/runs$/.test(path))) {
        res.setTimeout(960_000);
      }
      if (await handleAgentApi(req, res, url)) return;
    }
    if (path === '/api/board-ingest/v1' || path.startsWith('/api/board-ingest/v1/')) {
      if (method === 'PUT' || method === 'POST') {
        req.setTimeout(120_000);
        res.setTimeout(120_000);
      }
      if (await handleBoardOidc(req, res, url)) return;
    }
    if (path === '/api/setup' && method === 'GET') { respond(res, 200, { initialized: initialized() }); return; }
    const mutation = !['GET', 'HEAD'].includes(method);
    if (mutation && req.headers.origin) {
      if (!writableOrigins(req).includes(req.headers.origin)) fail(403, 'origin_forbidden');
    }
    if (path === '/api/setup' && method === 'POST' && initialized()) fail(409, 'already_initialized');
    const publicRequest = path === '/api/setup' && method === 'POST' || path === '/api/auth/login' && method === 'POST';
    let user = publicRequest ? null : actor(store, req);
    if (user && mutation && req.headers['x-csrf-token'] !== user.csrf) fail(403, 'csrf_required');
    // Deleting a management conversation (#56) sends no body, so it is answered before the generic JSON body read: the
    // session, Origin and CSRF checks above still decide who may ask.
    if (method === 'DELETE' && /^\/api\/management\/conversations\/[a-f0-9]+$/.test(path)) {
      if (!user) return fail(401, 'login_required');
      if (githubIdentity && await githubIdentity.renewIfLapsed(user.id)) user = actor(store, req);
      const managementActor = resolveActor(store, sessionToken(req), { channel: 'web' });
      await store.withAuthorizationGuard(() => assertCurrent(managementActor), async () => {
        // The deletion answers with no content, and so does a repeated one: what it removed is not something the answer
        // has to repeat. An unhandled route is not a deletion.
        if (!(await managementApi.api(managementActor, method, url, {}))) fail(404, 'conversation_not_found');
        res.writeHead(204); res.end();
      }, managementActor.principal_id, digest(sessionToken(req)));
      return;
    }
    // Console attachments (#56): an upload's body is the attachment itself and a read answers with the bytes, so both
    // are answered before the generic JSON body read; the session, Origin and CSRF checks above still decide who may ask.
    const resourceUpload = method === 'POST' ? /^\/api\/management\/conversations\/([a-f0-9]+)\/resources$/.exec(path) : null;
    const resourceRead = /^\/api\/management\/resources\/([a-zA-Z0-9_-]{2,120})$/.exec(path);
    // A transcription carries no body and holds its service's own timeout, so it is answered here too, before the
    // JSON body read and away from the request length limits a turn's answer is not subject to (#56).
    const resourceTranscribe = method === 'POST' ? /^\/api\/management\/resources\/([a-zA-Z0-9_-]{2,120})\/transcribe$/.exec(path) : null;
    const resourceTranscript = method === 'GET' ? /^\/api\/management\/resources\/([a-zA-Z0-9_-]{2,120})\/transcript$/.exec(path) : null;
    // A document's preview is a page of its own, not an API answer: served before the JSON body read with the
    // headers a sandboxed iframe needs (#56, section 3.4).
    const resourceHtml = method === 'GET' ? /^\/api\/management\/resources\/([a-zA-Z0-9_-]{2,120})\/html$/.exec(path) : null;
    const resourceHtmlText = method === 'GET' ? /^\/api\/management\/resources\/([a-zA-Z0-9_-]{2,120})\/text$/.exec(path) : null;
    if (resourceUpload || resourceRead && (method === 'GET' || method === 'DELETE') || resourceTranscribe || resourceTranscript || resourceHtml || resourceHtmlText) {
      if (!user) return fail(401, 'login_required');
      if (githubIdentity && await githubIdentity.renewIfLapsed(user.id)) user = actor(store, req);
      const managementActor = resolveActor(store, sessionToken(req), { channel: 'web' });
      await store.withAuthorizationGuard(() => assertCurrent(managementActor), async () => {
        if (resourceUpload) {
          // The display name travels in the query (UTF-8) or in X-Filename; it is only ever shown, never a path.
          const filename = url.searchParams.get('filename') ?? String(req.headers['x-filename'] ?? '');
          req.setTimeout(0); res.setTimeout(0);
          try { respond(res, 201, await managementApi.uploadResource(managementActor, resourceUpload[1]!, filename, req)); }
          catch (error) {
            // The body passed the cap and was left unread: the answer goes out now and the rest is dropped. A
            // refusal that read the whole body (an image too large in pixels) carries its reason in `detail`, and
            // dropping is then a no-op.
            if (!(error instanceof HttpError && error.code === 'attachment_too_large')) throw error;
            respond(res, 413, { error: error.code, ...(error.detail ? { detail: error.detail } : {}) });
            dropRestOfBody(req, res);
          }
          return;
        }
        if (resourceTranscribe) {
          // The service's own contract allows a minute; the sockets wait for the attempt, not for a body.
          req.setTimeout(0); res.setTimeout(0);
          respond(res, 202, await managementApi.transcribeResource(managementActor, resourceTranscribe[1]!));
          return;
        }
        if (resourceTranscript) {
          respond(res, 200, await managementApi.resourceTranscript(managementActor, resourceTranscript[1]!));
          return;
        }
        if (resourceHtml) {
          // The preview's own three layers: the sanitizer that built it, the sandbox CSP that frames it, and the
          // opaque iframe the console puts around it. No script, no outside fetch, no form, no navigation (#56).
          const { html } = await managementApi.resourceHtmlPreview(managementActor, resourceHtml[1]!);
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html),
            'Content-Security-Policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
            'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer',
            'Cross-Origin-Resource-Policy': 'same-origin',
          });
          res.end(html);
          return;
        }
        if (resourceHtmlText) {
          const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0);
          respond(res, 200, await managementApi.resourceHtmlText(managementActor, resourceHtmlText[1]!, offset));
          return;
        }
        if (method === 'GET') {
          const { data, mime, name, inline } = await managementApi.resourceBytes(managementActor, resourceRead![1]!);
          // The display name may be in any script: a header carries ASCII, so the real name travels in filename* (RFC 5987).
          const fallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
          const encoded = encodeURIComponent(name).replace(/['()*]/g, character => '%' + character.charCodeAt(0).toString(16).toUpperCase());
          res.writeHead(200, {
            'Content-Type': mime, 'Content-Length': data.length,
            'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${fallback}"; filename*=UTF-8''${encoded}`,
            // A resource served to a browser is inert whatever it is: the sandbox CSP holds even when the
            // disposition is ignored (#56 F12). The preview route carries its own, tighter policy.
            'Content-Security-Policy': "sandbox; default-src 'none'",
            'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin',
          });
          res.end(data);
          return;
        }
        await managementApi.removeResource(managementActor, resourceRead![1]!);
        res.writeHead(204); res.end();
      }, managementActor.principal_id, digest(sessionToken(req)));
      return;
    }
    // Streaming binary/archive upload for per-project read-only tools volume (#1322): runs BEFORE the 1 MiB JSON buffer
    // path so multi-GB tool packages stream straight to disk without buffering in control-plane memory.
    const projectToolsUpload = method === 'POST' ? /^\/api\/repositories\/([1-9]\d{0,19})\/tools\/upload$/.exec(path) : null;
    if (projectToolsUpload) {
      if (!user) return fail(401, 'login_required');
      if (githubIdentity && await githubIdentity.renewIfLapsed(user.id)) user = actor(store, req);
      const uploadActor = user, uploadContext = uploadActor.context!, uploadRepoId = projectToolsUpload[1]!;
      const uploadGuard = () => {
        assertCurrent(uploadContext);
        if (uploadActor.role !== 'super_admin' && !uploadActor.repositories.includes(uploadRepoId)) fail(403, 'repository_forbidden');
        authorize(uploadContext, 'config.write', { project_id: uploadRepoId });
      };
      uploadGuard();
      req.setTimeout(0);
      res.setTimeout(0);
      const uploaded = await store.withAuthorizationGuard(uploadGuard, () => projectTools.handleUpload(uploadActor, uploadRepoId, url, req), uploadContext.principal_id, digest(sessionToken(req)));
      void options.projects?.reconcile().catch(() => {});
      respond(res, 201, uploaded);
      return;
    }
    if (path === '/api/me/profile' || path === '/api/users' || path.startsWith('/api/users/') || path === '/api/storage/dispatch-backlog') res.setHeader('Cache-Control', 'private, no-store');
    const input: Json = mutation ? await readJsonInput(req, method, path) : {};
    if (path === '/api/setup' && method === 'POST') {
      fields(input, ['username', 'password']);
      const username = text(input.username, 100), encoded = await hashPassword(password(input.password)), id = randomId();
      await store.pg.transaction(async sql => {
        // Recheck after the asynchronous hash; the table lock orders two setups racing for the first account.
        await sql`LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE`;
        if ((await sql`SELECT 1 FROM users WHERE role = 'super_admin' LIMIT 1`).length) fail(409, 'already_initialized');
        await createUser(sql, { id, username, passwordHash: encoded, role: 'super_admin' });
        await usersChanged(store);
      });
      store.audit(id, 'system.initialized', id);
      const credentials = await createSession(store, id);
      res.setHeader('Set-Cookie', cookie(req, credentials.token)); respond(res, 201, { ok: true, csrf_token: credentials.csrf }); return;
    }
    if (path === '/api/auth/login' && method === 'POST') {
      fields(input, ['username', 'password']);
      const username = text(input.username, 100), value = password(input.password);
      // A reverse proxy hides every client behind its own address; the configured proxies name the real one.
      const key = loginBucket(req, security.trustedProxies || []);
      if (!loginAttempts.consume(key)) fail(429, 'login_rate_limited');
      // Usernames are unique in any letter case, so the sign-in matches them that way too.
      const [row] = await store.pg.sql<{ id: string; password_hash: string }[]>`SELECT id, password_hash FROM users WHERE lower(username) = lower(${username}) AND active`;
      const valid = row ? await verifyPassword(value, row.password_hash) : (await hashPassword(value), false);
      if (!valid) fail(401, 'invalid_login');
      // A concurrent administrator may have disabled this user during hashing.
      if (!(await store.pg.sql`SELECT 1 FROM users WHERE id = ${row!.id} AND active`).length) fail(401, 'invalid_login');
      const credentials = await createSession(store, row!.id); loginAttempts.reset(key);
      // A local account bound to GitHub reads valid cached derived grants directly (#1158); only a cold cache or a
      // pending proof triggers a non-blocking background check.
      if (githubIdentity) {
        if (await githubIdentity.lapsed(row!.id)) void Promise.resolve().then(() => githubIdentity.renewIfLapsed(row!.id)).catch(() => {});
        else await githubIdentity.syncPrincipalFromCache(row!.id);
      }
      res.setHeader('Set-Cookie', cookie(req, credentials.token)); respond(res, 200, { ok: true, csrf_token: credentials.csrf }); return;
    }
    if (!user) return fail(401, 'login_required');
    if (method === 'GET' && await sendBrowserEvidence(store, user, url, req, res)) return;
    // github_verification: the progress of a GitHub permission check running for this account (at sign-in, say), else null.
    if (path === '/api/auth/me' && method === 'GET') {
      respond(res, 200, {
        ...publicActor(user),
        can_manage_org_github_apps: await canManageAnyOrgGithubApp(store, user),
        can_manage_feishu_apps: user.context ? await applicationConsole(store, user.context) : false,
        // The experimental eval task-bank console ships dark (#83): only super admins learn the flag
        // exists, so every other session's identity payload stays byte-identical with the flag off.
        ...(user.role === 'super_admin' ? { eval_task_bank_ui: evalTaskBankUiEnabled(store), eval_skill_candidates_ui: evalSkillCandidatesUiEnabled(store), eval_skill_variants_pairing: evalSkillVariantsPairingEnabled(store), eval_skill_promotion: evalSkillPromotionEnabled(store), eval_pr_replay: evalPrReplayEnabled(store), dispatch_backlog: dispatchBacklog.status() } : {}),
        github_verification: githubIdentity?.verification(user.id) ?? null,
      });
      return;
    }
    if (path === '/api/identity/github/bind' && method === 'POST') {
      fields(input, ['setup_state']);
      if (!githubIdentity) return fail(503, 'github_login_not_configured');
      const browser = randomId(), result = await githubIdentity.begin(browser, 'bind', sessionToken(req), input.setup_state === undefined ? null : text(input.setup_state));
      res.setHeader('Set-Cookie', [cookie(req, sessionToken(req)), browserCookie(req, browser)]); respond(res, 201, result); return;
    }
    const verifiedGithubSessionRef = (principalId: string, token: string): string | null => {
      if (!githubIdentity) return null;
      const hasActiveGithub = store.directory.identities(principalId)
        .some(identity => identity.provider === 'github' && identity.status === 'active' && identity.has_credentials);
      return hasActiveGithub ? githubIdentity.sessionReference(token) : null;
    };
    if (path === '/api/identity/github/install' && method === 'POST') {
      fields(input, []);
      const installUrl = githubAppInstallUrl(store);
      const saved = onboardingObject(store, 'app');
      let accountId: string | undefined;
      {
        if (typeof saved?.account_id === 'string' && saved.account_id) accountId = saved.account_id;
      }
      if (!installUrl || !accountId) return fail(409, 'github_app_not_configured');
      const intent = await installationSetup.begin(accountId);
      const sessionRef = verifiedGithubSessionRef(user.id, sessionToken(req));
      if (sessionRef) await installationSetup.bindIdentity(intent.state, sessionRef);
      const url = new URL(installUrl);
      url.searchParams.set('state', intent.state);
      respond(res, 201, { url: url.href }); return;
    }
    if (path === '/api/identity/refresh' && method === 'POST') {
      fields(input, []);
      let status: string | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (githubIdentity) {
          // Bound so a stalled GitHub call cannot leave the console on "正在验证…" with no result.
          status = await Promise.race([
            githubIdentity.reverify(user.id),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new HttpError(504, 'github_verification_unavailable')), 20_000); })
          ]);
        }
        respond(res, 200, { ok: true, status: status ?? null }); return;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    // Canonical Event JSON Schema registry (shared across Feishu subscriptions, project triggers, and personal delegates).
    if (path === '/api/events/schemas' && method === 'GET') {
      const surfaceRaw = url.searchParams.get('surface');
      const surface = surfaceRaw && (EVENT_SURFACES as readonly string[]).includes(surfaceRaw)
        ? (surfaceRaw as EventSurface)
        : undefined;
      if (surfaceRaw && !surface) return fail(400, 'invalid_field', 'surface');
      const rawEvents = url.searchParams.get('events');
      const eventTypes = rawEvents ? rawEvents.split(',').map(s => s.trim()).filter(Boolean) : undefined;
      const includeExamples = url.searchParams.get('examples') !== '0';
      respond(res, 200, describeEventSchemas({ surface, event_types: eventTypes, include_examples: includeExamples }));
      return;
    }
    // Single-source-of-truth contract for QuickJS deterministic automation scripts (parallel to /api/events/schemas).
    if (path === '/api/events/automation-script-sdk' && method === 'GET') {
      const includeTemplates = url.searchParams.get('templates') !== '0';
      respond(res, 200, describeAutomationScriptSdk({ include_templates: includeTemplates }));
      return;
    }
    // #47: a person's own consent to the steward. It answers only its own path; every other /api/me/* path goes on to
    // the personal-delegate routes below.
    const stewardResult = await stewardAuthorizationApi(store, user, method, url, input);
    if (stewardResult) { respond(res, stewardResult.status, stewardResult.body); return; }
    // #78: /api/me/profile is the owner's private presentation, served by profileApi in the guarded
    // dispatch chain below. The personal-delegates console routes take every other /api/me/* path.
    if (path.startsWith('/api/me/') && path !== '/api/me/profile') {
      const meResult = await personalMeApi(store, user, method, url, input, {
        consoleOrigin: deploymentOrigin(req),
        onPersonalDelegateRunQueued: () => personalDelegates.wake(),
      });
      if (!meResult) return fail(404, 'not_found');
      respond(res, meResult.status, meResult.body);
      return;
    }
    if (path === '/api/auth/logout' && method === 'POST') {
      fields(input, []);
      const token = req.headers.cookie?.split(';').map(x => x.trim()).find(x => x.startsWith('bot_session='))?.slice(12) || '';
      await endSessions(store, { token_hash: digest(token) });
      res.setHeader('Set-Cookie', cookie(req, '', 0)); respond(res, 200, { ok: true }); return;
    }
    if (path === '/api/channels/bindings/issue' && method === 'POST') {
      fields(input, ['connector_id']);
      // The console issues a one-time 8-char short code for the chosen bot; sending it in private chat completes binding.
      respond(res, 201, await channels.bindings.issue(text(input.connector_id, 48), sessionToken(req))); return;
    }
    const bindingRequest = /^\/api\/channels\/bindings\/requests\/([a-f0-9]{64})$/.exec(path);
    if (bindingRequest && method === 'GET') {
      respond(res, 200, await channels.bindings.requestStatus(bindingRequest[1]!, sessionToken(req))); return;
    }
    // Safe shutdown before a version update (#1463): the same pause the deploy's CLI requests (src/safe-shutdown.ts).
    if (path === '/api/maintenance/safe-shutdown' && ['GET', 'POST', 'DELETE'].includes(method)) {
      superAdmin(user);
      if (method === 'POST') {
        fields(input, ['wait_seconds']);
        const seconds = Number(input.wait_seconds ?? defaultWaitMs / 1000);
        if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 6 * 3600) fail(400, 'invalid_wait_seconds');
        safeShutdown.begin({ waitMs: Number(seconds) * 1000, by: 'user:' + user.id });
        store.audit(user.id, 'maintenance.safe_shutdown', 'pause');
      } else if (method === 'DELETE') {
        safeShutdown.cancel('user:' + user.id);
        store.audit(user.id, 'maintenance.safe_shutdown', 'cancel');
      }
      respond(res, method === 'POST' ? 202 : 200, { pausing: safeShutdown.pausing, status: safeShutdown.current ?? await readPauseStatus(store) }); return;
    }
    if (path === '/api/maintenance/orphans' && method === 'GET') {
      superAdmin(user);
      // The listing names what cannot be reclaimed yet, so an operator sees the volume, its repository and its age.
      const report = await notesReport(store, options);
      // A manager that cannot be read keeps the durable intents and the report, as docs/design/console-and-api.md promises; the flag keeps
      // an empty list distinguishable from an unreadable one.
      const listing = await listNotesOrphans(store, options.projects);
      respond(res, 200, { notes_volumes: listing.orphans, notes_volumes_unreadable: listing.unreadable,
        trajectories: orphanTrajectoryDirectories(store), report }); return;
    }
    if (path === '/api/status' && method === 'GET') {
      respond(res, 200, { review_available: true, development_available: true, project_environments_available: true, model_calls_available: true }); return;
    }
    if (path === '/api/relay-binaries' && method === 'GET') {
      superAdmin(user);
      respond(res, 200, await relayBinaries.toApiJson()); return;
    }
    if (path.startsWith('/api/environments') && !options.projects) fail(503, 'manager_not_configured');
    // Writes are decided against the stored grants (#708): only a principal whose GitHub proof lapsed verifies, once, joining
    // a check already in flight. Everyone else's write sends nothing to GitHub.
    if (mutation && githubIdentity && await githubIdentity.renewIfLapsed(user.id)) user = actor(store, req);
    const current = user, context = current.context!, sessionHash = digest(sessionToken(req));
    if (path.startsWith('/api/channels/')) {
      const result = await store.withAuthorizationGuard(() => assertCurrent(context), async () =>
        await consolidationApi.channelApi(context, method, url, input) ?? await channelApi.api(context, method, url, input),
        context.principal_id, sessionHash);
      if (mutation && options.channels?.longConnections !== false) await channelConnections.reconcile();
      respond(res, method === 'POST' ? 201 : 200, result); return;
    }
    if(path.startsWith('/api/management/')){
      if(method==='POST'&&((path==='/api/management/commands'&&input.operation==='board.extension.run')||(path==='/api/management/query'&&input.operation==='preview_board_extension_change')))res.setTimeout(960_000);
      const managementActor=resolveActor(store,sessionToken(req),{channel:path.includes('/conversations')?'web':'api'});
      await store.withAuthorizationGuard(() => assertCurrent(managementActor), async () => {
        if(method==='GET'&&url.searchParams.get('stream')==='1')await managementApi.stream(managementActor,url,res);
        else respond(res,method==='POST'?201:200,(await managementApi.api(managementActor,method,url,input))!);
      }, managementActor.principal_id, sessionHash);
      return;
    }
    let resourceProject = /^\/api\/repositories\/([^/]+)/.exec(path)?.[1];
    const taskId = /^\/api\/tasks\/([^/]+)/.exec(path)?.[1];
    if (taskId) resourceProject = (await store.pg.sql`SELECT repository_id FROM tasks WHERE id=${taskId}`)[0]?.repository_id;
    const capability = /\/board\/(?:extensions\/[^/]+\/editor-preview-session|editor\/builtin-preview-session)$/.test(path) ? 'tasks.read'
      : /\/releases(?:\/|$)/.test(path) ? 'release.manage' : /\/(?:roles|skills)(?:\/|$)/.test(path) ? 'roles.edit'
      : /\/(?:memory|memories|memory-consolidation|knowledge|knowledge-files|knowledge-directories|notes|review-learnings)(?:\/|$)/.test(path) ? 'knowledge.write'
      : (path.startsWith('/api/tasks') || /\/overview\/(?:evaluate|goals|findings)(?:\/|$)/.test(path)) ? 'tasks.write' : 'config.write';
    // Every write and GitHub call rechecks the current grants (#521): the guard authorizes the target project, and
    // assertCurrent replays whatever else this request was authorized for once the principal has lost some authority.
    const guard = () => {
      assertCurrent(context);
      if (mutation) {
        if (resourceProject) {
          if (current.role !== 'super_admin' && !current.repositories.includes(resourceProject)) fail(403, 'repository_forbidden');
          authorize(context, capability, { project_id: resourceProject });
        }
        for (const field of ['repository_id', 'project_id']) if (typeof input[field] === 'string') authorize(context, capability, { project_id: input[field] as string });
      }
    };
    guard();
    if (path === '/api/agent-tools/install' || path === '/api/agent-tools/upgrade') res.setTimeout(1_200_000);
    if (mutation && (path === '/api/cli-subscriptions/login/start' || path === '/api/cli-subscriptions/login/complete' || /^\/api\/cli-subscriptions\/[^/]+\/refresh$/.test(path))) {
      res.setTimeout(120_000);
    }
    if (mutation && (path.startsWith('/api/nodes/') || /^\/api\/repositories\/[^/]+\/node$/.test(path))) res.setTimeout(300_000);
    if (mutation && /^\/api\/repositories\/[^/]+\/board\/extensions\/[^/]+\/(?:runs|apply-preview)$/.test(path)) res.setTimeout(960_000);
    const switchRuntime = {
      engine: options.engine,
      webhooks,
      boards: options.boards,
      onSwitched: (ids: string[]) => { for (const id of ids) githubLogin.identity?.scheduleRepositoryMemberSync(id); },
    };
    const agentTokensRes = await store.withAuthorizationGuard(guard,
      () => agentTokensConsoleApi(store, current, method, url, input, agentApiOrigin(req)), context.principal_id, sessionHash);
    if (agentTokensRes) {
      if (agentTokensRes.headers) {
        for (const [k, v] of Object.entries(agentTokensRes.headers)) res.setHeader(k, v);
      }
      respond(res, agentTokensRes.status, agentTokensRes.body);
      return;
    }
    const result = await store.withAuthorizationGuard(guard, async () =>
      await syncTokensApi(sync.tokens, user, method, url, input)
      ?? await clusterApi(cluster, user, method, url, input, {
        origin: mutation && req.headers.origin || deploymentOrigin(req),
        imageTag: options.imageTag,
        relayBinaries,
        onRebound: () => { void options.projects?.reconcile().catch(() => {}); }
      })
      ?? await feedbackApi(store, current, method, url, input)
      ?? await evalApi(store, current, method, url, input, { githubUrl: options.githubUrl })
      ?? await consolidationApi.api(current, method, url, input)
      ?? await identityApi(store, current, sessionToken(req), method, url, input)
      ?? await profileApi(store, user, method, url, input, sessionToken(req))
      ?? await releases.api(user, method, url, input)
      ?? await settingsApi(store, user, method, path, input, options.imageTag, options.projects?.manager, assistants)
      ?? await agentToolsApi(store, agentTools, user, method, path, input)
      ?? await cliSubscriptionsApi(cliSubscriptions, user, method, url, input)
      ?? await assistantComputersApi(assistants, user, method, path)
      ?? await storage.api(user, method, path, input, url.searchParams)
      ?? await serviceRolesApi(store, user, method, path, input)
      ?? await trustedOrganizationsApi(store, user, method, path, input)
      ?? await boardApi(store, user, method, url, input)
      ?? await requiredChecksApi(store, user, method, url, input, options.githubUrl)
      ?? await workbenchApi(store, user, method, url)
      ?? await overviewApi(store, user, method, url, input)
      ?? await prMetricsApi(store, user, method, url, input, options.prMetricsBackfill)
      ?? await approvalPolicyApi(store, user, method, url, input)
      ?? await approvalBreakGlassApi(store, user, method, url, input)
      ?? await approvalTighteningApi(store, user, method, url, input)
      ?? await approvalProposalApi(store, user, method, url, input)
      ?? await mergeQueueApi(store, user, method, url, input, { githubUrl: options.githubUrl })
      ?? await reviewPruningApi(store, user, method, url, input)
      ?? await publicBoardApi(store, user, method, url, input, options.boards, options.publicOrigin, {
        consoleOrigin: (mutation && req.headers.origin) || deploymentOrigin(req),
      })
      ?? await onboarding.api(user, method, url, input, mutation && req.headers.origin || deploymentOrigin(req), writableOrigins(req), () => verifiedGithubSessionRef(user.id, sessionToken(req)))
      ?? await orgGithubAppsApi(store, user, method, url, input, mutation && req.headers.origin || deploymentOrigin(req), {
        onboarding,
        sync: options.installations,
        installationSetup,
        githubUrl: options.githubUrl,
        runtime: switchRuntime,
        identitySessionRef: () => verifiedGithubSessionRef(user.id, sessionToken(req)),
        onSynced: () => githubLogin.identity?.scheduleMemberSync()
      })
      ?? await managementApi.manager(context, method, url, input)
      ?? await managementApi.task(context, method, url, input)
      ?? await managerApi(store, rules, user, method, url, input)
      ?? await rules.api(user, method, url, input)
      ?? await rsiConsoleApi(store, current, method, url, input)
      ?? await skillCandidateEvalsApi(store, current, method, url, input)
      ?? await skillPromotionApi(store, current, method, url, input)
      ?? await skillCandidatesApi(store, current, method, url, input)
      ?? await skillLibraryApi(store, current, method, url, input, { githubUrl: options.githubUrl })
      ?? await sshTargetsApi(store, user, method, url, input)
      ?? await projectSecretsApi(store, user, method, url, input, ()=>secretAccess.reconcile())
      ?? await knowledgeFilesApi(store, options.projects?.manager, user, method, url, input)
      ?? await reviewLearningsApi(store, current, method, url, input)
      ?? await projectTools.api(user, method, url, input)
      ?? await options.engine?.api(user, method, url, input)
      ?? await taskCommands.api(user, method, url, input)
      ?? await removal.api(user, method, url, input)
      ?? await installationApi(store, options.installations, user, method, url, input, githubIdentity ? {
        verifyInstallation: (_ref, installation) => githubIdentity.verifyInstallation(sessionToken(req), installation)
      } : undefined)
      ?? await options.projects?.api(user, method, url, input)
      ?? (options.integrations ? await integrationsApi(store, options.integrations, user, method, url, input) : undefined)
      ?? retiredApi(url)
      ?? await accountSwitchApi(store, user, method, url, input, switchRuntime)
      ?? await management(store, user, method, url, input)
      ?? await models(store, user, method, url, input)
      ?? await taskChecksApi(store, user, method, url, options.githubUrl)
      ?? (method === 'GET' ? await costsApi(store, user, url) ?? await queriesAsync(store, user, url) : undefined),
    context.principal_id, sessionHash);
    if (!result) return fail(404, 'not_found');
    // List visibility, board publication/configuration, account switching, skill library metadata and notes never change the desired state of a project computer.
    const consoleOnly = /^\/api\/installations\/[1-9]\d*(?:\/(?:restore|board))?$/.test(path) || /^\/api\/repositories\/[^/]+\/(?:account|board|overview|pr-metrics|required-checks|approval-policy|approval-tightening|merge-queue|review-pruning|rsi-console|ssh-targets|secrets|notes|knowledge-files|knowledge-directories|memory-consolidation|review-learnings|releases|skills|node|roles\/(?:resolve|probe-model))(?:\/.*)?$/.test(path);
    if (mutation && !consoleOnly && (path.startsWith('/api/repositories') || path.startsWith('/api/installations') || path === '/api/settings')) void options.projects?.reconcile().catch(() => {});
    const activatedRepo = method === 'POST' ? /^\/api\/installations\/([1-9]\d*)\/activate$/.exec(path)?.[1] : undefined;
    if (activatedRepo) githubLogin.identity?.scheduleRepositoryMemberSync(activatedRepo);
    if (method === 'POST' && path === '/api/onboarding/board-origin') await options.boards?.seed();
    respond(res, method === 'POST' ? 201 : 200, result);
  }));
  // The whole body must arrive within requestTimeout. A tunnel can bring it in slowly (about 115 KB/s was measured), so a
  // 5 MiB image upload needs far more than 30 s (#476). Headers stay short. webhook/main.mjs uses the same limits.
  server.requestTimeout = 120_000; server.headersTimeout = 10_000;
  server.on('upgrade', (req, socket, head) => {
    const boardOrigin = independentBoardOrigin(store);
    if (boardOrigin && hostMatchesOrigin(req.headers.host, boardOrigin)) {
      socket.destroy();
      return;
    }
    if (agentEventsBroker.handleUpgrade(req, socket, head)) return;
    if (!cluster.hub.handleUpgrade(req, socket, head)) socket.destroy();
  });
  let connectionTimer: ReturnType<typeof setInterval>;
  let unfollowConnections: (() => void) | undefined;
  let closing = false, channelsStarted = Promise.resolve();
  server.once('listening', () => {
    cluster.start();
    // Channel start-up recovery runs first; daily report plans then move to their chats' timers once (#1027), before the
    // scheduler runs; the report stays readable per project.
    channelsStarted = (async () => {
      await channels.start();
      if (closing) return;
      for (const row of await migrateDailyReports(schedules)) console.log(`[schedules] daily report plan ${row.schedule_id} (project ${row.project_id}): ${row.outcome}`
        + (row.channel_schedule_id ? ` to ${row.chat_type} timer ${row.channel_schedule_id}` : '') + (row.reason ? ` (${row.reason})` : ''));
      if (closing) return;
      for (const row of await migrateNotificationSubscriptions(schedules)) console.log(`[schedules] notification subscription ${row.subscription_id} (project ${row.project_id}): ${row.outcome}`
        + (row.chat_id ? ` to ${row.chat_type} chat ${row.chat_id}` : '') + (row.reason ? ` (${row.reason})` : ''));
    })().catch(error => console.error('[channels] start failed:', error));
    void assistants.warnIfRequired().catch(() => {});
    assistants.start();
    // Web console messages a safe shutdown kept (#1463) continue.
    void managementApi.agent.resumeWeb().catch(error => console.error('[management] resume failed:', error));
    if (options.schedules?.automatic !== false) void channelsStarted.then(() => { if (!closing) scheduler.start(); });
    if (options.consolidation?.automatic !== false) consolidation.start();
    if (options.webhooks?.automatic !== false) void webhooks.start().catch(error => console.error('[webhook-inbox] start failed:', error));
    if (options.personalDelegates?.automatic !== false) void personalDelegates.start().catch(error => console.error('[personal-delegates] start failed:', error));
    if (options.mergeQueue?.automatic !== false) platformMergeQueue.start();
    agentEventsBroker.start();
    if (options.agentEvents?.automatic !== false) agentEventsConsumer.start();
    if (options.channels?.longConnections !== false) {
      const reconcileConnections = () => { void channelConnections.reconcile().catch(error => console.error("[channels] connection reconcile failed:", error)); };
      reconcileConnections();
      unfollowConnections = onChannelSources(store, async () => { if (!closing) reconcileConnections(); });
      connectionTimer = setInterval(reconcileConnections, 5000); connectionTimer.unref();
    }
  });
  let drained:Promise<unknown>=Promise.resolve();
  server.once('close', () => {
    closing = true;
    clearInterval(connectionTimer);
    unfollowConnections?.();
    loginAttempts.clear();
    unbindStoreClusterHub(store, cluster.hub);
    channels.close();
    channelConnections.close();
    cliSubscriptions.close();
    githubLogin.identity?.close();
    drained = Promise.allSettled([cluster.close(), webhooks.close(), personalDelegates.close(), platformMergeQueue.close(), agentEventsConsumer.close(), agentEventsBroker.close('maintenance'), channelsStarted.then(() => channels.drain()),
      assistants.close(), projectTools.stop(), scheduler.close(), consolidation.stop(), managementApi.agent.close(), githubLogin.identity?.drain(), ...(ownedRuntimeHealth ? [runtimeHealth.stop()] : [])]);
  });
  const close=server.close.bind(server);
  // Close active cluster/agent WebSocket and SSE streams before net.Server.close(), because http.Server.closeAllConnections()
  // does not close upgraded sockets; and wait for every background consumer before invoking the caller's callback.
  server.close=((callback?: (error?:Error)=>void)=>{
    void cluster.hub.close();
    agentEventsBroker.closeAll('maintenance');
    return close(error=>{void drained.then(()=>callback?.(error));});
  }) as typeof server.close;
  return { server, sync, cluster, webhooks, personalDelegates, platformMergeQueue, agentEvents: { service: agentEventsService, consumer: agentEventsConsumer, broker: agentEventsBroker }, deliveryWeeklyReport };
}
