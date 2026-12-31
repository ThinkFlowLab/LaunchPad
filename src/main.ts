import { modelCatalog } from './models/catalog.js';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Store } from './storage/database.js';
import { Database, databaseConfigFromEnv } from './db/database.js';
import { loadMigrations, migrate, migrationsDir } from './db/migrate.js';
import { createControlPlane } from './server.js';
import { ManagerClient, ProjectService, startProjectRuntime } from './projects/service.js';
import { DEFAULT_PROJECT_TOOLS_ROOT, ProjectToolsService } from './projects/tools.js';
import { NotesReclaimer } from './projects/reclaim.js';
import { TaskEngine } from './agent/engine.js';
import { InstallationSync } from './installations/sync.js';
import { Onboarding } from './onboarding/service.js';
import { IntegrationChecker } from './projects/integrations.js';
import { GitCache } from './agent/git-cache.js';
import { PublicBoards } from './public-board/service.js';
import { closeBoardRedactionWorkers } from './public-board/redaction-worker.js';
import { closeActionScriptSandbox } from './events/action-script-sandbox.js';
import { closeEventFilterSandbox } from './events/sandbox.js';
import { resolveBoardCooldownMs, resolveBoardReconcileMs } from './public-board/state.js';
import { ReleaseService } from './releases/service.js';
import { ActionsFailures } from './actions/service.js';
import { ActionsScheduleGuard } from './actions/schedule-guard.js';
import { RuleSuggestionWorker } from './triggers/suggestions-worker.js';
import { PrMetricsBackfillWorker } from './pr-metrics/backfill.js';
import { ApprovalTighteningWorker } from './approval/tightening/worker.js';
import { runApprovalStickinessSweep } from './approval/gate/sweep.js';
import { ReviewPruningWorker } from './review/pruning/worker.js';
import { GitHubLogin } from './identity/github-login.js';
import { GitHubRefresh } from './identity/github-refresh.js';
import { deploymentBoardOrigin, deploymentOrigin, loginCallbackPath } from './onboarding/public-url.js';
import { StallMonitor } from './core/stalls.js';
import { DispatchBacklogMonitor } from './dispatch/backlog.js';
import { RuntimeHealthMonitor, runtimeHealthConfigFromEnv } from './core/runtime-health.js';
import { ResourceMetrics } from './core/resource-metrics.js';
import { slowStatements } from './storage/sql-telemetry.js';
import { WorkspaceCleanup } from './projects/workspace-cleanup.js';
import { StorageReport } from './app/storage.js';
import { resolveCiDeliveryRetentionFromEnv, RetentionCleanup } from './storage/retention.js';
import { resolveTrajectoryOrphanSweepMs } from './storage/trajectories.js';
import { recoverConversationPurges } from './management/purge.js';
import { sweepExpiredManagementResources } from './management/resources.js';
import { commandTimeoutLimit } from './agent/command.js';
import { AgentToolManager, AgentToolsAutoInstaller, DEFAULT_AGENT_TOOLS_ROOT } from './harness/agent-tools.js';
import { agentToolsRetainCount } from './app/agent-tools.js';
import { activeCliVersions } from './roles/role-run.js';
import { ensureServiceSkillScope, resolveSkillStoreRoot } from './roles/skill-store.js';
import { migrateLegacyProjectMemories } from './memory/migration.js';
import { DEFAULT_MODEL_GATEWAY_SOCKET, resolveControlPlaneModelGatewaySocket, startModelGatewayServer } from './harness/model-gateway.js';
import { antigravityAccess } from './subscriptions/gateway.js';
import { ClusterManager } from './cluster/index.js';
import { SyncTokenService } from './sync/index.js';
import { safeShutdown } from './maintenance/safe-shutdown.js';
import { WebhookRecovery, webhookRecoveryConfigFromEnv } from './app/webhook-recovery.js';
import { configureGithubPacing, DEFAULT_GITHUB_PACING } from './github/pacer.js';
import { configureReviewPacing, DEFAULT_REVIEW_PACING } from './review/pacing.js';
import { engineInstance } from './tasks/repo/claims.js';

process.umask(0o077);
commandTimeoutLimit();
const keyFile = process.env.BOT_MASTER_KEY_FILE;
if (!keyFile) throw new Error('BOT_MASTER_KEY_FILE is required');
const databasePath = process.env.BOT_DATABASE_PATH || '/data/control.sqlite';
// One origin for the console, login, App callbacks and webhooks; the wizard's verified address overrides it for URLs.
const publicOrigin = deploymentOrigin(process.env, message => console.warn(message));
// Optional dedicated public-board origin; must use a distinct hostname from publicOrigin for strict cross-origin isolation.
const publicBoardOrigin = deploymentBoardOrigin(process.env, publicOrigin);
// PostgreSQL first: its migrations run before anything reads it, under an advisory lock (src/db/migrate.ts).
const database = new Database(databaseConfigFromEnv('BOT'));
await migrate(database.pool, loadMigrations(migrationsDir('control')), line => console.log(line));
const store = await Store.open(databasePath, readFileSync(keyFile), { database });
// The owner lock protects all open trajectory files, including those from assistants and dispatch.
await engineInstance(store).start(database, () => {
  // Another process may already be recovering our work. Do not keep writing without the owner lock.
  console.error('[engine] PostgreSQL owner connection lost, stopping');
  process.exit(1);
});
// Safe shutdown (#1463): this process starts unpaused and reads pause requests from the deploy's CLI and the admin API.
await safeShutdown.attach(store);
const githubLogin = new GitHubLogin(store, {
  defaultOrigin: publicOrigin, apiUrl: process.env.BOT_GITHUB_API_URL,
  environment: () => process.env.BOT_GITHUB_OAUTH_CLIENT_ID ? {
    clientId: process.env.BOT_GITHUB_OAUTH_CLIENT_ID,
    clientSecret: readFileSync(process.env.BOT_GITHUB_OAUTH_CLIENT_SECRET_FILE || '', 'utf8').trim(),
    redirectUri: (publicOrigin || '') + loginCallbackPath, apiUrl: process.env.BOT_GITHUB_API_URL,
  } : undefined,
});
// Validate deployment defaults at startup; a saved wizard configuration takes precedence.
githubLogin.identity;
// Repository collaborator and installation owner caches (#1158): a full round on start and every eight hours as a fallback
// (#1411); webhooks, sign-ins and the installation syncs below refresh what changed in between.
const githubRefresh = new GitHubRefresh(store, () => githubLogin.identity, { apiUrl: process.env.BOT_GITHUB_API_URL }); githubRefresh.start();
const tokenFile = process.env.BOT_MANAGER_TOKEN_FILE;
if (!tokenFile) throw new Error('BOT_MANAGER_TOKEN_FILE is required');
const localManager=new ManagerClient(process.env.BOT_MANAGER_URL || 'http://manager:8793',readFileSync(tokenFile));
const syncTokens = new SyncTokenService(store);
const manager = new ClusterManager({ store, localManager, syncTokens, imageTag: process.env.BOT_IMAGE_TAG });
const projects = new ProjectService(store, manager);
// Repository mirrors live next to the database on the control plane's own volume.
const gitCache = new GitCache(process.env.BOT_GIT_CACHE_DIR || resolve(dirname(databasePath), 'git-cache'));
const engine=new TaskEngine(store,manager,process.env.BOT_GITHUB_API_URL,gitCache);
// A count read from the environment, or the default when unset; a value that is not a positive integer stops startup
// instead of turning into NaN, which would make a threshold that never fires (#771).
const count = (name: string, fallback: number, min = 1): number => {
  const raw = process.env[name]; if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) { console.error(`${name} must be an integer >= ${min}, got ${JSON.stringify(raw)}`); process.exit(1); }
  return value;
};
const patrolIntervalMs = (() => {
  const value = count('BOT_PR_PATROL_INTERVAL_MS', 6 * 60 * 60 * 1000, 0);
  if (value > 0 && value < 60_000) { console.error(`BOT_PR_PATROL_INTERVAL_MS must be 0 or >= 60000, got ${value}`); process.exit(1); }
  return value;
})();
const patrolCooldownMs = count('BOT_PR_PATROL_COOLDOWN_MS', 24 * 60 * 60 * 1000, 60_000);
// Platform-level GitHub API queueing & secondary rate-limit pacing (GitHub REST/GraphQL official secondary rate limits).
if (process.env.BOT_GITHUB_PACING_DISABLED !== '1' && process.env.BOT_GITHUB_PACING_DISABLED !== 'true') {
  configureGithubPacing({
    minWriteIntervalMs: count('BOT_GITHUB_WRITE_INTERVAL_MS', DEFAULT_GITHUB_PACING.minWriteIntervalMs, 0),
    maxWritesPerMinute: count('BOT_GITHUB_WRITES_PER_MINUTE', DEFAULT_GITHUB_PACING.maxWritesPerMinute, 0),
    maxWritesPerHour: count('BOT_GITHUB_WRITES_PER_HOUR', DEFAULT_GITHUB_PACING.maxWritesPerHour, 0),
    maxPointsPerMinute: count('BOT_GITHUB_POINTS_PER_MINUTE', DEFAULT_GITHUB_PACING.maxPointsPerMinute, 0),
    maxReadConcurrency: count('BOT_GITHUB_READ_CONCURRENCY', DEFAULT_GITHUB_PACING.maxReadConcurrency, 0),
    maxInlineWaitMs: count('BOT_GITHUB_PACER_MAX_WAIT_MS', DEFAULT_GITHUB_PACING.maxInlineWaitMs, 0),
    maxGlobalReadConcurrency: count('BOT_GITHUB_GLOBAL_READ_CONCURRENCY', DEFAULT_GITHUB_PACING.maxGlobalReadConcurrency ?? 0, 0),
    maxGlobalPointsPerMinute: count('BOT_GITHUB_GLOBAL_POINTS_PER_MINUTE', DEFAULT_GITHUB_PACING.maxGlobalPointsPerMinute ?? 0, 0),
  });
}
// Per-object review cadence & anti-loop guardrails (push debounce, post-review cooldown, hourly burst protection).
const reviewPushDebounceMs = count('BOT_REVIEW_PUSH_DEBOUNCE_MS', DEFAULT_REVIEW_PACING.pushDebounceMs, 0);
configureReviewPacing({
  pushDebounceMs: reviewPushDebounceMs,
  maxPushDebounceMs: count('BOT_REVIEW_PUSH_DEBOUNCE_MAX_MS', Math.max(reviewPushDebounceMs * 3, DEFAULT_REVIEW_PACING.maxPushDebounceMs), 0),
  reviewCooldownMs: count('BOT_REVIEW_COOLDOWN_MS', DEFAULT_REVIEW_PACING.reviewCooldownMs, 0),
  maxRoundsPerHour: count('BOT_REVIEW_MAX_ROUNDS_PER_HOUR', DEFAULT_REVIEW_PACING.maxRoundsPerHour, 0),
  burstCooldownMs: count('BOT_REVIEW_BURST_COOLDOWN_MS', DEFAULT_REVIEW_PACING.burstCooldownMs, 0),
});
const publicBoardCooldownMs = (() => {
  try { return resolveBoardCooldownMs(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); }
})();
const publicBoardReconcileMs = (() => {
  try { return resolveBoardReconcileMs(); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); }
})();
const trajectoryOrphanSweepMs = (() => {
  try { return resolveTrajectoryOrphanSweepMs(process.env); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); }
})();
// Tasks in 待处理 that nobody needs to act on any more leave it in small batches (#713).
engine.obsolete.start();
engine.botPrWake.start(60_000, { intervalMs: patrolIntervalMs, cooldownMs: patrolCooldownMs });
// Fail closed on saved project_environments before starting TaskEngine immediately, then reconcile in the background
// so slow pending operations never delay engine startup and manager_not_ready never clears the startup gate.
await startProjectRuntime(projects, engine, undefined, { background: true });
let reconcileSkips = 0;
const timer = setInterval(() => {
  // Steady deployments reconcile every 15 s instead of 5 s; transitions, failures and API mutations keep 5 s / immediate passes.
  if (projects.isSteady() && ++reconcileSkips < 3) return;
  reconcileSkips = 0;
  void projects.reconcile().catch(error => console.error('[projects] reconciliation failed:', error));
}, 5000);
// A deletion that could not delete its notes volume is retried with backoff; what stays behind fails `/readyz` (#771).
const reclaimer = new NotesReclaimer(store, projects, {
  maxAttempts: count('BOT_NOTES_RECLAIM_ATTEMPTS', 6),
  baseDelayMs: count('BOT_NOTES_RECLAIM_DELAY_MS', 60_000),
});
const reclaimTimer = setInterval(() => void reclaimer.sweep().catch(error => console.error('[reclaim] sweep failed:', error)), 5 * 60_000);
void reclaimer.sweep().catch(error => console.error('[reclaim] first sweep failed:', error));
// A conversation purge whose files could not be removed when it ran is retried here, not only at the next start (#56).
// Console uploads that were never sent leave their row and their sealed file behind after a day: swept at the start and
// on the same five-minute pass (#56). Only counts are logged; a file it could not remove is counted, never raised.
const runResourceSweep = (label: string) => {
  if (store.isClosed) return;
  void sweepExpiredManagementResources(store).then(result => {
    if (result.count || result.failed) console.log(`[management-resources] ${label}: removed=${result.count} failed=${result.failed}`);
  }).catch(error => console.error(`[management-resources] ${label} failed:`, error));
};
runResourceSweep('first sweep');
const conversationPurgeTimer = setInterval(() => {
  if (store.isClosed) return;
  void recoverConversationPurges(store).catch(error => console.error('[management] conversation purge recovery failed:', error));
  runResourceSweep('sweep');
}, 5 * 60_000);
conversationPurgeTimer.unref?.();
// Finished tasks' workspaces leave the project computers: first five minutes after start, then every hour.
const workspaces = new WorkspaceCleanup(store, manager, { skip: id => projects.isRemoving(id) }); workspaces.start();
// Installed repositories are listed on start and every ten minutes; webhook events update them in between.
const installations = new InstallationSync(store, process.env.BOT_GITHUB_API_URL || undefined);
// After each sync only installations whose member cache needs it are refreshed: an unchanged sync sends no member request.
installations.onSynced = () => { void githubRefresh.runChanged().catch(error => console.error('[github-refresh] post-sync failed:', error)); };
installations.start();
const onboarding = new Onboarding(store, { tunnelFile: process.env.BOT_TUNNEL_TOKEN_FILE, tunnelMetrics: process.env.BOT_TUNNEL_METRICS_URL, githubUrl: process.env.BOT_GITHUB_API_URL });
const syncInstallations = () => void installations.syncAll().catch(error => console.error('[installations] sync failed:', error));
setTimeout(syncInstallations, 5000).unref();
const syncTimer = setInterval(syncInstallations, 10 * 60_000);
const boards = new PublicBoards(store, resolve(dirname(databasePath), 'public-boards'), process.env.BOT_GITHUB_API_URL, undefined, {
  cooldownMs: publicBoardCooldownMs,
  reconcileMs: publicBoardReconcileMs,
  manager,
  gitCache,
}); void boards.start();
engine.boards = boards;
const integrations = new IntegrationChecker(store, process.env.BOT_GITHUB_API_URL || undefined);
const releases = new ReleaseService(store, process.env.BOT_GITHUB_API_URL); releases.start();
const actionsFailures = new ActionsFailures(store, process.env.BOT_GITHUB_API_URL); actionsFailures.start();
const actionsScheduleGuard = new ActionsScheduleGuard(store, { apiUrl: process.env.BOT_GITHUB_API_URL, gitCache }); actionsScheduleGuard.start();
const prMetricsBackfill = new PrMetricsBackfillWorker(store, { apiUrl: process.env.BOT_GITHUB_API_URL }); await prMetricsBackfill.start();
const approvalTightening = new ApprovalTighteningWorker(store); approvalTightening.start();
const reviewPruning = new ReviewPruningWorker(store); reviewPruning.start();
const ruleSuggestions = new RuleSuggestionWorker(store); ruleSuggestions.start();
// Logs a blocked event loop with the requests in flight, and slow requests (see core/stalls.ts).
const stalls = new StallMonitor(); stalls.start();
// Cleanup by days (#671): daily, from ten minutes after the start.
// Entries whose file is gone are swept asynchronously in small batches, so a cleanup interrupted between its rows and
// its files cannot leave a row the reader reports as a truncated file (#787) without blocking startup or the event loop.
// Default cadence is 60 minutes (configurable via BOT_TRAJECTORY_ORPHAN_SWEEP_MS; 0 disables) to avoid frequent full
// scans of large trajectory_files tables.
const runTrajectorySweep = (label: string) => {
  void store.trajectories.sweepOrphans().catch(error => console.error(`[trajectories] ${label} failed:`, error));
};
const trajectorySweep = trajectoryOrphanSweepMs > 0
  ? setInterval(() => runTrajectorySweep('orphan sweep'), trajectoryOrphanSweepMs)
  : undefined;
trajectorySweep?.unref?.();
// Validate CI delivery tiered retention environment overrides on startup before scheduling daily sweeps.
try { resolveCiDeliveryRetentionFromEnv(process.env); }
catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); }
const webhookRecoveryConfig = (() => {
  try { return webhookRecoveryConfigFromEnv(process.env); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); }
})();
const webhookRecovery = new WebhookRecovery(store, {
  apiUrl: process.env.BOT_GITHUB_API_URL,
  publicOrigin,
  ...webhookRecoveryConfig,
});
// The approval gate's sweep is the retention cleanup's second daily task; the two never affect each other.
const retention = new RetentionCleanup(store, manager, { daily: () => runApprovalStickinessSweep({ store }) });
const projectToolsRoot = process.env.BOT_PROJECT_TOOLS_DIR || DEFAULT_PROJECT_TOOLS_ROOT;
const projectTools = new ProjectToolsService(store, {
  root: existsSync(projectToolsRoot) ? projectToolsRoot : undefined,
  manager,
  reconcile: () => { void projects.reconcile().catch(() => {}); },
});
const skillStoreRoot = resolveSkillStoreRoot(store);
if (skillStoreRoot) {
  try { ensureServiceSkillScope(skillStoreRoot); }
  catch (error) { console.error('[skill-store] initializing service scope failed:', error); }
}
const dispatchBacklog = new DispatchBacklogMonitor(store);
const runtimeHealthConfig = (() => {
  try { return runtimeHealthConfigFromEnv(process.env); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exit(1); }
})();
const runtimeHealth = new RuntimeHealthMonitor({
  store,
  stalls,
  slowStatements,
  dispatchBacklog,
  config: runtimeHealthConfig,
});
const resourceMetrics = new ResourceMetrics({ store, manager, runtimeHealth, dispatchBacklog, intervalMs: runtimeHealthConfig.intervalMs });
const storage = new StorageReport(store, manager, { git_cache: gitCache.root, public_boards: resolve(dirname(databasePath), 'public-boards'),
  homes: process.env.BOT_ASSISTANT_HOMES || '/assistant-homes', tools: '/opt/agent-tools', project_tools: projectToolsRoot, ...(skillStoreRoot ? { skill_store: skillStoreRoot } : {}), machine: process.env.BOT_HOST_STORAGE_DIR }, retention, workspaces, stalls, dispatchBacklog, runtimeHealth, resourceMetrics);
const agentTools = new AgentToolManager({
  volumeRoot: process.env.BOT_AGENT_TOOLS_DIR || DEFAULT_AGENT_TOOLS_ROOT,
  protectedVersions: cli => activeCliVersions(store, cli),
  acpBuilder: async req => {
    await manager.call('POST', '/v1/agent-tools/install-acp', {
      product: req.product,
      version: req.version,
      source_dir: req.containerSourceDir,
      uv_bin: req.containerUvBin,
      offline: Boolean(req.offline),
    }, 20 * 60_000);
  },
});
const agentToolsAuto = new AgentToolsAutoInstaller(agentTools, {
  retainCount: () => agentToolsRetainCount(store),
  protectedVersions: cli => activeCliVersions(store, cli),
  onInstalled: (product, version) => {
    store.audit('system', 'agent_tools.auto_installed', `${product}@${version}`);
    console.log(`[agent-tools] auto-installed ${product}@${version}`);
  },
  onFailed: (product, version, error) => {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`[agent-tools] auto-install failed for ${product}@${version}: ${reason}`);
  },
});
const { server, deliveryWeeklyReport } = createControlPlane({ store, staticDirectory: resolve(import.meta.dirname, '../static'),
  secureCookies: process.env.BOT_COOKIE_SECURE === 'true', publicOrigin, publicBoardOrigin, projects, engine, installations, onboarding, integrations, releases, boards, actionsScheduleGuard, prMetricsBackfill,
  imageTag: process.env.BOT_IMAGE_TAG, githubUrl: process.env.BOT_GITHUB_API_URL, githubLogin, stalls, storage, dispatchBacklog, runtimeHealth, agentTools, projectTools,
  cluster: manager, syncOptions: { tokens: syncTokens },
  // The thresholds are configuration, not magic numbers: who operates the deployment sets what it tolerates (#771).
  notesReclaimer: reclaimer,
  notesOrphanThreshold: count('BOT_NOTES_ORPHAN_THRESHOLD', 10),
  notesOrphanMaxAgeMs: count('BOT_NOTES_ORPHAN_MAX_AGE_MS', 7 * 24 * 3600_000, 1000),
  notesOrphanWarnAgeMs: count('BOT_NOTES_ORPHAN_WARN_AGE_MS', 24 * 3600_000, 1000),
  // The assistant computers' HOME volume (compose.yaml); a control plane without it offers no assistant computer.
  assistantHomes: existsSync(process.env.BOT_ASSISTANT_HOMES || '/assistant-homes') ? process.env.BOT_ASSISTANT_HOMES || '/assistant-homes' : undefined },
  // BOT_TRUSTED_PROXIES: comma-separated proxy addresses/CIDRs allowed to name the password-login client.
  { trustedProxies: (process.env.BOT_TRUSTED_PROXIES || '').split(',').map(value => value.trim()).filter(Boolean) });
// Dedicated UDS passthrough model gateway for project and assistant computers (mounted read-only at /run/model-gateway).
const modelGatewaySocket = resolveControlPlaneModelGatewaySocket();
const modelGatewayServer = modelGatewaySocket ? await startModelGatewayServer(modelGatewaySocket) : null;
if (modelGatewayServer) {
  console.log(`model gateway listening on ${modelGatewayServer.socketPath}`);
} else {
  const reason = process.env.BOT_MODEL_GATEWAY_SOCKET === undefined
    ? `${dirname(DEFAULT_MODEL_GATEWAY_SOCKET)} is not mounted and BOT_MODEL_GATEWAY_SOCKET is unset`
    : 'BOT_MODEL_GATEWAY_SOCKET is empty';
  console.warn(`[model-gateway] UDS listener disabled (${reason}); container model requests require the UDS gateway`);
}
// The only business listener: console, API, OAuth, App callbacks, webhooks and public boards.
server.on('error', () => { console.error('listener failed'); process.exit(1); });
server.listen(8791, '0.0.0.0', () => {
  console.log('listening on 8791');
  // Background work that never delays readiness: close the trajectory files a stopped process left open.
  const seal = () => store.trajectories.seal().catch(error => console.error('[trajectories] sealing failed:', error));
  void seal(); setInterval(seal, 10 * 60_000).unref();
  store.trajectories.sweepResults();
  if (trajectoryOrphanSweepMs > 0) runTrajectorySweep('first orphan sweep');
  let migrationAttempts = 0;
  const runLegacyMemoryMigration = () => migrateLegacyProjectMemories(store, manager).then(res => {
    if (res.migrated || res.failed) console.log(`[memory] legacy migration: migrated=${res.migrated} skipped=${res.skipped} failed=${res.failed}`);
    if (res.failed && !stopping && ++migrationAttempts < 10) setTimeout(() => { if (!stopping) void runLegacyMemoryMigration(); }, 30_000).unref();
  }).catch(error => console.error('[memory] legacy migration failed:', error));
  void runLegacyMemoryMigration();
  storage.start();modelCatalog(store).start();retention.start();dispatchBacklog.start();runtimeHealth.start();if (runtimeHealthConfig.enabled) resourceMetrics.start();agentToolsAuto.start();projectTools.start();deliveryWeeklyReport.start();webhookRecovery.start();
});
// Bound HTTP draining and shutdown below compose.yaml stop_grace_period (100s) so deployments never hit Docker SIGKILL.
// A plain stop first pauses running work at its safe points (#1463) for at most stopPauseMs, then shuts down as before;
// a pause the deploy already ran is not repeated.
const shutdownDrainMs = 5_000, shutdownLimitMs = 80_000, stopPauseMs = 40_000;
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
  if (stopping) return; stopping = true;
  const forceExit = setTimeout(() => { console.error('[bot] shutdown timed out before stop_grace_period, exiting'); process.exit(1); }, shutdownLimitMs);
  forceExit.unref?.();
  if (!safeShutdown.pausing) safeShutdown.begin({ waitMs: stopPauseMs, by: signal });
  const paused = new Promise<void>(resolve => { const limit = setTimeout(resolve, stopPauseMs + 15_000); limit.unref?.(); void safeShutdown.settled().then(() => { clearTimeout(limit); resolve(); }); });
  void paused.then(() => shutdown(forceExit));
});
function shutdown(forceExit: ReturnType<typeof setTimeout>) {
  // The last pause status still being written finishes before the database closes.
  const pauseSaved = safeShutdown.close();
  const recoveryClosed = webhookRecovery.close();
  clearInterval(timer); clearInterval(syncTimer); if (trajectorySweep) clearInterval(trajectorySweep); void store.trajectories.stopSweep(); clearInterval(reclaimTimer); stalls.stop(); workspaces.close(); engine.obsolete.close();
  const forceConnections = setTimeout(() => server.closeAllConnections?.(), shutdownDrainMs);
  forceConnections.unref?.();
  server.close(async () => {
    clearTimeout(forceConnections);
    const settled = await Promise.allSettled([antigravityAccess.closeAll(), modelGatewayServer?.close(), closeEventFilterSandbox(), closeActionScriptSandbox(), closeBoardRedactionWorkers(), projectTools.stop(), agentToolsAuto.stop(), storage.stop(), githubRefresh.close(), modelCatalog(store).close(), installations.close(), recoveryClosed, engine.close(), releases.close(), boards.close(), actionsFailures.close(), actionsScheduleGuard.close(), deliveryWeeklyReport.close(), prMetricsBackfill.close(), approvalTightening.stop(), reviewPruning.stop(), ruleSuggestions.stop(), pauseSaved, retention.stop(), dispatchBacklog.stop(), runtimeHealth.stop(), resourceMetrics.stop(), store.trajectories.stopSweep()]);
    for (const entry of settled) if (entry.status === 'rejected') console.error('[bot] shutdown step failed:', entry.reason);
    try { await store.closeAsync(); } catch (error) { console.error('[bot] store close failed:', error); }
    try { await database.close(); } catch (error) { console.error("[bot] database close failed:", error); }
    clearTimeout(forceExit);
    process.exit(0);
  });
  server.closeIdleConnections?.();
}
