import { storageFootprint, managerLocations } from './storage-footprint.mjs';
import {
  DEFAULT_STORAGE_SCAN_WINDOW_MS,
  defaultStorageScanSchedule,
  isDailyScanDue,
  latestScheduledSlotMs,
  normalizeStorageScanSchedule,
  parseStorageScanScheduleInput,
} from './storage-schedule.mjs';
import { computerResultOwner } from '../runner/result-owner.mjs';
import { chmod, lstat, mkdir, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { lstatSync, mkdirSync, statSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ManagerError } from './docker.mjs';
import { CONSERVATIVE_FALLBACK_CPUS, CONSERVATIVE_FALLBACK_MEMORY_MB, clampMemoryToHost, hostMemoryCap, resourceBounds, validResource } from './computer-resources.mjs';
import { collectDockerUsage, readDockerContainers, readDockerVolumes } from './docker-usage.mjs';
import { collectResourceUsage } from './resource-usage.mjs';
import { Notes, noteName } from '../runner/notes.mjs';
import { FileTree } from './file-tree.mjs';
import { validNoteId } from '../runner/note-catalog.mjs';
import { Trajectories, TrajectoryExpiry, inputHeader } from './trajectories.mjs';
import { DiskGuard } from './disk.mjs';
import { readSetting, readSettings, updateSetting, writeSetting } from './settings.mjs';
import { isCleanupCall, validateCall } from './project-runner-calls.mjs';
import { sanitizeTrajectoryInput, sanitizeTrajectoryResult } from './trajectory-redaction.mjs';
import { MAX_CLI_CONFIG_BYTES } from '../runner/cli-config.mjs';
import { SSH_AGENT_TYPES, SSH_COMMAND_TYPES, SSH_CONFIG_NAME, SSH_KEYS_NAME, publicKeyLine, renderSshConfig, validSshGrant } from '../runner/ssh-config.mjs';
import { SECRET_AGENT_TYPES, SECRET_COMMAND_TYPES, validSecretGrant } from '../runner/secret-config.mjs';
import { PrecompiledImageBuilder, reservedEnv, normalizePackages, normalizeScript, computeImageKey } from './precompiled-images.mjs';

export { validateCall };
export { sanitizeTrajectoryInput, sanitizeTrajectoryResult };
export { CONSERVATIVE_FALLBACK_CPUS, CONSERVATIVE_FALLBACK_MEMORY_MB, clampMemoryToHost, hostMemoryCap, resourceBounds, validResource };

const randomId = () => randomBytes(24).toString('hex');
// One line on stderr per failure that changes a computer's state, so `docker compose logs manager` says why it happened.
export function logFailure(what, error) {
  const reason = error instanceof ManagerError ? error.message + (error.detail ? ` (${error.detail})` : '') : error?.stack || String(error);
  console.error(`[manager] ${what}: ${reason}`);
}
// Default project computer spec.
// The resource values are the built-in defaults: a super administrator replaces them in the global settings, and every
// resource a project does not set itself follows the current default.
const builtin = { cpus: 2, memory_mb: 16384, pids: 1024, tmp_mb: 4096 };
const legacyBuiltin = { cpus: 2, memory_mb: 4096, pids: 1024, tmp_mb: 1024 };
const defaults = { ...builtin, packages: [], env: {}, setup_script: '' };
const bounds = resourceBounds;
const resourceKeys = Object.keys(bounds), resources = spec => Object.fromEntries(resourceKeys.map(key => [key, spec[key]]));
// jsonb parameters travel as text and are cast in the statement (`${json(value)}::text::jsonb`).
const json = value => value === null || value === undefined ? null : JSON.stringify(value);
// The values a project set itself; a max_command_minutes saved by an earlier version is dropped (commands have no limit).
const ownOf = project => { const { max_command_minutes: _removed, ...spec } = project?.spec ?? {}; return spec; };
// Effective project computer spec: the project's own values stacked on the unified global defaults.
function specOf(own, resourceDefaults, environment) {
  return {
    ...defaults,
    ...resourceDefaults,
    egress: own.egress ?? environment.egress,
    ...own,
    packages: normalizePackages([...environment.packages, ...(own.packages || [])]),
    env: { ...environment.env, ...(own.env || {}) },
    setup_script: own.setup_script || '',
  };
}
const mib = 1024 * 1024;
// Debian package names only (no options, files or URLs); environment names that the computer or runner own (or that can
// dynamically inject code into the runner) are refused.
export const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]{1,99}(?::[a-z0-9-]{1,20})?$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export { reservedEnv };
function validateSoftwareFields(input) {
  if (input.packages !== undefined && (!Array.isArray(input.packages) || input.packages.length > 100 || new Set(input.packages).size !== input.packages.length
    || input.packages.some(name => typeof name !== 'string' || !PACKAGE_NAME.test(name)))) throw new ManagerError('invalid_packages', 400);
  if (input.env !== undefined && (!input.env || typeof input.env !== 'object' || Array.isArray(input.env) || Object.keys(input.env).length > 64
    || Object.entries(input.env).some(([name, value]) => !ENV_NAME.test(name) || reservedEnv.has(name) || /^(BOT_|GIT_)/.test(name)
      || typeof value !== 'string' || value.length > 4096 || value.includes('\0')))) throw new ManagerError('invalid_env', 400);
  if (input.setup_script !== undefined && (typeof input.setup_script !== 'string' || input.setup_script.length > 16384 || input.setup_script.includes('\0'))) throw new ManagerError('invalid_setup_script', 400);
}
export function validateSpec(input) {
  const keys = ['egress', 'packages', 'env', 'setup_script', 'rerun_setup', 'rebuild', ...Object.keys(bounds)];
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !keys.includes(k))) throw new ManagerError('invalid_spec', 400);
  // null clears the project's own value, so the resource follows the default again.
  for (const key of resourceKeys) if (input[key] != null && !validResource(key, input[key])) throw new ManagerError('invalid_spec', 400);
  for (const key of ['egress', 'rerun_setup', 'rebuild']) if (input[key] !== undefined && typeof input[key] !== 'boolean') throw new ManagerError('invalid_spec', 400);
  validateSoftwareFields(input);
  return input;
}
const digest = value => createHash('sha256').update(value).digest('hex');
const commandTypes = ['command', 'workspace_command'];
export const parallelBounds = [1, 32];

export class Projects {
  /**
   * db: the manager's Database (manager/database.mjs), which its creator closes after shutdown(); data: the data
   * directory with the trajectory files and the project notes.
   */
  constructor({ db, data, docker, deployment, image, egress = true, tools = '/opt/agent-tools', projectTools = null, skillStore = null, modelGateway = null, runnerSockets = null, results = null }) {
    // background: repository -> task workspaces whose kept processes may outlive a command.
    // gates: repository -> runner calls running now, whether a lifecycle action holds the computer, and who waits.
    // restarting: computers with a restart queued under the exclusive lock (restartAlone).
    this.resultsMount = results; this.egress = egress; this.toolsMount = tools; this.projectToolsMount = projectTools; this.skillStoreMount = skillStore; this.modelGatewayMount = modelGateway; this.runnerSocketsMount = runnerSockets; this.background = new Map(); this.usage = new Map(); this.gates = new Map(); this.pending = new Set(); this.restarting = new Set();
    // pruned: when each computer's journal was last pruned; pruning: computers with a prune running now.
    this.pruned = new Map(); this.pruning = new Set();
    // scanning: the work volume scan running now (one computer at a time); dockerUsageAt: when Docker's usage was read.
    this.scanning = null; this.dockerUsageAt = 0; this.footprint = null; this.lastPruneAt = 0; this.approvedImageId = null;
    this.reconcilingGlobal = null;
    this.globalReconcileState = { key: null, attempts: 0, nextRetryAt: 0 };
    this.globalBuildJob = null; this.projectBuildJobs = new Map();
    this.lastHost = null; this.lastFallback = null;
    // chains: writes that must land in the order they were asked for, one chain per key (serial()).
    this.chains = new Map();
    // Monotonic counter bumped on local project state/generation mutations so idle check() passes avoid per-project re-reads.
    this.projectStateVersion = 0;
    mkdirSync(data, { recursive: true, mode: 0o700 });
    this.db = db; this.data = data; this.docker = docker; this.deployment = deployment; this.image = image;
    this.images = new PrecompiledImageBuilder({ docker, db, deployment, logFailure });
    this.notesRoot = data + '/project-notes';
    // The bodies of runner calls are appended to per-project trajectory files in the data directory (#436); a ledger row
    // keeps the call's state, a small header, the hash of its input and refs to its input and result.
    this.trajectories = new Trajectories(db, data + '/trajectories');
    // The data disk's free space (#671).
    this.disk = new DiskGuard(data);
    // Removes the files no call replays any more (#671); started by main.mjs once the manager is ready.
    this.expiry = new TrajectoryExpiry(db, this.trajectories);
    // The daily disk-scan schedule (manager/storage-schedule.mjs), and when Docker's usage and the footprint were last
    // read: loaded from the settings once (loadScanState), so a restart during the day never starts the scans again.
    this._scanSchedule = defaultStorageScanSchedule(); this.scanState = null;
  }
  async get(repo) { return (await this.db.sql`SELECT * FROM projects WHERE repository_id = ${repo}`)[0]; }
  async list() { return [...await this.db.sql`SELECT * FROM projects ORDER BY repository_id`]; }
  /**
   * Runs `write` after the writes queued under the same key, so they land in the order they were asked for (a build's
   * progress callbacks are synchronous; a later state must never be overtaken by an earlier one). The returned promise
   * fails with the write; the chain logs the failure and goes on, so a caller that does not wait loses nothing else.
   */
  serial(key, write) {
    const run = (this.chains.get(key) ?? Promise.resolve()).then(write);
    const done = run.then(() => {}, error => logFailure(`saving ${key} failed`, error));
    this.chains.set(key, done);
    void done.then(() => { if (this.chains.get(key) === done) this.chains.delete(key); });
    return run;
  }
  /** Resolves once the writes queued under `key` so far have landed. */
  written(key) { return this.chains.get(key) ?? Promise.resolve(); }
  /** Saves a project's precompiled image build after the build states saved before it. */
  recordBuild(repo, value) { return this.serial('build:' + repo, () => this.db.sql`UPDATE projects SET build = ${json(value)}::text::jsonb WHERE repository_id = ${repo}`); }
  /** The values a project set itself; it survives restarts and resets. */
  async own(repo) { return ownOf(await this.get(repo)); }
  // The resource defaults now in force: the built-in values with the ones saved in the global settings.
  async resourceDefaults() { return { ...builtin, ...(await readSetting(this.db, 'resource_defaults') ?? {}) }; }
  privateGlobalEnv(parsed) {
    const raw = parsed && typeof parsed === 'object' ? parsed : {};
    return {
      egress: typeof raw.egress === 'boolean' ? raw.egress : this.egress,
      packages: normalizePackages(raw.packages || []),
      setup_script: typeof raw.setup_script === 'string' ? raw.setup_script : '',
      env: raw.env && typeof raw.env === 'object' ? raw.env : {},
    };
  }
  // The unified global environment defaults shared by project computers and assistant computers.
  async globalEnvironmentDefaults() {
    return this.privateGlobalEnv(await readSetting(this.db, 'computer_defaults_env'));
  }
  async readDefaultsPair() {
    const map = await readSettings(this.db, ['resource_defaults', 'computer_defaults_env']);
    return [
      { ...builtin, ...(map.resource_defaults ?? {}) },
      this.privateGlobalEnv(map.computer_defaults_env),
    ];
  }
  async globalDefaults() { const [res, environment] = await this.readDefaultsPair(); return { ...res, ...environment }; }
  /** The effective spec of a project, read now. */
  async spec(repo) {
    const [project, [res, environment]] = await Promise.all([this.get(repo), this.readDefaultsPair()]);
    return specOf(ownOf(project), res, environment);
  }
  async currentGlobalImage() { await this.written('global_precompiled_image'); return readSetting(this.db, 'global_precompiled_image'); }
  setCurrentGlobalImage(value) { return this.serial('global_precompiled_image', () => writeSetting(this.db, 'global_precompiled_image', value || null)); }
  async globalBuildView() {
    if (this.globalBuildJob?.state) return { ...this.globalBuildJob.state };
    await this.written('global_build');
    return readSetting(this.db, 'global_build');
  }
  saveGlobalBuild(value) { return this.serial('global_build', () => writeSetting(this.db, 'global_build', value || null)); }
  // Effective global environment for assistant computers: shares global CPU/memory/PIDs/egress, precompiled image and env.
  // Assistant computers keep their own disk-backed /workspace and /tmp soft limits (default 20 GiB), distinct from
  // project computers' RAM-backed /tmp tmpfs default.
  async assistantGlobalEnvironment() {
    const [res, envDefaults, globalImg] = await Promise.all([this.resourceDefaults(), this.globalEnvironmentDefaults(), this.currentGlobalImage()]);
    const validBase = !this.approvedImageId || (globalImg?.base_image_id && globalImg.base_image_id === this.approvedImageId);
    return {
      image: validBase && globalImg?.id ? globalImg.id : this.image,
      tag: validBase ? (globalImg?.tag || null) : null,
      base_image_id: this.approvedImageId || globalImg?.base_image_id || null,
      env: envDefaults.env,
      packages_count: envDefaults.packages.length,
      has_setup_script: !!normalizeScript(envDefaults.setup_script),
      defaults: { cpus: res.cpus, memory_mb: res.memory_mb, pids: res.pids, egress: envDefaults.egress },
      onStaleImage: () => { void this.reconcileGlobalImage().catch(error => logFailure('reconciling stale global image failed', error)); },
    };
  }
  // Validates the persisted global precompiled image against the current approved base image and local Docker store
  // (checking stored image ID, not just tag). Serializes concurrent calls and applies backoff + attempt cap on failure
  // so broken global configurations never loop on the 5-second health check timer.
  reconcileGlobalImage() {
    if (this.reconcilingGlobal) return this.reconcilingGlobal;
    this.reconcilingGlobal = this._reconcileGlobalImage().finally(() => { this.reconcilingGlobal = null; });
    return this.reconcilingGlobal;
  }
  async _reconcileGlobalImage() {
    const approved = await this.docker.request('GET', `/images/${encodeURIComponent(this.image)}/json`).catch(() => null);
    if (!approved?.Id) return;
    this.approvedImageId = approved.Id;
    await this.written('global_precompiled_image');
    const savedSettings = await readSettings(this.db, ['global_precompiled_image', 'computer_defaults_env']);
    const stored = savedSettings.global_precompiled_image ?? null;
    const envDefaults = this.privateGlobalEnv(savedSettings.computer_defaults_env);
    const wantsGlobal = envDefaults.packages.length > 0 || !!normalizeScript(envDefaults.setup_script);
    const targetKey = wantsGlobal
      ? computeImageKey({
        baseImageId: approved.Id,
        packages: envDefaults.packages,
        setupScript: envDefaults.setup_script,
        env: normalizeScript(envDefaults.setup_script) ? envDefaults.env : {},
        egress: envDefaults.egress,
      })
      : null;

    if (stored) {
      const baseMatches = !!stored.base_image_id && stored.base_image_id === approved.Id;
      const keyMatches = !targetKey || !stored.image_key || stored.image_key === targetKey;
      if (baseMatches && keyMatches && stored.id) {
        const presentById = await this.docker.request('GET', `/images/${encodeURIComponent(stored.id)}/json`).catch(() => null);
        if (presentById?.Id) {
          this.globalReconcileState = { key: null, attempts: 0, nextRetryAt: 0 };
          return;
        }
        // Stored ID was pruned; only adopt the tag if it exists and was built on the same approved base image.
        if (stored.tag) {
          const presentByTag = await this.docker.request('GET', `/images/${encodeURIComponent(stored.tag)}/json`).catch(() => null);
          const tagBase = presentByTag?.Config?.Labels?.['department.bot.base_image_id'];
          if (presentByTag?.Id && (!tagBase || tagBase === approved.Id)) {
            await this.setCurrentGlobalImage({ ...stored, id: presentByTag.Id, base_image_id: approved.Id });
            this.globalReconcileState = { key: null, attempts: 0, nextRetryAt: 0 };
            return;
          }
        }
      }
      await this.setCurrentGlobalImage(null);
    }

    if (!wantsGlobal || this.globalBuildJob) return;
    const cached = await this.images.checkLayeredCache({ approvedImage: approved, globalSpec: envDefaults, egress: envDefaults.egress });
    if (cached.cached && cached.image) {
      const finished_at = new Date().toISOString();
      await this.setCurrentGlobalImage({ id: cached.image.Id, tag: cached.tag, image_key: cached.image_key, base_image_id: approved.Id, finished_at });
      this.globalReconcileState = { key: null, attempts: 0, nextRetryAt: 0 };
      return;
    }

    // Backoff & attempt limit keyed by (approved base image + global spec + egress): never loop every 5s on failure/cancel.
    if (this.globalReconcileState.key !== targetKey) {
      const persisted = await this.globalBuildView();
      if (persisted?.target_key === targetKey && (persisted.state === 'cancelled' || (persisted.state === 'failed' && persisted.error !== 'build_interrupted'))) {
        this.globalReconcileState = { key: targetKey, attempts: 3, nextRetryAt: Infinity };
        return;
      }
      this.globalReconcileState = { key: targetKey, attempts: 0, nextRetryAt: 0 };
    }
    if (this.globalReconcileState.attempts >= 3 || Date.now() < this.globalReconcileState.nextRetryAt) return;
    await this.triggerGlobalBuild({ forceRebuild: false });
  }
  // Reconciles builds that were queued or running before a manager restart so UI never stays stuck and cancel is never a no-op.
  async reconcileInterruptedBuilds() {
    const now = new Date().toISOString();
    const interrupted = new Map();
    await this.images.reconcileInterrupted();
    const gb = await this.globalBuildView();
    if (!this.globalBuildJob && gb && ['queued', 'building', 'cancelling'].includes(gb.state)) {
      await this.saveGlobalBuild({
        ...gb,
        state: 'failed',
        error: 'build_interrupted',
        queue_position: null,
        can_cancel: false,
        output: `${gb.output ? gb.output + '\n' : ''}[interrupted by manager restart]`.slice(-16000),
        updated_at: now,
        finished_at: now,
      });
    }
    for (const row of await this.list()) {
      if (this.projectBuildJobs.has(row.repository_id) || !row.build) continue;
      const parsed = row.build;
      if (['queued', 'building', 'cancelling'].includes(parsed.state)) {
        const nextBuild = {
          ...parsed,
          state: 'failed',
          error: 'build_interrupted',
          queue_position: null,
          can_cancel: false,
          output: `${parsed.output ? parsed.output + '\n' : ''}[interrupted by manager restart]`.slice(-16000),
          updated_at: now,
          finished_at: now,
        };
        await this.recordBuild(row.repository_id, nextBuild);
        interrupted.set(row.repository_id, nextBuild);
      }
    }
    return interrupted;
  }
  effectiveHost() {
    return this.lastHost ?? this.lastFallback ?? null;
  }
  effectiveSpec(spec, host = this.effectiveHost()) {
    const effectiveMemoryMb = clampMemoryToHost(spec.memory_mb, host);
    const effectiveTmpMb = Math.min(spec.tmp_mb, effectiveMemoryMb);
    return { ...spec, memory_mb: effectiveMemoryMb, tmp_mb: effectiveTmpMb };
  }
  // Active working memory of projects currently executing tasks/commands (state === 'busy').
  // Idle ('ready') project containers only run node /opt/runner/daemon.mjs (~15 MiB RSS) and Docker --memory is a
  // per-container cgroup ceiling, not pre-allocated RAM, so idle containers are excluded from assistant admission subtraction.
  async busyMemoryMb(host = this.effectiveHost()) {
    const [projects, res, environment] = await Promise.all([this.list(), this.resourceDefaults(), this.globalEnvironmentDefaults()]);
    let total = 0;
    for (const p of projects) {
      if (p.state !== 'busy') continue;
      total += typeof p.applied?.memory_mb === 'number' ? p.applied.memory_mb : this.effectiveSpec(specOf(ownOf(p), res, environment), host).memory_mb;
    }
    return total;
  }
  formatDescribe(project, image, generations, res, environment) {
    const repo = String(project.repository_id);
    const { spec: _saved, build, setup, applied, spec_revision: specRevision, configured_keys: configuredKeys, ...state } = project, own = ownOf(project), rawSpec = specOf(own, res, environment);
    const host = this.effectiveHost();
    const hostCapMb = host?.memory_mb ? hostMemoryCap(host.memory_mb) : (host?.fallback_cap_mb ?? null);
    const hostCpusCap = host?.cpus ?? host?.fallback_cpus ?? null;
    const spec = this.effectiveSpec(rawSpec, host);
    const liveBuild = this.projectBuildJobs.get(repo)?.state;
    const buildInfo = liveBuild ? { ...liveBuild } : (build ?? null);
    const globalDefaults = { ...res, ...environment };
    const wantsPrecompiled = spec.packages.length > 0 || !!normalizeScript(globalDefaults.setup_script) || !!normalizeScript(own.setup_script);
    const isDeferredBuild = buildInfo?.deferred === true;
    const buildInFlight = ['queued', 'building', 'cancelling'].includes(String(buildInfo?.state || ''));
    const imagePending = !!(buildInfo?.state === 'ready' && buildInfo?.image_id && image && image !== buildInfo.image_id);
    // Gate task claims while a deferred recovery build is queued/building (on either bare base or matching-base
    // previous image) or waiting for idle image_pending switch. On terminal failure/cancel, clear toolchain_pending
    // and expose display-only toolchain_missing so the project is never permanently starved.
    const toolchainPending = wantsPrecompiled && (
      imagePending
      || (isDeferredBuild && buildInFlight)
    );
    const toolchainMissing = wantsPrecompiled && !toolchainPending && !buildInFlight && (
      (isDeferredBuild && ['failed', 'cancelled'].includes(String(buildInfo?.state || '')))
      || (!!this.approvedImageId && image === this.approvedImageId)
    );
    const effectiveDefaults = this.effectiveSpec(res, host);
    // inherited: the resources that follow the default; resources_pending: the container still has other resources.
    return { ...state, computer: { ...this.names(repo, project.generation), image: image || null, user: '10001:10001', workdir: '/workspace',
      root_filesystem: 'read-only', network_policy: spec.egress ? 'internet egress' : 'internal, no egress', init: true,
      ...spec, configured_memory_mb: rawSpec.memory_mb, host_clamped: spec.memory_mb !== rawSpec.memory_mb,
      host_memory_cap_mb: hostCapMb, host_cpus: hostCpusCap, host_memory_mb: host?.memory_mb ?? null,
      spec_revision: Number(specRevision) || 0, configured_keys: configuredKeys ?? null, build: buildInfo, setup: setup ?? null, retained_generations: generations, bounds,
      defaults: resources(effectiveDefaults), global_defaults: { ...globalDefaults, ...resources(effectiveDefaults) },
      own: {
        ...Object.fromEntries(resourceKeys.filter(k => own[k] !== undefined).map(k => [k, own[k]])),
        ...(own.egress !== undefined ? { egress: own.egress } : {}),
        packages: normalizePackages(own.packages || []),
        setup_script: own.setup_script || '',
        env: own.env || {},
      },
      inherited: resourceKeys.filter(key => own[key] === undefined),
      resources_pending: !!applied && !isDeepStrictEqual(applied, JSON.parse(JSON.stringify(resources(spec)))),
      tools_revision: Number.isSafeInteger(project.tools_revision) && project.tools_revision >= 1 ? project.tools_revision : null,
      applied_tools_revision: Number.isSafeInteger(project.applied_tools_revision) && project.applied_tools_revision >= 1 ? project.applied_tools_revision : null,
      tools_pending: ['ready', 'busy'].includes(project.state)
        && ((Number.isSafeInteger(project.applied_tools_revision) && project.applied_tools_revision >= 1 ? project.applied_tools_revision : null)
          !== (Number.isSafeInteger(project.tools_revision) && project.tools_revision >= 1 ? project.tools_revision : null)),
      skills_mounted: project.applied_skills_mounted === true,
      skills_pending: ['ready', 'busy'].includes(project.state)
        && project.applied_skills_mounted !== true
        && this.hasProjectSkillsDir(repo),
      image_pending: imagePending,
      toolchain_pending: toolchainPending,
      toolchain_missing: toolchainMissing } };
  }
  async describe(repo) {
    await this.written('build:' + repo);
    const project = await this.get(repo); if (!project) return null;
    const [[resource], [{ n: generations }], [res, environment]] = await Promise.all([
      this.db.sql`SELECT image FROM resources WHERE repository_id = ${repo} AND generation = ${project.generation}`,
      this.db.sql`SELECT count(*) AS n FROM resources WHERE repository_id = ${repo}`,
      this.readDefaultsPair()]);
    return this.formatDescribe(project, resource?.image || null, generations, res, environment);
  }
  /** Describes every registered project in three queries instead of O(N) per-project lookups. */
  async describeAll() {
    const buildWrites = [...this.chains.entries()].filter(([key]) => key.startsWith('build:')).map(([, work]) => work);
    if (buildWrites.length) await Promise.all(buildWrites);
    const [projects, resourceRows, [res, environment]] = await Promise.all([
      this.list(),
      this.db.sql`SELECT repository_id, generation, image FROM resources`,
      this.readDefaultsPair(),
    ]);
    const imageByKey = new Map();
    const countByRepo = new Map();
    for (const row of resourceRows) {
      const repo = String(row.repository_id);
      countByRepo.set(repo, (countByRepo.get(repo) ?? 0) + 1);
      imageByKey.set(`${repo}:${Number(row.generation)}`, row.image || null);
    }
    return projects.map(project => {
      const repo = String(project.repository_id);
      return this.formatDescribe(project, imageByKey.get(`${repo}:${Number(project.generation)}`) ?? null, countByRepo.get(repo) ?? 0, res, environment);
    });
  }
  async hostInfo() {
    const fallback = () => {
      if (this.lastHost) return this.lastHost;
      this.lastFallback = { cpus: null, memory_mb: null, fallback_cap_mb: CONSERVATIVE_FALLBACK_MEMORY_MB, fallback_cpus: CONSERVATIVE_FALLBACK_CPUS };
      return this.lastFallback;
    };
    try {
      const info = await this.docker.request('GET', '/info');
      if (info?.NCPU > 0 && info?.MemTotal > 0) {
        this.lastHost = { cpus: info.NCPU, memory_mb: Math.floor(info.MemTotal / mib) };
        this.lastFallback = null;
        return this.lastHost;
      }
      // Valid response missing host CPU/memory fields is treated as unavailable (fail closed, never fail open to 16 GiB).
      return fallback();
    } catch {
      return fallback();
    }
  }
  // The unified global defaults with their bounds, host capacity, allocated resources and global precompiled image state.
  async defaultsView() {
    const host = await this.hostInfo();
    const publicHost = host?.cpus ? { cpus: host.cpus, memory_mb: host.memory_mb } : null;
    const hostCapMb = host?.memory_mb ? hostMemoryCap(host.memory_mb) : (host?.fallback_cap_mb ?? null);
    const approved = await this.docker.request('GET', `/images/${encodeURIComponent(this.image)}/json`).catch(() => null);
    const [projects, configured, environment, build, globalImage] = await Promise.all([this.list(), this.resourceDefaults(), this.globalEnvironmentDefaults(), this.globalBuildView(), this.currentGlobalImage()]);
    const running = projects.filter(p => ['ready', 'busy'].includes(p.state)).map(p => this.effectiveSpec(specOf(ownOf(p), configured, environment), host));
    const effective = this.effectiveSpec(configured, host);
    const hostClamped = effective.memory_mb !== configured.memory_mb
      ? { memory_mb: effective.memory_mb, host_cap_mb: hostCapMb } : null;
    const tmpClamped = effective.tmp_mb !== configured.tmp_mb
      ? { tmp_mb: effective.tmp_mb } : null;
    return {
      defaults: resources(effective),
      configured_defaults: configured,
      host_clamped: hostClamped,
      tmp_clamped: tmpClamped,
      host_memory_cap_mb: hostCapMb,
      builtin,
      bounds,
      host: publicHost,
      allocated: { computers: running.length, cpus: Math.round(running.reduce((sum, s) => sum + s.cpus, 0) * 100) / 100, memory_mb: running.reduce((sum, s) => sum + s.memory_mb, 0) },
      environment,
      environment_builtin: { egress: this.egress, packages: [], setup_script: '', env: {} },
      build,
      global_image: globalImage,
      toolchain: approved?.Config?.Labels?.['department.bot.toolchain'] || null,
    };
  }
  // New computers use the new defaults at once; a running one that follows them shows resources_pending until the control
  // plane sends refresh while no task uses it. Global packages/setup_script trigger an automatic precompiled image build.
  async setDefaults(input) {
    const allowed = [...resourceKeys, 'egress', 'packages', 'setup_script', 'env', 'rebuild'];
    if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(input).length
      || Object.keys(input).some(key => !allowed.includes(key))) throw new ManagerError('invalid_defaults', 400);
    for (const key of resourceKeys) if (input[key] !== undefined && !validResource(key, input[key])) throw new ManagerError('invalid_defaults', 400);
    for (const key of ['egress', 'rebuild']) if (input[key] !== undefined && typeof input[key] !== 'boolean') throw new ManagerError('invalid_defaults', 400);
    validateSoftwareFields(input);
    // Docker refuses to create a container with more CPUs than the host has, and memory must stay within the host's
    // 75% safety cap (reserving 25% for host OS, manager and control plane); project /tmp tmpfs must fit in RAM.
    const host = await this.hostInfo();
    const hostCapMb = host?.memory_mb ? hostMemoryCap(host.memory_mb) : (host?.fallback_cap_mb ?? null);
    const hostCpusCap = host?.cpus ?? host?.fallback_cpus ?? null;
    if (hostCpusCap !== null && input.cpus !== undefined && input.cpus > hostCpusCap) throw new ManagerError('cpus_exceed_host', 400);
    if (hostCapMb !== null && input.memory_mb !== undefined && input.memory_mb > hostCapMb) throw new ManagerError('memory_exceeds_host', 400);
    const nextMemoryMb = clampMemoryToHost(input.memory_mb ?? (await this.resourceDefaults()).memory_mb, host);
    if (input.tmp_mb !== undefined && input.tmp_mb > nextMemoryMb) throw new ManagerError('tmp_exceeds_memory', 400);

    const resUpdates = Object.fromEntries(resourceKeys.filter(k => input[k] !== undefined).map(k => [k, input[k]]));
    if (Object.keys(resUpdates).length) await updateSetting(this.db, 'resource_defaults', saved => ({ ...builtin, ...saved, ...resUpdates }));
    const envKeys = ['egress', 'packages', 'setup_script', 'env'];
    const envUpdates = Object.fromEntries(envKeys.filter(k => input[k] !== undefined).map(k => [k, k === 'packages' ? normalizePackages(input[k]) : input[k]]));
    if (Object.keys(envUpdates).length) {
      await updateSetting(this.db, 'computer_defaults_env', async () => ({ ...await this.globalEnvironmentDefaults(), ...envUpdates }));
    }
    const environment = await this.globalEnvironmentDefaults();
    const touchesBuild = input.packages !== undefined || input.setup_script !== undefined || input.env !== undefined || input.rebuild === true
      || (input.egress !== undefined && (environment.packages.length > 0 || !!normalizeScript(environment.setup_script)));
    if (touchesBuild) {
      this.globalReconcileState = { key: null, attempts: 0, nextRetryAt: 0 };
      await this.triggerGlobalBuild({ forceRebuild: input.rebuild === true });
    }
    return this.defaultsView();
  }
  async triggerGlobalBuild({ forceRebuild = false } = {}) {
    const approved = await this.docker.request('GET', `/images/${encodeURIComponent(this.image)}/json`).catch(() => null);
    if (!approved?.Id) throw new ManagerError('approved_image_missing', 503);
    this.approvedImageId = approved.Id;
    const toolchain = approved.Config?.Labels?.['department.bot.toolchain'] || null;
    const envDefaults = await this.globalEnvironmentDefaults();
    if (this.globalBuildJob) {
      this.globalBuildJob.superseded = true;
      this.globalBuildJob.handle.cancel();
      this.globalBuildJob = null;
    }
    if (!envDefaults.packages.length && !normalizeScript(envDefaults.setup_script)) {
      await this.setCurrentGlobalImage(null);
      this.globalReconcileState = { key: null, attempts: 0, nextRetryAt: 0 };
      await this.saveGlobalBuild({ state: 'none', toolchain, packages: [], can_cancel: false, finished_at: new Date().toISOString() });
      return;
    }
    const targetKey = computeImageKey({
      baseImageId: approved.Id,
      packages: envDefaults.packages,
      setupScript: envDefaults.setup_script,
      env: normalizeScript(envDefaults.setup_script) ? envDefaults.env : {},
      egress: envDefaults.egress,
    });
    if (!forceRebuild) {
      const cached = await this.images.checkLayeredCache({ approvedImage: approved, globalSpec: envDefaults, egress: envDefaults.egress });
      if (cached.cached && cached.image) {
        const finished_at = new Date().toISOString();
        await this.setCurrentGlobalImage({ id: cached.image.Id, tag: cached.tag, image_key: cached.image_key, base_image_id: approved.Id, finished_at });
        this.globalReconcileState = { key: null, attempts: 0, nextRetryAt: 0 };
        await this.saveGlobalBuild({ state: 'ready', tag: cached.tag, image_key: cached.image_key, target_key: targetKey, phase: 'global', toolchain, packages: envDefaults.packages, can_cancel: false, finished_at });
        return;
      }
    }
    const host = await this.hostInfo();
    const rawDefaults = await this.resourceDefaults();
    const buildResources = { ...rawDefaults, memory_mb: clampMemoryToHost(rawDefaults.memory_mb, host) };
    const job = { handle: null, state: null, superseded: false, promise: null };
    const handle = this.images.startLayered({
      approvedImage: approved,
      globalSpec: envDefaults,
      projectSpec: null,
      resources: buildResources,
      egress: envDefaults.egress,
      forceRebuildGlobal: forceRebuild,
      onProgress: snapshot => {
        if (job.superseded) return;
        job.state = { ...snapshot, target_key: targetKey, toolchain, packages: envDefaults.packages };
        this.saveGlobalBuild(job.state);
      },
    });
    job.handle = handle;
    this.globalBuildJob = job;
    job.promise = handle.promise.then(async result => {
      if (job.superseded) return result;
      const finished_at = new Date().toISOString();
      await this.setCurrentGlobalImage({ id: result.image.Id, tag: result.tag, image_key: result.image_key, base_image_id: approved.Id, finished_at });
      this.globalReconcileState = { key: null, attempts: 0, nextRetryAt: 0 };
      const finalState = {
        build_id: handle.build_id, image_key: result.image_key, target_key: targetKey, tag: result.tag, phase: 'global',
        state: 'ready', queue_position: null, toolchain, packages: envDefaults.packages,
        output: result.output ? result.output.slice(-16000) : null, can_cancel: false, finished_at,
      };
      if (this.globalBuildJob === job) this.globalBuildJob = null;
      await this.saveGlobalBuild(finalState);
      return result;
    }, async error => {
      if (job.superseded) return null;
      const finished_at = new Date().toISOString();
      const cancelled = !!error?.cancelled;
      if (cancelled) {
        this.globalReconcileState = { key: targetKey, attempts: 3, nextRetryAt: Infinity };
      } else {
        const prevAttempts = this.globalReconcileState.key === targetKey ? this.globalReconcileState.attempts : 0;
        const attempts = prevAttempts + 1;
        const backoffMs = Math.min(60_000 * 2 ** (attempts - 1), 15 * 60_000);
        this.globalReconcileState = { key: targetKey, attempts, nextRetryAt: attempts >= 3 ? Infinity : Date.now() + backoffMs };
      }
      const finalState = {
        build_id: handle.build_id, image_key: job.state?.image_key ?? null, target_key: targetKey, tag: job.state?.tag ?? null, phase: 'global',
        state: cancelled ? 'cancelled' : 'failed', queue_position: null, toolchain, packages: envDefaults.packages,
        output: (error?.output || job.state?.output || null)?.slice(-16000) ?? null, can_cancel: false, finished_at,
      };
      if (this.globalBuildJob === job) this.globalBuildJob = null;
      await this.saveGlobalBuild(finalState);
      return null;
    });
  }
  async cancelGlobalBuild() {
    const job = this.globalBuildJob;
    if (!job) return { cancelled: false, build: await this.globalBuildView() };
    const cancelled = job.handle.cancel();
    return { cancelled, build: await this.globalBuildView() };
  }
  async waitForGlobalBuild() {
    if (this.globalBuildJob?.promise) await this.globalBuildJob.promise;
    return this.globalBuildView();
  }
  // Up to `parallel` runner calls (shared) use a computer at once; lifecycle actions (exclusive) run alone. Waiters are
  // admitted in arrival order, so a stop, reset or configure is not starved by a stream of runner calls.
  // The limit is read from the row each time a runner call waits; a failed read admits one call at a time.
  async admit(repo) {
    const gate = this.gates.get(repo); if (!gate) return;
    const limit = gate.waiting.some(next => next.shared)
      ? await this.db.sql`SELECT parallel FROM projects WHERE repository_id = ${repo}`.then(([row]) => row?.parallel || 1, () => 1) : 1;
    while (gate.waiting.length && !gate.exclusive) {
      const next = gate.waiting[0];
      if (next.shared ? gate.shared >= limit : gate.shared > 0) break;
      gate.waiting.shift(); if (next.shared) gate.shared++; else gate.exclusive = true; next.resolve();
    }
    if (!gate.shared && !gate.exclusive && !gate.waiting.length && this.gates.get(repo) === gate) this.gates.delete(repo);
  }
  lock(repo, fn, shared = false) {
    let gate = this.gates.get(repo); if (!gate) { gate = { shared: 0, exclusive: false, waiting: [] }; this.gates.set(repo, gate); }
    // The computer is busy while runner calls hold slots; the last one to leave marks it ready again (settleBusy). A
    // lifecycle action starts once that state has landed, so it reads the state the calls left behind.
    const held = gate, run = new Promise(resolve => { held.waiting.push({ shared, resolve }); void this.admit(repo); })
      .then(() => shared ? fn() : this.written('state:' + repo).then(fn))
      .finally(() => {
        const settled = shared && !--held.shared ? this.settleBusy(repo).catch(() => {}) : null;
        if (!shared) held.exclusive = false; void this.admit(repo);
        // The last call to leave answers once the computer reads ready again, so its caller sees the state it left.
        return settled;
      });
    const settled = run.catch(() => {}); this.pending.add(settled); void settled.then(() => this.pending.delete(settled));
    return run;
  }
  running(repo) { return this.gates.get(repo)?.shared || 0; }
  kept(repo) { let set = this.background.get(repo); if (!set) { set = new Set(); this.background.set(repo, set); } return set; }
  // Sets how many runner calls may share the computer; raising it admits waiting calls at once.
  async parallelism(repo, tasks) {
    this.validate(repo);
    if (!Number.isSafeInteger(tasks) || tasks < parallelBounds[0] || tasks > parallelBounds[1]) throw new ManagerError('invalid_parallel', 400);
    const [updated] = await this.db.sql`UPDATE projects SET parallel = ${tasks} WHERE repository_id = ${repo} RETURNING repository_id`;
    if (!updated) throw new ManagerError('project_not_registered', 404);
    await this.admit(repo);
    return this.describe(repo);
  }
  validate(repo) { if (!/^[1-9]\d{0,19}$/.test(repo)) throw new ManagerError('invalid_repository', 400); }
  names(repo, generation) {
    const prefix = `dbot-${this.deployment}-${repo}-g${generation}`;
    return { container: prefix, volume: prefix + '-work', network: prefix + '-net' };
  }
  notesName(repo) { return `dbot-${this.deployment}-${repo}-notes`; }
  notesLabels(repo) { return { 'department.bot.deployment': this.deployment, 'department.bot.repository': repo, 'department.bot.kind': 'notes' }; }
  // Every notes volume this deployment owns, whether or not a project row still refers to it: the control plane uses
  // this to find volumes a committed deletion left behind and to clear stale notes before a repository is connected again.
  async notesVolumes() {
    const filters = JSON.stringify({ label: [`department.bot.deployment=${this.deployment}`, 'department.bot.kind=notes'] });
    const listed = await this.docker.request('GET', '/volumes?filters=' + encodeURIComponent(filters));
    return (listed?.Volumes ?? []).map(volume => ({ name: String(volume.Name), repository_id: String(volume.Labels?.['department.bot.repository'] ?? ''), created_at: volume.CreatedAt ?? null }));
  }
  // Shared safe notes-volume purge used by reclaimNotes, reclaimStaleNotes, and project deletion (#1304):
  // verifies volume ownership, inspects only containers owned by this deployment+repository that actually mount
  // the notes volume, refuses (409) if any mounting container is still running, removes stopped mounting orphan
  // containers and only their own generation's network/resources rows, then deletes the volume and directory.
  async purgeNotesVolume(repo, { clearOrphanProject = false } = {}) {
    const name = this.notesName(repo);
    const volume = await this.docker.request('GET', '/volumes/' + name);
    if (volume && Object.entries(this.notesLabels(repo)).some(([key, value]) => volume.Labels?.[key] !== value)) {
      throw new ManagerError('resource_ownership_mismatch', 403);
    }
    const stopped = [];
    let totalRepoContainers = 0;
    if (volume) {
      const filters = JSON.stringify({ label: [`department.bot.deployment=${this.deployment}`, `department.bot.repository=${repo}`] });
      const listed = await this.docker.request('GET', '/containers/json?all=1&filters=' + encodeURIComponent(filters));
      const containers = Array.isArray(listed) ? listed : [];
      totalRepoContainers = containers.length;
      for (const entry of containers) {
        const id = String(entry?.Id || '').trim();
        if (!id) continue;
        const info = await this.docker.request('GET', '/containers/' + encodeURIComponent(id) + '/json');
        if (!info) continue;
        if (info.Config?.Labels?.['department.bot.deployment'] !== this.deployment || info.Config?.Labels?.['department.bot.repository'] !== String(repo)) {
          throw new ManagerError('resource_ownership_mismatch', 403);
        }
        const mounts = Array.isArray(info.Mounts) ? info.Mounts : [];
        const holdsNotes = mounts.some(m => m?.Name === name || m?.Source === name);
        if (!holdsNotes) continue;
        if (info.State?.Running) throw new ManagerError('notes_volume_in_use', 409);
        const gen = Number(info.Config?.Labels?.['department.bot.generation']);
        stopped.push({ id, generation: Number.isSafeInteger(gen) && gen > 0 ? gen : null });
      }
      for (const item of stopped) await this.docker.request('DELETE', '/containers/' + encodeURIComponent(item.id));
      const removedGenerations = [...new Set(stopped.map(item => item.generation).filter(gen => gen !== null))];
      for (const generation of removedGenerations) {
        const net = this.names(repo, generation).network;
        const network = await this.docker.request('GET', '/networks/' + encodeURIComponent(net)).catch(() => null);
        if (network && !Object.entries(this.labels(repo, generation, 'network')).some(([key, value]) => network.Labels?.[key] !== value)) {
          await this.docker.request('DELETE', '/networks/' + encodeURIComponent(net)).catch(() => {});
        }
        await this.db.sql`DELETE FROM resources WHERE repository_id = ${repo} AND generation = ${generation}`;
      }
      await this.docker.request('DELETE', '/volumes/' + name);
    }
    await rm(this.notesRoot + '/' + repo, { recursive: true, force: true });
    if (await this.get(repo)) {
      const [{ n: remainingResources }] = await this.db.sql`SELECT count(*) AS n FROM resources WHERE repository_id = ${repo}`;
      if (clearOrphanProject && stopped.length > 0 && remainingResources === 0 && totalRepoContainers === stopped.length) {
        this.projectStateVersion++;
        await this.db.sql`UPDATE projects SET state = 'deleted', desired = 'deleted', error = NULL, notes_purge = false WHERE repository_id = ${repo}`;
      } else {
        await this.db.sql`UPDATE projects SET notes_purge = false WHERE repository_id = ${repo}`;
      }
    }
    return { reclaimed: true, repository_id: repo, volume: !!volume, containers_removed: stopped.length };
  }
  // Idempotent name-based reclaim: it never needs the project row, so it also works once a project is gone here. It is
  // how a retried deletion finishes, and how a reconnected repository starts from empty notes instead of old ones.
  async reclaimNotes(repo) {
    return this.purgeNotesVolume(repo, { clearOrphanProject: true });
  }
  async notesVolume(repo, create = true) {
    const name = this.notesName(repo), labels = this.notesLabels(repo);
    let volume = await this.docker.request('GET', '/volumes/' + name);
    if (volume && Object.entries(labels).some(([key,value]) => volume.Labels?.[key] !== value)) throw new ManagerError('resource_ownership_mismatch', 403);
    if (!volume && create) {
      const notes = new Notes(this.notesRoot + '/' + repo); await notes.directory();
      const device = await this.docker.volumeSource(notes.root);
      await this.docker.request('POST', '/volumes/create', { Name: name, Labels: labels, Driver: 'local', DriverOpts: { type: 'none', o: 'bind', device } });
      volume = await this.notesVolume(repo, false);
    }
    return volume;
  }
  // #774: a deletion whose notes removal failed leaves the volume under the name this.notesName(repo) derives from the
  // repository id, with the previous project's notes in the directory it binds. A project that is not live (no row, or a
  // row that still owes the purge) must never adopt that residue: the volume and its directory go before the first notes
  // read or write, and a Docker that refuses the volume removal fails the entry instead of serving the old content.
  async reclaimStaleNotes(repo) {
    const row = await this.get(repo);
    // A purge is owed only by a committed deletion whose notes removal failed; a deletion the control plane refused keeps
    // its notes, and a project that failed for another reason keeps real user notes. A repository with no row at all is a
    // reconnect or a first creation: nothing names those notes as still in use, so they go before the new project reads.
    // notes_purge alone marks that intent (#783): a stop after the deletion, or a pending reset that ended reset_failed,
    // moves the state away from deleted while the cleanup is still owed, and the marker survives those transitions.
    if (row && !row.notes_purge) return false;
    try {
      await this.purgeNotesVolume(repo, { clearOrphanProject: false });
    } catch (error) {
      if (error instanceof ManagerError && error.message === 'resource_ownership_mismatch') throw error;
      throw new ManagerError('notes_residue_unclearable', 503);
    }
    return true;
  }
  /** Registers only the stopped metadata of a project whose notes are used before its first boot. */
  ensureRow(repo) {
    this.projectStateVersion++;
    return this.db.sql`INSERT INTO projects (repository_id, generation, state, desired) VALUES (${repo}, 1, 'stopped', 'stopped') ON CONFLICT (repository_id) DO NOTHING`;
  }
  async notes(repo, method, name, input = {}) {
    this.validate(repo); if (name !== undefined) { try { noteName(name); } catch { throw new ManagerError('invalid_note_name', 400); } }
    if (!['GET','PUT','DELETE'].includes(method) || method !== 'GET' && name === undefined || Object.keys(input).some(key => key !== 'content')) throw new ManagerError('invalid_notes_request', 400);
    return this.lock(repo, async () => {
      // A page can edit notes before the first boot. Register only the stopped metadata, never provision a computer.
      await this.reclaimStaleNotes(repo);
      await this.ensureRow(repo);
      await this.notesVolume(repo);
      const notes = new Notes(this.notesRoot + '/' + repo);
      try {
        if (method === 'GET') return name === undefined ? { files: await notes.list() } : await notes.read(name);
        if (method === 'PUT') return await notes.write(name, input.content);
        return await notes.delete(name);
      } catch (error) {
        if (error.code === 'ENOENT') throw new ManagerError('note_not_found', 404);
        if (error.code === 'EACCES' || error.code === 'EPERM') throw new ManagerError('note_permission_denied', 503);
        if (/^(invalid_note|notes_(?:lock_expired|busy))/.test(error.message)) throw new ManagerError(error.message, 400);
        throw error;
      }
    });
  }
  async files(repo, method, name, action, input = {}, query = {}) {
    this.validate(repo); if (name !== undefined) noteName(name);
    if (Object.keys(input).some(k => !['content','expected_revision','revision','actor'].includes(k))) throw new ManagerError('invalid_input', 400);
    if (method !== 'GET' && (!Number.isSafeInteger(input.expected_revision) || input.expected_revision < 0)) throw new ManagerError('invalid_note_revision', 400);
    if (input.actor !== undefined && (typeof input.actor !== 'string' || input.actor.length > 240)) throw new ManagerError('invalid_input', 400);
    return this.lock(repo, async () => {
      await this.reclaimStaleNotes(repo);
      await this.ensureRow(repo);
      await this.notesVolume(repo); const notes = new Notes(this.notesRoot + '/' + repo);
      try {
        if (method === 'GET' && name === undefined) return await notes.files(query.include_deleted === '1');
        if (method === 'GET' && action === 'versions') return await notes.versions(name);
        if (method === 'GET' && !action) return await notes.file(name, query.revision === undefined ? undefined : Number(query.revision));
        if (method === 'PUT' && name && !action) return await notes.saveFile(name, input.content, input.expected_revision, input.actor ?? 'console');
        if (method === 'DELETE' && name && !action) return await notes.removeFile(name, input.expected_revision, input.actor ?? 'console');
        if (method === 'POST' && name && action === 'restore' && Number.isSafeInteger(input.revision) && input.revision > 0) return await notes.restoreFile(name, input.revision, input.expected_revision, input.actor ?? 'console');
        throw new ManagerError('invalid_notes_request', 400);
      } catch (error) {
        if (error.code === 'ENOENT') throw new ManagerError('note_not_found', 404);
        if (error.code === 'EACCES' || error.code === 'EPERM') throw new ManagerError('note_permission_denied', 503);
        if (error.message === 'note_revision_changed') throw new ManagerError(error.message, 409);
        if (/^(invalid_note|notes_(?:lock_expired|busy))/.test(error.message)) throw new ManagerError(error.message, 400);
        throw error;
      }
    });
  }
  async fileTree(repo, method, id, action, input = {}, query = {}) {
    this.validate(repo);
    const directories=id==='directories';
    if(id!==undefined&&!directories&&!validNoteId(id))throw new ManagerError('invalid_note_id',400);
    const allowed=directories?['path']:id===undefined?['path','content','actor','create_parents']:action==='move'?['path','expected_revision','actor']:action==='restore'?['revision','expected_revision','actor']:method==='DELETE'?['expected_revision','actor']:['content','expected_revision','actor'];
    if(Object.keys(input).some(key=>!allowed.includes(key)))throw new ManagerError('invalid_input',400);
    if(input.actor!==undefined&&(typeof input.actor!=='string'||input.actor.length>240))throw new ManagerError('invalid_input',400);
    if(input.create_parents!==undefined&&typeof input.create_parents!=='boolean')throw new ManagerError('invalid_input',400);
    if(id!==undefined&&!directories&&method!=='GET'&&(!Number.isSafeInteger(input.expected_revision)||input.expected_revision<1))throw new ManagerError('invalid_note_revision',400);
    if(action==='restore'&&(!Number.isSafeInteger(input.revision)||input.revision<1))throw new ManagerError('invalid_note_revision',400);
    return this.lock(repo,async()=>{
      await this.reclaimStaleNotes(repo);
      const requireExisting = method === 'GET' && query.require_existing === '1';
      if (requireExisting) {
        const volume = await this.notesVolume(repo, false);
        const dir = this.notesRoot + '/' + repo;
        const info = await lstat(dir).catch(() => null);
        if (!volume || !info || info.isSymbolicLink() || !info.isDirectory()) {
          throw new ManagerError('notes_volume_unavailable', 503);
        }
      } else {
        await this.ensureRow(repo);
        await this.notesVolume(repo);
      }
      const tree=new FileTree(this.notesRoot+'/'+repo),actor=input.actor??'console';
      try{
        if(directories&&method==='POST')return await tree.createDirectory(input.path);
        if(directories&&method==='DELETE')return await tree.deleteDirectory(input.path);
        if(id===undefined&&method==='GET')return await tree.list({directory:query.directory??'',query:query.query??'',includeDeleted:query.include_deleted==='1',deletedOnly:query.deleted_only==='1',recursive:query.recursive==='1',preview:query.preview==='1'});
        if(id===undefined&&method==='POST')return await tree.create(input.path,input.content,actor,{createParents:input.create_parents===true});
        if(method==='GET'&&action==='versions')return await tree.versions(id);
        if(method==='GET'&&!action)return await tree.read(id,query.revision===undefined?undefined:Number(query.revision));
        if(method==='PUT'&&!action)return await tree.save(id,input.content,input.expected_revision,actor);
        if(method==='DELETE'&&!action)return await tree.delete(id,input.expected_revision,actor);
        if(method==='POST'&&action==='restore')return await tree.restore(id,input.revision,input.expected_revision,actor);
        if(method==='POST'&&action==='move')return await tree.move(id,input.path,input.expected_revision,actor);
        throw new ManagerError('method_not_allowed',405);
      }catch(error){
        if(error instanceof ManagerError)throw error;
        if(error.code==='ENOENT')throw new ManagerError('note_not_found',404);
        if(error.code==='EACCES'||error.code==='EPERM')throw new ManagerError('note_permission_denied',503);
        if(error.message==='unsupported_note_format')throw new ManagerError(error.message,415);
        if(error.message==='note_revision_changed')throw new ManagerError(error.message,409);
        if(/^(?:invalid_note|notes_|note_(?:path_conflict|not_found|move_)|directory_)/.test(error.message))throw new ManagerError(error.message,error.status??400);
        throw error;
      }
    });
  }
  async pruneFileTree(repo, input = {}) {
    this.validate(repo);
    if (Object.keys(input).some(k => !['keep_versions', 'keep_days', 'now'].includes(k))) throw new ManagerError('invalid_input', 400);
    const keepVersions = input.keep_versions === undefined ? 50 : input.keep_versions;
    const keepDays = input.keep_days === undefined ? 30 : input.keep_days;
    const now = input.now === undefined ? Date.now() : Number(input.now);
    if (keepVersions !== null && (!Number.isSafeInteger(keepVersions) || keepVersions < 1 || keepVersions > 10000)) throw new ManagerError('invalid_input', 400);
    if (keepDays !== null && (!Number.isSafeInteger(keepDays) || keepDays < 1 || keepDays > 3650)) throw new ManagerError('invalid_input', 400);
    if (!Number.isFinite(now)) throw new ManagerError('invalid_input', 400);
    return this.lock(repo, async () => {
      const dir = this.notesRoot + '/' + repo;
      const info = await lstat(dir).catch(() => null);
      if (!info?.isDirectory()) return { pruned_versions: 0, removed_blobs: 0, freed_bytes: 0, files_trimmed: 0 };
      const tree = new FileTree(dir);
      try {
        return await tree.pruneHistory({ keepVersions, keepDays, now });
      } catch (error) {
        if (error instanceof ManagerError) throw error;
        if (/^(?:invalid_notes|notes_)/.test(String(error?.message || ''))) throw new ManagerError(error.message, 400);
        throw error;
      }
    });
  }
  labels(repo, generation, kind) { return { 'department.bot.deployment': this.deployment, 'department.bot.repository': repo,
    'department.bot.generation': String(generation), 'department.bot.kind': kind }; }
  async agentToolsVolume() {
    if (!this.toolsMount) return null;
    const name = await this.docker.volumeName(this.toolsMount);
    if (!name) return null;
    const volume = await this.docker.request('GET', '/volumes/' + encodeURIComponent(name));
    const labels = volume?.Labels;
    const trusted = typeof name === 'string' && /^(?:[a-z0-9][a-z0-9._-]*[_-])?agent-tools$/i.test(name) &&
      labels && typeof labels === 'object' &&
      (labels['com.docker.compose.volume'] === 'agent-tools' || labels['department.bot.kind'] === 'agent-tools');
    if (!volume || !trusted) throw new ManagerError('agent_tools_volume_invalid', 503);
    return name;
  }
  async projectToolsVolume() {
    if (!this.projectToolsMount) return null;
    const name = await this.docker.volumeName(this.projectToolsMount);
    if (!name) return null;
    const volume = await this.docker.request('GET', '/volumes/' + encodeURIComponent(name));
    const labels = volume?.Labels;
    const trusted = typeof name === 'string' && /^(?:[a-z0-9][a-z0-9._-]*[_-])?project-tools$/i.test(name) &&
      labels && typeof labels === 'object' &&
      (labels['com.docker.compose.volume'] === 'project-tools' || labels['department.bot.kind'] === 'project-tools');
    if (!volume || !trusted) throw new ManagerError('project_tools_volume_invalid', 503);
    return name;
  }
  async modelGatewayVolume() {
    if (!this.modelGatewayMount) return null;
    const name = await this.docker.volumeName(this.modelGatewayMount);
    if (!name) return null;
    const volume = await this.docker.request('GET', '/volumes/' + encodeURIComponent(name));
    const labels = volume?.Labels;
    const trusted = typeof name === 'string' && /^(?:[a-z0-9][a-z0-9._-]*[_-])?model-gateway$/i.test(name) &&
      labels && typeof labels === 'object' &&
      (labels['com.docker.compose.volume'] === 'model-gateway' || labels['department.bot.kind'] === 'model-gateway');
    if (!volume || !trusted) throw new ManagerError('model_gateway_volume_invalid', 503);
    return name;
  }
  async runnerSocketsVolume() {
    if (!this.runnerSocketsMount) return null;
    const name = await this.docker.volumeName(this.runnerSocketsMount);
    if (!name) return null;
    const volume = await this.docker.request('GET', '/volumes/' + encodeURIComponent(name));
    const labels = volume?.Labels;
    const trusted = typeof name === 'string' && /^(?:[a-z0-9][a-z0-9._-]*[_-])?runner-sockets$/i.test(name) &&
      labels && typeof labels === 'object' &&
      (labels['com.docker.compose.volume'] === 'runner-sockets' || labels['department.bot.kind'] === 'runner-sockets');
    if (!volume || !trusted) throw new ManagerError('runner_sockets_volume_invalid', 503);
    return name;
  }
  runnerSocketKey(containerName) {
    return createHash('sha256').update(String(containerName)).digest('hex').slice(0, 24);
  }
  async expectedRunnerSocketMount(containerName) {
    const volume = await this.runnerSocketsVolume();
    if (!volume) return null;
    const key = this.runnerSocketKey(containerName);
    const dir = `${this.runnerSocketsMount}/${key}`;
    return {
      key,
      dir,
      socketPath: `${dir}/runner.sock`,
      mount: {
        Type: 'volume',
        Source: volume,
        Target: '/run/bot-runner',
        ReadOnly: false,
        VolumeOptions: { NoCopy: true, Subpath: key },
      },
    };
  }
  async prepareRunnerSocketDir(info) {
    await mkdir(info.dir, { recursive: true, mode: 0o770 });
    await chmod(info.dir, 0o770);
    await unlink(info.socketPath).catch(() => {});
    await unlink(`${info.dir}/secret-agent.sock`).catch(() => {});
    // Drop any previous run's ssh_config / ssh-keys (including stale modes from before a manager upgrade) before boot.
    await unlink(`${info.dir}/${SSH_CONFIG_NAME}`).catch(error => { if (error?.code !== 'ENOENT') throw error; });
    await rm(`${info.dir}/${SSH_KEYS_NAME}`, { recursive: true, force: true });
    const token = randomBytes(32).toString('hex');
    const tokenPath = `${info.dir}/.token`;
    await writeFile(tokenPath, token + '\n', { mode: 0o640 });
    await chmod(tokenPath, 0o640);
    return { ...info, token };
  }
  // Once the daemon has bound runner.sock and ssh-agent.sock, no process of the computer may add, replace or remove an
  // entry of its runner directory (#1379): every process there has the daemon's UID, so only the manager, which owns the
  // directory, keeps write access. A start prepares it writable again.
  async sealRunnerSocketDir(info) {
    await chmod(info.dir, 0o750);
  }
  // The computer's ssh_config and the public keys it names (#1379), written by the manager into the sealed runner
  // directory, so a task cannot change what another run's ssh reads. The images include it from /etc/ssh/ssh_config.d;
  // OpenSSH refuses an included file not owned by root or the caller, or writable by group or others: 0640 as root.
  // Explicit chmod is required because manager/main.mjs and manager/node-agent.mjs run with process.umask(0o077),
  // which otherwise strips group bits to 0600/0700 and blocks container uid 10001 (gid 10001) from reading ssh_config.
  async writeSshConfig(containerName, targets) {
    if (!this.runnerSocketsMount) return;
    const dir = `${this.runnerSocketsMount}/${this.runnerSocketKey(containerName)}`, keys = `${dir}/${SSH_KEYS_NAME}`;
    const replace = async (path, content) => {
      const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        await writeFile(temporary, content, { mode: 0o640 });
        await chmod(temporary, 0o640);
        await rename(temporary, path);
      } catch (error) {
        await unlink(temporary).catch(() => {});
        throw error;
      }
    };
    await mkdir(dir, { recursive: true, mode: 0o750 });
    await chmod(dir, 0o750);
    await mkdir(keys, { recursive: true, mode: 0o750 });
    await chmod(keys, 0o750);
    const wanted = new Set(targets.map(row => `${row.id}.pub`));
    for (const row of targets) await replace(`${keys}/${row.id}.pub`, publicKeyLine(row));
    await replace(`${dir}/${SSH_CONFIG_NAME}`, renderSshConfig(targets));
    for (const name of await readdir(keys).catch(() => [])) if (name.endsWith('.pub') && !wanted.has(name)) await unlink(`${keys}/${name}`).catch(() => {});
  }
  async clearSshConfig(containerName) {
    if (!this.runnerSocketsMount) return;
    const dir = `${this.runnerSocketsMount}/${this.runnerSocketKey(containerName)}`;
    await unlink(`${dir}/${SSH_CONFIG_NAME}`).catch(error => { if (error?.code !== 'ENOENT') throw error; });
    await rm(`${dir}/${SSH_KEYS_NAME}`, { recursive: true, force: true });
  }
  async prepareRunnerSocket(containerName) {
    const info = await this.expectedRunnerSocketMount(containerName);
    if (!info) return null;
    return this.prepareRunnerSocketDir(info);
  }
  async cleanupRunnerSocket(containerName) {
    this.docker.unregisterRunnerEndpoint?.(containerName);
    if (!this.runnerSocketsMount) return;
    const dir = `${this.runnerSocketsMount}/${this.runnerSocketKey(containerName)}`;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  async projectToolsSpecMount(repo, revision) {
    this.validate(repo);
    if (!Number.isSafeInteger(revision) || revision < 1) throw new ManagerError('invalid_tools_revision', 400);
    const volume = await this.projectToolsVolume();
    if (!volume) throw new ManagerError('project_tools_volume_missing', 503);
    const subpath = `${repo}/rev-${revision}`;
    for (const checkPath of [`${this.projectToolsMount}/${repo}`, `${this.projectToolsMount}/${subpath}`]) {
      const info = await lstat(checkPath).catch(() => null);
      if (!info?.isDirectory() || info.isSymbolicLink()) throw new ManagerError('project_tools_revision_missing', 409);
    }
    return { Type: 'volume', Source: volume, Target: '/opt/project-tools', ReadOnly: true, VolumeOptions: { NoCopy: true, Subpath: subpath } };
  }
  hasProjectSkillsDir(repo) {
    if (!this.skillStoreMount) return false;
    try {
      const rootInfo = lstatSync(`${this.skillStoreMount}/projects`);
      if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return false;
      const repoInfo = lstatSync(`${this.skillStoreMount}/projects/${repo}`);
      return !repoInfo.isSymbolicLink() && repoInfo.isDirectory();
    } catch {
      return false;
    }
  }
  async skillStoreVolume() {
    if (!this.skillStoreMount) return null;
    const name = await this.docker.volumeName(this.skillStoreMount);
    if (!name) return null;
    const volume = await this.docker.request('GET', '/volumes/' + encodeURIComponent(name));
    const labels = volume?.Labels;
    const trusted = typeof name === 'string' && /^(?:[a-z0-9][a-z0-9._-]*[_-])?skill-store$/i.test(name) &&
      labels && typeof labels === 'object' &&
      (labels['com.docker.compose.volume'] === 'skill-store' || labels['department.bot.kind'] === 'skill-store');
    if (!volume || !trusted) throw new ManagerError('skill_store_volume_invalid', 503);
    return name;
  }
  async projectSkillsMount(repo) {
    this.validate(repo);
    if (!this.skillStoreMount) return [];
    const volume = await this.skillStoreVolume();
    if (!volume) return [];
    const subpath = `projects/${repo}`;
    for (const checkPath of [`${this.skillStoreMount}/projects`, `${this.skillStoreMount}/${subpath}`]) {
      const info = await lstat(checkPath).catch(() => null);
      // Graceful upgrade boot order: manager recovers projects before bot creates projects/<repo>;
      // describe() reports skills_pending once bot creates it so idle refresh attaches the mount.
      if (!info) return [];
      if (info.isSymbolicLink() || !info.isDirectory()) throw new ManagerError('skill_store_path_invalid', 409);
    }
    return [{ Type: 'volume', Source: volume, Target: '/opt/bot-skills', ReadOnly: true, VolumeOptions: { NoCopy: true, Subpath: subpath } }];
  }
  async setToolsRevision(repo, revision) {
    this.validate(repo);
    if (revision !== null && (!Number.isSafeInteger(revision) || revision < 1)) throw new ManagerError('invalid_tools_revision', 400);
    const [updated] = await this.db.sql`UPDATE projects SET tools_revision = ${revision}, revision = revision + 1 WHERE repository_id = ${repo} RETURNING repository_id`;
    if (!updated) return null;
    return this.describe(repo);
  }
  async activeProjectToolMounts(assistants = null) {
    const mounts = [];
    for (const project of await this.list()) {
      if (['deleted', 'stopped'].includes(project.state)) continue;
      if (Number.isSafeInteger(project.applied_tools_revision) && project.applied_tools_revision >= 1) {
        mounts.push({ repository_id: project.repository_id, revision: project.applied_tools_revision, kind: 'project' });
      }
      if (['provisioning', 'recovering'].includes(project.state) && Number.isSafeInteger(project.tools_revision) && project.tools_revision >= 1) {
        mounts.push({ repository_id: project.repository_id, revision: project.tools_revision, kind: 'project' });
      }
    }
    if (assistants?.leases) {
      for (const lease of assistants.leases.values()) {
        for (const item of lease.projectTools ?? []) {
          mounts.push({ repository_id: item.repository_id, revision: item.revision, kind: 'assistant', owner: lease.owner });
        }
      }
    }
    return { mounts };
  }
  async resultMount(owner) {
    if (!this.resultsMount) return [];
    if (!/^[a-z]+-[a-f0-9]{64}$/.test(owner)) throw new ManagerError('tool_result_owner_invalid', 400);
    const name = await this.docker.volumeName(this.resultsMount);
    if (!name) throw new ManagerError('tool_result_volume_missing', 503);
    const volume = await this.docker.request('GET', '/volumes/' + encodeURIComponent(name));
    if (!volume || !(volume.Labels?.['com.docker.compose.volume'] === 'tool-results' || volume.Labels?.['department.bot.kind'] === 'tool-results')) throw new ManagerError('tool_result_volume_invalid', 503);
    const info = await lstat(this.resultsMount + '/' + owner).catch(() => null);
    if (!info?.isDirectory()) throw new ManagerError('tool_result_directory_missing', 503);
    return [{ Type: 'volume', Source: name, Target: '/results', ReadOnly: true, VolumeOptions: { NoCopy: true, Subpath: owner } }];
  }
  async inspect(repo, generation, kind, verified = false) {
    if (!verified && !(await this.db.sql`SELECT 1 FROM resources WHERE repository_id = ${repo} AND generation = ${generation}`).length) throw new ManagerError('unregistered_resource');
    const name = this.names(repo, generation)[kind];
    const resource = await this.docker.request('GET', `/${kind === 'container' ? 'containers' : kind === 'volume' ? 'volumes' : 'networks'}/${name}${kind === 'container' ? '/json' : ''}`);
    if (resource) {
      const actual = kind === 'container' ? resource.Config.Labels : resource.Labels;
      if (Object.entries(this.labels(repo, generation, kind)).some(([key, value]) => actual?.[key] !== value)) throw new ManagerError('resource_ownership_mismatch', 403);
    }
    return resource;
  }
  // A project's state writes land in the order they were asked for: one chain per project.
  update(repo, state, desired, error = null, started = null) {
    this.projectStateVersion++;
    return this.serial('state:' + repo, () => this.db.sql`UPDATE projects SET state = ${state}, desired = ${desired}, error = ${error}, started_at = ${started}, revision = revision + 1 WHERE repository_id = ${repo}`);
  }
  /**
   * Marks a ready computer busy while runner calls hold slots and ready once the last one left. The wanted state is read
   * when the write runs, so a call that arrives while the last one leaves never ends up on a computer marked ready.
   */
  settleBusy(repo) {
    this.projectStateVersion++;
    return this.serial('state:' + repo, () => {
      const want = this.running(repo) ? 'busy' : 'ready';
      return this.db.sql`UPDATE projects SET state = ${want}, revision = revision + 1 WHERE repository_id = ${repo} AND state IN ('ready', 'busy') AND state <> ${want}`;
    });
  }
  async stopGeneration(repo, generation) {
    const containerName = this.names(repo, generation).container;
    this.docker.unregisterRunnerEndpoint?.(containerName);
    const container = await this.inspect(repo, generation, 'container');
    if (container?.State.Running) {
      await this.docker.request('POST', `/containers/${containerName}/stop?t=2`);
      if ((await this.inspect(repo, generation, 'container'))?.State.Running) throw new ManagerError('container_not_stopped');
    }
  }
  async stopAll(repo) {
    for (const row of await this.db.sql`SELECT generation FROM resources WHERE repository_id = ${repo} ORDER BY generation`) await this.stopGeneration(repo, row.generation);
  }
  async provision(repo, { forceSetup = false, deferBuild = false } = {}) {
    const project = await this.get(repo), generation = project.generation, names = this.names(repo, generation), spec = await this.spec(repo);
    const hostInfo = await this.hostInfo();
    // Clamp each container's cgroup memory ceiling to 75% of host RAM (or conservative 4096 MiB fallback when /info is
    // unavailable) and bound /tmp tmpfs to effective container RAM. Idle project containers only run idle.mjs (~7.5 MiB
    // RSS), so multi-repo deployments are never blocked from starting or recovering by summing idle ceilings.
    const effectiveSpec = this.effectiveSpec(spec, hostInfo);
    const effectiveMemoryMb = effectiveSpec.memory_mb;
    const effectiveTmpMb = effectiveSpec.tmp_mb;
    // /tmp runs programs like the work volume does (noexec there would only send tools such as venvs elsewhere); Docker
    // mounts a tmpfs noexec unless `exec` is given. The memory limit allows no swap on top, so a computer has the same
    // memory whether or not the host has swap.
    const tmpfs = `rw,exec,nosuid,nodev,size=${effectiveTmpMb * mib},mode=1777`, memory = effectiveMemoryMb * mib, approved = await this.resolveImage(repo, effectiveSpec, { deferBuild });
    // Repository variables reach commands through the runner, which reads the names listed in BOT_PROJECT_ENV_KEYS.
    const env = ['HOME=/workspace/home', 'LANG=C.UTF-8', ...Object.entries(spec.env).map(([k, v]) => `${k}=${v}`), `BOT_PROJECT_ENV_KEYS=${Object.keys(spec.env).join(',')}`];
    let [resource] = await this.db.sql`SELECT image FROM resources WHERE repository_id = ${repo} AND generation = ${generation}`;
    if (!resource) { await this.db.sql`INSERT INTO resources (repository_id, generation, image) VALUES (${repo}, ${generation}, ${approved.Id})`; resource = { image: approved.Id }; }
    if (!await this.inspect(repo, generation, 'volume')) await this.docker.request('POST', '/volumes/create', { Name: names.volume, Labels: this.labels(repo, generation, 'volume') });
    await this.inspect(repo, generation, 'volume');
    await this.notesVolume(repo);
    const toolsVolume = await this.agentToolsVolume();
    const modelGatewayVolume = await this.modelGatewayVolume();
    const runnerSocketInfo = await this.expectedRunnerSocketMount(names.container);
    const desiredToolsRevision = Number.isSafeInteger(project.tools_revision) && project.tools_revision >= 1 ? project.tools_revision : null;
    const projectToolsMounts = desiredToolsRevision ? [await this.projectToolsSpecMount(repo, desiredToolsRevision)] : [];
    const projectSkillsMounts = await this.projectSkillsMount(repo);
    const resultMounts = await this.resultMount(computerResultOwner('project',repo));
    let network = await this.inspect(repo, generation, 'network'), container = await this.inspect(repo, generation, 'container');
    // A container whose template or spec differs (approved image, init, resources, network policy, daemon cmd, mounts) is replaced in place when
    // provisioned; the work volume and generation stay. This never happens in the middle of a command.
    const networkStale = network && network.Internal !== !spec.egress, host = container?.HostConfig;
    const cmdStale = container && JSON.stringify(container.Config?.Cmd) !== JSON.stringify(['node', '/opt/runner/daemon.mjs']);
    // Compare only the variables the manager sets (the image adds its own, such as PATH); old names come from BOT_PROJECT_ENV_KEYS.
    const current = container?.Config?.Env || [], listed = current.find(e => e.startsWith('BOT_PROJECT_ENV_KEYS='))?.slice(21).split(',').filter(Boolean) || [];
    const managed = new Set(['HOME', 'LANG', 'BOT_PROJECT_ENV_KEYS', ...Object.keys(spec.env), ...listed]);
    const envStale = container && JSON.stringify(current.filter(e => managed.has(e.slice(0, e.indexOf('=')))).sort()) !== JSON.stringify([...env].sort());
    const toolsMountStale = toolsVolume
      ? !host?.Mounts?.some(m => m.Type === 'volume' && m.Source === toolsVolume && m.Target === '/opt/agent-tools' && m.ReadOnly === true)
      : !!host?.Mounts?.some(m => m.Target === '/opt/agent-tools');
    const modelGatewayMountStale = modelGatewayVolume
      ? !host?.Mounts?.some(m => m.Type === 'volume' && m.Source === modelGatewayVolume && m.Target === '/run/model-gateway' && m.ReadOnly === true)
      : !!host?.Mounts?.some(m => m.Target === '/run/model-gateway');
    const existingRunnerMounts = host?.Mounts?.filter(m => m.Target === '/run/bot-runner') ?? [];
    const runnerSocketMountStale = runnerSocketInfo
      ? existingRunnerMounts.length !== 1 || !existingRunnerMounts.some(m => m.Type === 'volume' && m.Source === runnerSocketInfo.mount.Source && !m.ReadOnly && m.VolumeOptions?.Subpath === runnerSocketInfo.key)
      : existingRunnerMounts.length > 0;
    const existingProjectToolsMounts = host?.Mounts?.filter(m => m.Target === '/opt/project-tools') ?? [];
    const projectToolsMountStale = existingProjectToolsMounts.length !== projectToolsMounts.length
      || projectToolsMounts.some(expected => !existingProjectToolsMounts.some(m => m.Type === expected.Type && m.Source === expected.Source && m.ReadOnly === true && m.VolumeOptions?.Subpath === expected.VolumeOptions.Subpath));
    const existingSkillsMounts = host?.Mounts?.filter(m => m.Target === '/opt/bot-skills') ?? [];
    const skillsMountStale = existingSkillsMounts.length !== projectSkillsMounts.length
      || projectSkillsMounts.some(expected => !existingSkillsMounts.some(m => m.Type === expected.Type && m.Source === expected.Source && m.ReadOnly === true && m.VolumeOptions?.Subpath === expected.VolumeOptions.Subpath));
    if (container && (container.Image !== approved.Id || host?.Init !== true || networkStale || cmdStale || envStale || host?.Memory !== memory || host?.MemorySwap !== memory
      || host?.NanoCpus !== Math.round(spec.cpus * 1e9) || host?.PidsLimit !== spec.pids || host?.Tmpfs?.['/tmp'] !== tmpfs
      || !host?.Mounts?.some(m => m.Type === 'volume' && m.Source === this.notesName(repo) && m.Target === '/workspace/project-notes' && !m.ReadOnly)
      || toolsMountStale || modelGatewayMountStale || runnerSocketMountStale || projectToolsMountStale || skillsMountStale || (host?.Mounts?.filter(m => m.Target === '/results').length ?? 0) !== resultMounts.length || resultMounts.some(expected => !host?.Mounts?.some(m => m.Target === '/results' && m.Type === expected.Type && m.Source === expected.Source && m.ReadOnly === true && m.VolumeOptions?.Subpath === expected.VolumeOptions.Subpath)))) {
      this.docker.unregisterRunnerEndpoint?.(names.container);
      if (container.State.Running) await this.docker.request('POST', `/containers/${names.container}/stop?t=2`);
      await this.docker.request('DELETE', `/containers/${names.container}?force=true`); container = null;
    }
    if (resource.image !== approved.Id) { await this.db.sql`UPDATE resources SET image = ${approved.Id} WHERE repository_id = ${repo} AND generation = ${generation}`; resource = { image: approved.Id }; }
    if (networkStale) { await this.docker.request('DELETE', `/networks/${names.network}`); network = null; }
    if (!network) await this.docker.request('POST', '/networks/create', { Name: names.network, Driver: 'bridge', Internal: !spec.egress, CheckDuplicate: true, Labels: this.labels(repo, generation, 'network') });
    await this.inspect(repo, generation, 'network');
    if (!container) {
      const mounts = [
        { Type: 'volume', Source: names.volume, Target: '/workspace' },
        { Type: 'volume', Source: this.notesName(repo), Target: '/workspace/project-notes', ReadOnly: false },
        ...(toolsVolume ? [{ Type: 'volume', Source: toolsVolume, Target: '/opt/agent-tools', ReadOnly: true }] : []),
        ...(modelGatewayVolume ? [{ Type: 'volume', Source: modelGatewayVolume, Target: '/run/model-gateway', ReadOnly: true }] : []),
        ...projectToolsMounts,
        ...projectSkillsMounts,
        ...resultMounts,
        ...(runnerSocketInfo ? [runnerSocketInfo.mount] : []),
      ];
      await this.docker.request('POST', `/containers/create?name=${names.container}`, { Image: resource.image, User: '10001:10001', WorkingDir: '/workspace',
        Cmd: ['node', '/opt/runner/daemon.mjs'], Env: env, Labels: this.labels(repo, generation, 'container'),
        HostConfig: { ReadonlyRootfs: true, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'], Privileged: false,
          Memory: memory, MemorySwap: memory, NanoCpus: Math.round(spec.cpus * 1e9), PidsLimit: spec.pids, NetworkMode: names.network,
          Init: true, RestartPolicy: { Name: 'no' }, Tmpfs: { '/tmp': tmpfs },
          Mounts: mounts } });
      container = await this.inspect(repo, generation, 'container');
    }
    await this.db.sql`UPDATE projects SET applied = ${json(resources(effectiveSpec))}::text::jsonb, applied_tools_revision = ${desiredToolsRevision}, applied_skills_mounted = ${projectSkillsMounts.length > 0} WHERE repository_id = ${repo}`;
    if (!container.State.Running) {
      if (runnerSocketInfo) {
        const prepared = await this.prepareRunnerSocketDir(runnerSocketInfo);
        this.docker.registerRunnerEndpoint?.(names.container, { socketPath: prepared.socketPath, token: prepared.token });
      }
      try {
        await this.docker.request('POST', `/containers/${names.container}/start`);
      } catch (error) {
        this.docker.unregisterRunnerEndpoint?.(names.container);
        throw error;
      }
    }
    // Readiness is a protocol and journal check, not a Docker running flag.
    let health;
    try {
      health = typeof this.docker.waitForRunner === 'function'
        ? await this.docker.waitForRunner(names.container, {
          isAlive: async () => Boolean((await this.inspect(repo, generation, 'container').catch(() => null))?.State?.Running),
        })
        : await this.docker.runner(names.container, { operation_id: randomId(), type: 'health' });
    } catch (error) {
      if (!container.State.Running) this.docker.unregisterRunnerEndpoint?.(names.container);
      throw error;
    }
    if (!health?.ok || !health.result?.ready) {
      if (!container.State.Running) this.docker.unregisterRunnerEndpoint?.(names.container);
      throw new ManagerError('runner_not_ready');
    }
    if (runnerSocketInfo) await this.sealRunnerSocketDir(runnerSocketInfo);
    container = await this.inspect(repo, generation, 'container');
    await this.update(repo, 'ready', 'ready', null, container.State.StartedAt);
    this.prune(repo, generation, true);
    return this.get(repo);
  }
  // Removes journal records older than a day from a running computer's work volume, after each provision and every
  // six hours. It runs in the background and outside the project lock, without a time limit: it deletes only records no
  // call uses any more, and the first run on a large journal can take minutes. One prune per computer at a time.
  prune(repo, generation, now = false) {
    if (this.pruning.has(repo) || !now && Date.now() - (this.pruned.get(repo) || 0) < 6 * 3600 * 1000) return;
    this.pruning.add(repo); this.pruned.set(repo, Date.now());
    void this.docker.runner(this.names(repo, generation).container, { operation_id: randomId(), type: 'prune' }, 0)
      .then(result => { if (!result?.ok) logFailure(`project ${repo} journal prune failed`, result?.error || 'no detail'); },
        error => logFailure(`project ${repo} journal prune failed`, error))
      .finally(() => this.pruning.delete(repo));
  }
  // Measures a running computer's work volume for the storage page (#671): once per day in the configured local
  // trigger window (default 04:00 Asia/Shanghai, configurable via BOT_STORAGE_SCAN_TIME / BOT_STORAGE_SCAN_TIMEZONE
  // or PUT /v1/storage/scan-schedule), one computer at a time so scans never compete for the disk, in the background
  // and outside the project lock (it only reads). Newly provisioned/reset computers scan once immediately to build a
  // baseline; periodic rescans only run inside the daily window, preferring idle (`ready`) computers and deferring
  // `busy` computers until idle or until they have missed a full prior daily cycle.
  scanStorage(now = Date.now(), prefetchedProjects = null) {
    if (this.scanning) return;
    // Held while the due computer is chosen too, so two checks never start two scans.
    this.scanning = true; this.scanInvalidated = false;
    const save = (repo, generation, at, result) => this.db.sql`INSERT INTO computer_storage (repository_id, generation, scanned_at, result)
      VALUES (${repo}, ${generation}, ${at}, ${json(result)}::text::jsonb)
      ON CONFLICT (repository_id) DO UPDATE SET generation = excluded.generation, scanned_at = excluded.scanned_at, result = excluded.result`;
    return (async () => {
      await this.loadScanState();
      const [last, projects] = await Promise.all([
        this.db.sql`SELECT repository_id, generation, scanned_at FROM computer_storage`,
        prefetchedProjects ? Promise.resolve(prefetchedProjects) : this.list(),
      ]);
      const scanned = new Map(last.map(row => [row.repository_id, row]));
      const candidates = projects.filter(p => ['ready', 'busy'].includes(p.state));
      const schedule = this.getScanSchedule();
      const slotMs = latestScheduledSlotMs(now, schedule);
      const prevSlotMs = latestScheduledSlotMs(slotMs - 60_000, schedule);
      const inWindow = now - slotMs >= 0 && now - slotMs < DEFAULT_STORAGE_SCAN_WINDOW_MS;
      const isInitial = p => scanned.get(p.repository_id)?.generation !== p.generation;
      const isPeriodicDue = (p, allowBusy) => {
        const prior = scanned.get(p.repository_id);
        if (!prior || prior.generation !== p.generation) return false;
        const scannedAt = prior.scanned_at.getTime();
        if (!Number.isFinite(scannedAt) || scannedAt <= 0) return true;
        if (this.scanIntervalMs) return now - scannedAt >= (allowBusy ? this.scanIntervalMs * 2 : this.scanIntervalMs);
        if (!inWindow) return false;
        return allowBusy ? scannedAt < prevSlotMs : scannedAt < slotMs;
      };
      const due = candidates.find(p => p.state === 'ready' && isInitial(p))
        ?? candidates.find(p => p.state === 'busy' && isInitial(p))
        ?? candidates.find(p => p.state === 'ready' && isPeriodicDue(p, false))
        ?? candidates.find(p => p.state === 'busy' && isPeriodicDue(p, true));
      if (!due) return;
      const repo = due.repository_id, generation = due.generation, recordedAt = new Date(now);
      this.scanning = repo;
      let result;
      try {
        const answer = await this.docker.runner(this.names(repo, generation).container, { operation_id: randomId(), type: 'storage_scan' }, 0);
        // A failed scan is retried at the next daily slot, like a successful one, rather than every few seconds.
        result = answer?.ok ? answer.result : { scanned_at: recordedAt.toISOString(), error: answer?.error || 'storage_scan_failed' };
        if (!answer?.ok) logFailure(`project ${repo} storage scan failed`, answer?.error || 'no detail');
      } catch (error) {
        logFailure(`project ${repo} storage scan failed`, error);
        result = { error: error instanceof ManagerError ? error.message : 'storage_scan_failed' };
      }
      if (!this.scanInvalidated) await save(repo, generation, recordedAt, result);
    })().catch(error => logFailure('storage scan failed', error)).finally(() => { this.scanning = null; });
  }
  // What Docker keeps on the host (#671), read once per day in the configured local trigger window (default 04:00
  // Asia/Shanghai): the storage page shows it with what can be reclaimed, and this is the only place those numbers
  // come from. The read never runs on the request path, and a stopped socket or an answer past the 4 MB cap in
  // request() keeps the previous reading.
  //
  // Images and the build cache come from one quick /system/df (#671); the containers are asked for on their own (#680),
  // because Docker sizes a container's writable layer by walking it, and a host with a slow or stuck container must not
  // cost the other two rows their numbers. The volumes are a third read of their own (#968): most of them hold bytes the
  // storage table already counts as a database, a trajectory directory or a project computer, and the assistant HOME gets
  // a row of its own instead of sitting in "other".
  async readDockerUsage(now = Date.now()) {
    await this.loadScanState();
    const due = this.dockerUsageIntervalMs
      ? now - this.dockerUsageAt >= this.dockerUsageIntervalMs
      : isDailyScanDue(this.dockerUsageAt, now, this.getScanSchedule());
    if (!due) return;
    this.dockerUsageAt = now;
    try {
      // Keep the reader entry points overridable; polling state and persisted snapshots stay on Projects.
      const usage = await collectDockerUsage({ docker: this.docker,
        readContainers: () => this.readContainers(), readVolumes: () => this.readVolumes(), logFailure }, now);
      await writeSetting(this.db, 'docker_usage', usage);
    } catch (error) { logFailure('reading Docker disk usage failed', error); }
  }
  refreshFootprint(now = Date.now(), { force = false } = {}) {
    if (this.readingFootprint) return this.readingFootprint;
    this.readingFootprint = this.loadScanState().then(async () => {
      const lastAt = this.footprint?.measured_at ? Date.parse(this.footprint.measured_at) : 0;
      const due = force
        || (this.footprintIntervalMs
          ? !lastAt || now - lastAt >= this.footprintIntervalMs
          : isDailyScanDue(lastAt, now, this.getScanSchedule()));
      if (!due) return;
      const stamped = { ...await storageFootprint(null, managerLocations(this.data), this.data), measured_at: new Date(now).toISOString() };
      this.footprint = stamped;
      await writeSetting(this.db, 'storage_footprint', stamped).catch(error => logFailure('saving the storage footprint failed', error));
    }).finally(() => { this.readingFootprint = null; });
    return this.readingFootprint;
  }
  async readContainers() { return readDockerContainers(this.docker); }
  async readVolumes() { return readDockerVolumes(this.docker); }
  // The approved image, or a two-level precompiled image (global defaults + project overlay). Built via the serial
  // PrecompiledImageBuilder: apt runs via validated package names only, and setup_script ALWAYS runs as UID 10001.
  async resolveImage(repo, spec, { forceRebuild = false, deferBuild = false } = {}) {
    const approved = await this.docker.request('GET', `/images/${encodeURIComponent(this.image)}/json`);
    if (!approved?.Id) throw new ManagerError('approved_image_missing', 503);
    this.approvedImageId = approved.Id;
    const toolchain = approved.Config?.Labels?.['department.bot.toolchain'] || null;
    const [globalEnv, project] = await Promise.all([this.globalEnvironmentDefaults(), this.get(repo)]), own = ownOf(project);
    const projectSpec = { packages: normalizePackages(own.packages || []), setup_script: own.setup_script || '', env: own.env || {} };
    const effectivePackages = normalizePackages([...globalEnv.packages, ...projectSpec.packages]);
    const hasSetup = !!(normalizeScript(globalEnv.setup_script) || normalizeScript(projectSpec.setup_script));
    if (!effectivePackages.length && !hasSetup) {
      await this.serial('build:' + repo, () => this.db.sql`UPDATE projects SET build = ${json({ state: 'none', toolchain, packages: [], can_cancel: false })}::text::jsonb, setup = NULL WHERE repository_id = ${repo}`);
      return approved;
    }
    const record = value => this.recordBuild(repo, { toolchain, packages: effectivePackages, ...value });
    if (deferBuild && !forceRebuild) {
      const cached = await this.images.checkLayeredCache({ approvedImage: approved, globalSpec: globalEnv, projectSpec, egress: spec.egress });
      if (cached.cached && cached.image) {
        const finished_at = new Date().toISOString();
        if (cached.image_key) void this.images.touchRow(cached.image_key, cached.image.Size ?? null);
        const existingOutput = await this.buildOutput(repo);
        record({
          image_key: cached.image_key, image_id: cached.image.Id, tag: cached.tag, phase: projectSpec.packages.length || normalizeScript(projectSpec.setup_script) ? 'project' : 'global',
          state: 'ready', queue_position: null, output: existingOutput, can_cancel: false, finished_at,
        });
        await this.recordPrecompiledSetup(repo, null, globalEnv.setup_script, projectSpec.setup_script, 'succeeded', finished_at, existingOutput);
        return cached.image;
      }
      // On startup recovery, do not block manager readiness on multi-minute image builds: start on a matching-base
      // previous image if one exists (ensuring runner/manager protocol compatibility), else the approved base image,
      // and enqueue the precompiled build asynchronously. Switching onto the newly built image happens strictly when
      // idle via `image_pending` + the control plane's claim-gated `refresh`.
      const generation = project?.generation;
      const previousRef = generation ? (await this.db.sql`SELECT image FROM resources WHERE repository_id = ${repo} AND generation = ${generation}`)[0]?.image : null;
      const previousImage = previousRef && previousRef !== approved.Id
        ? await this.docker.request('GET', `/images/${encodeURIComponent(previousRef)}/json`).catch(() => null)
        : null;
      const previousMatchesBase = !!previousImage?.Id && previousImage.Config?.Labels?.['department.bot.base_image_id'] === approved.Id;
      this.startProjectBuild(repo, {
        approvedImage: approved, toolchain, globalSpec: globalEnv, nextOwn: own, nextSpec: spec,
        requestedKeys: [], forceRebuild: false, commitSpec: false,
      });
      return previousMatchesBase ? previousImage : approved;
    }
    const handle = this.images.startLayered({
      approvedImage: approved,
      globalSpec: globalEnv,
      projectSpec,
      resources: { cpus: spec.cpus, memory_mb: spec.memory_mb },
      egress: spec.egress,
      forceRebuild,
      onProgress: snapshot => record(snapshot),
    });
    try {
      const result = await handle.promise;
      const finished_at = new Date().toISOString();
      if (spec.egress === globalEnv.egress && result.globalImage?.Id && result.globalImage.Id !== approved.Id && (globalEnv.packages.length || normalizeScript(globalEnv.setup_script))) {
        const cachedGlobal = await this.images.findCachedLayer({ fromImageId: approved.Id, packages: globalEnv.packages, setupScript: globalEnv.setup_script, env: globalEnv.env, egress: globalEnv.egress });
        if (cachedGlobal.tag) await this.setCurrentGlobalImage({ id: result.globalImage.Id, tag: cachedGlobal.tag, image_key: cachedGlobal.imageKey, base_image_id: approved.Id, finished_at });
      }
      const existingOutput = await this.buildOutput(repo);
      record({
        build_id: handle.build_id, image_key: result.image_key, tag: result.tag, phase: projectSpec.packages.length || normalizeScript(projectSpec.setup_script) ? 'project' : 'global',
        state: 'ready', queue_position: null, output: result.output ? result.output.slice(-16000) : existingOutput, can_cancel: false, finished_at,
      });
      await this.recordPrecompiledSetup(repo, null, globalEnv.setup_script, projectSpec.setup_script, 'succeeded', finished_at, result.output);
      return result.image;
    } catch (error) {
      const finished_at = new Date().toISOString();
      const cancelled = !!error?.cancelled;
      record({
        build_id: handle.build_id, state: cancelled ? 'cancelled' : 'failed', queue_position: null,
        output: (error?.output || null)?.slice(-16000) ?? null, can_cancel: false, finished_at,
      });
      if (hasSetup) await this.recordPrecompiledSetup(repo, null, globalEnv.setup_script, projectSpec.setup_script, cancelled ? 'cancelled' : 'failed', finished_at, error?.output || null).catch(() => {});
      throw error;
    }
  }
  /** The output the project's last build left, after the build states saved before. */
  async buildOutput(repo) { await this.written('build:' + repo); return (await this.get(repo))?.build?.output || null; }
  /** Saves the setup result after the build states saved before it; generation null means the project's current one. */
  recordPrecompiledSetup(repo, generation, globalScript, projectScript, state, finishedAt, output = null) {
    const combined = [normalizeScript(globalScript), normalizeScript(projectScript)].filter(Boolean).join('\n---\n');
    if (!combined) return this.serial('build:' + repo, () => this.db.sql`UPDATE projects SET setup = NULL WHERE repository_id = ${repo}`);
    return this.serial('build:' + repo, async () => {
      const setup = {
        mode: 'precompiled', generation: generation ?? (await this.get(repo))?.generation ?? 1, hash: digest(combined), state,
        exit_code: state === 'succeeded' ? 0 : null, timed_out: false,
        error: state === 'cancelled' ? 'image_build_cancelled' : state === 'failed' ? 'image_build_failed' : null,
        output: output ? String(output).slice(-8000) : null, finished_at: finishedAt,
      };
      await this.db.sql`UPDATE projects SET setup = ${json(setup)}::text::jsonb WHERE repository_id = ${repo}`;
    });
  }
  startProjectBuild(repo, { approvedImage, toolchain, globalSpec, nextOwn, nextSpec, requestedKeys = [], forceRebuild, commitSpec = true }) {
    const deferred = !commitSpec;
    const deferredMark = deferred ? { deferred: true } : {};
    const existing = this.projectBuildJobs.get(repo);
    if (existing) {
      existing.superseded = true;
      existing.handle.cancel();
      this.projectBuildJobs.delete(repo);
    }
    const projectSpec = { packages: normalizePackages(nextOwn.packages || []), setup_script: nextOwn.setup_script || '', env: nextOwn.env || {} };
    const effectivePackages = normalizePackages([...globalSpec.packages, ...projectSpec.packages]);
    const hasSetup = !!(normalizeScript(globalSpec.setup_script) || normalizeScript(projectSpec.setup_script));
    const job = { handle: null, state: null, superseded: false, promise: null, applyPromise: null };
    const recordBuild = value => this.recordBuild(repo, value);
    const handle = this.images.startLayered({
      approvedImage,
      globalSpec,
      projectSpec,
      resources: { cpus: nextSpec.cpus, memory_mb: nextSpec.memory_mb },
      egress: nextSpec.egress,
      forceRebuild,
      onProgress: snapshot => {
        if (job.superseded) return;
        job.state = { ...snapshot, ...deferredMark, toolchain, packages: effectivePackages };
        recordBuild(job.state);
      },
    });
    job.handle = handle;
    if (!job.state) {
      job.state = {
        build_id: handle.build_id, image_key: null, tag: null, phase: projectSpec.packages.length || normalizeScript(projectSpec.setup_script) ? 'project' : 'global',
        state: 'queued', queue_position: null, started_at: null, updated_at: new Date().toISOString(), finished_at: null,
        output: null, can_cancel: true, ...deferredMark, toolchain, packages: effectivePackages,
      };
      recordBuild(job.state);
    }
    this.projectBuildJobs.set(repo, job);
    job.promise = handle.promise.then(async result => {
      if (job.superseded) return result;
      const finished_at = new Date().toISOString();
      if (nextSpec.egress === globalSpec.egress && result.globalImage?.Id && result.globalImage.Id !== approvedImage.Id && (globalSpec.packages.length || normalizeScript(globalSpec.setup_script))) {
        const cachedGlobal = await this.images.findCachedLayer({ fromImageId: approvedImage.Id, packages: globalSpec.packages, setupScript: globalSpec.setup_script, env: globalSpec.env, egress: globalSpec.egress });
        if (cachedGlobal.tag) await this.setCurrentGlobalImage({ id: result.globalImage.Id, tag: cachedGlobal.tag, image_key: cachedGlobal.imageKey, base_image_id: approvedImage.Id, finished_at });
      }
      const finalBuild = {
        build_id: handle.build_id, image_key: result.image_key, image_id: result.image.Id, tag: result.tag,
        phase: projectSpec.packages.length || normalizeScript(projectSpec.setup_script) ? 'project' : 'global',
        state: 'ready', queue_position: null, ...deferredMark, toolchain, packages: effectivePackages,
        output: result.output ? result.output.slice(-16000) : (job.state?.output || null),
        can_cancel: false, started_at: job.state?.started_at || finished_at, updated_at: finished_at, finished_at,
      };
      job.state = finalBuild;
      recordBuild(finalBuild);
      const apply = this.lock(repo, async () => {
        if (job.superseded) return;
        const current = await this.get(repo);
        if (!current || current.state === 'deleted') return;
        if (commitSpec) await this.saveSpec(repo, nextOwn, requestedKeys);
        await this.recordPrecompiledSetup(repo, current.generation, globalSpec.setup_script, projectSpec.setup_script, 'succeeded', finished_at, result.output);
        // Deferred recovery builds (!commitSpec) never interrupt running tasks by stopping the container directly:
        // describe() reports image_pending=true so the control plane switches cleanly via claim-gated idle refresh.
        if (!commitSpec) return;
        if (current.desired === 'ready' && current.state !== 'reset_failed') {
          this.background.delete(repo);
          await this.stopGeneration(repo, current.generation);
          await this.provision(repo);
        }
      }).catch(error => logFailure(`project ${repo} apply after precompiled build failed`, error));
      job.applyPromise = apply;
      await apply;
      if (this.projectBuildJobs.get(repo) === job) this.projectBuildJobs.delete(repo);
      return result;
    }, error => {
      if (job.superseded) return null;
      const finished_at = new Date().toISOString();
      const cancelled = !!error?.cancelled;
      const finalBuild = {
        build_id: handle.build_id, image_key: job.state?.image_key ?? null, tag: job.state?.tag ?? null,
        phase: job.state?.phase ?? 'project', state: cancelled ? 'cancelled' : 'failed', queue_position: null,
        ...deferredMark, toolchain, packages: effectivePackages,
        output: (error?.output || job.state?.output || null)?.slice(-16000) ?? null,
        can_cancel: false, started_at: job.state?.started_at || null, updated_at: finished_at, finished_at,
      };
      job.state = finalBuild;
      recordBuild(finalBuild);
      if (hasSetup) void this.recordPrecompiledSetup(repo, null, globalSpec.setup_script, projectSpec.setup_script, cancelled ? 'cancelled' : 'failed', finished_at, finalBuild.output);
      if (this.projectBuildJobs.get(repo) === job) this.projectBuildJobs.delete(repo);
      return null;
    });
    return job;
  }
  /** Saves the values a project set itself and the keys its last configure named. */
  saveSpec(repo, own, keys) {
    return this.db.sql`UPDATE projects SET spec = ${json(own)}::text::jsonb, spec_revision = spec_revision + 1, configured_keys = ${json(keys)}::text::jsonb WHERE repository_id = ${repo}`;
  }
  async cancelBuild(repo) {
    this.validate(repo);
    if (!await this.get(repo)) throw new ManagerError('project_not_registered', 404);
    const job = this.projectBuildJobs.get(repo);
    if (!job) return { cancelled: false, environment: await this.describe(repo) };
    const cancelled = job.handle.cancel();
    return { cancelled, environment: await this.describe(repo) };
  }
  async waitForBuild(repo) {
    const job = this.projectBuildJobs.get(repo);
    if (job?.promise) await job.promise;
    if (job?.applyPromise) await job.applyPromise;
    return this.describe(repo);
  }
  // Live resource use; read-only and outside the project lock. Workspace size is sampled at most once a minute.
  async stats(repo) {
    this.validate(repo); const project = await this.get(repo); if (!project) throw new ManagerError('project_not_registered', 404);
    const container = await this.inspect(repo, project.generation, 'container');
    if (!container?.State.Running) return { running: false };
    const name = this.names(repo, project.generation).container, cached = this.usage.get(repo);
    let usage = cached && Date.now() - cached.at < 60000 ? cached.value : null;
    if (!usage) {
      const result = await this.docker.runner(name, { operation_id: randomId(), type: 'usage' }).catch(() => null);
      usage = result?.ok ? result.result : null; this.usage.set(repo, { at: Date.now(), value: usage });
    }
    return { running: true, ...(await this.docker.stats(name)), workspace_bytes: usage?.workspace_bytes ?? null, sampled_at: new Date().toISOString() };
  }
  /** The host's and every running platform container's resource counters, for the control plane's monitoring samples. */
  async metrics() {
    return collectResourceUsage({ docker: this.docker, deployment: this.deployment, projects: await this.list(), log: logFailure });
  }
  register(repo) {
    this.validate(repo);
    return this.lock(repo, async () => {
      const existing = await this.get(repo);
      // A project on its way out (`desired` deleted, whether the row still says deleted or failed) is not a running
      // project: connecting the repository again starts a new one, and the old notes must not be read by it.
      if (existing && existing.desired !== 'deleted') return existing;
      // A deletion that committed but could not remove its notes volume still owes that cleanup (#774).
      await this.reclaimStaleNotes(repo);
      this.projectStateVersion++;
      await this.db.transaction(async sql => {
        if (existing) {
          // The project was deleted but its row stayed: connecting the repository again starts a new project, not the old one.
          await sql`DELETE FROM resources WHERE repository_id = ${repo}`;
          await sql`DELETE FROM operations WHERE repository_id = ${repo}`;
          await sql`DELETE FROM projects WHERE repository_id = ${repo}`;
        }
        await sql`INSERT INTO projects (repository_id, generation, state, desired) VALUES (${repo}, 1, 'provisioning', 'ready')`;
      });
      try { return await this.provision(repo); }
      catch (error) { logFailure(`project ${repo} first provision failed`, error); await this.update(repo, 'failed', 'ready', error instanceof ManagerError ? error.message : 'provision_failed'); throw error; }
    });
  }
  // Stops leftover processes without restarting the container; falls back to a restart if any survive. With a workspace,
  // only that task's processes end (its waiting agent survives with keep_agent), so other tasks on the computer keep
  // running; without one, everything ends except init, the idle keeper and the runner itself. The caller holds a shared
  // slot, so the restart is queued to run alone rather than done here, under other tasks' calls.
  async reap(repo, generation, scope = {}) {
    const result = await this.docker.runner(this.names(repo, generation).container, { operation_id: randomId(), type: 'reap', ...scope }).catch(error => ({ ok: false, error }));
    if (result?.ok) return result.result;
    this.restartAlone(repo, generation, 'its leftover processes could not be ended', result?.error);
    return { restart_queued: true };
  }
  // Restarts a computer under the exclusive lock: it waits for the runner calls running now, and calls that arrive later
  // wait for it, so no call finds the container changed under it (which would stop the computer as failed). Processes of
  // the tasks on it end with the restart, so those tasks start again; the work volume and generation stay. A computer
  // has at most one restart queued, and one that has meanwhile been stopped, reset or reconfigured is left as it is.
  restartAlone(repo, generation, reason, cause) {
    if (this.restarting.has(repo)) return; this.restarting.add(repo);
    logFailure(`project ${repo} restart queued: ${reason}`, cause || 'no detail');
    void this.lock(repo, async () => {
      try {
        const project = await this.get(repo);
        if (project?.generation !== generation || project.desired !== 'ready' || !['ready', 'busy'].includes(project.state)) return;
        await this.update(repo, 'recovering', 'ready'); this.background.delete(repo);
        await this.stopAll(repo); await this.provision(repo);
      } catch (error) {
        // desired stays ready, so the control plane starts it again.
        logFailure(`project ${repo} restart failed`, error); await this.update(repo, 'failed', 'ready', error instanceof ManagerError ? error.message : 'recovery_failed').catch(() => {});
      }
    }).finally(() => this.restarting.delete(repo));
  }
  async output(repo, operation, offset) {
    this.validate(repo);
    if (!/^[a-f0-9]{48}$/.test(operation) || !Number.isSafeInteger(offset) || offset < 0) throw new ManagerError('invalid_operation', 400);
    const project = await this.get(repo); if (!project) throw new ManagerError('project_not_registered', 404);
    const container = await this.inspect(repo, project.generation, 'container');
    if (!container?.State.Running) return { data: '', offset, size: 0, state: 'unavailable' };
    // Read-only and outside the project lock, so it works while the command holds the lock.
    const result = await this.docker.runner(this.names(repo, project.generation).container, { operation_id: operation, type: 'tail', offset });
    if (!result.ok) throw new ManagerError('output_unavailable', 503);
    return result.result;
  }
  async _activeRunnerClient(repo, expectedGeneration = null) {
    this.validate(repo);
    const project = await this.get(repo);
    if (!project) throw new ManagerError('project_not_registered', 404);
    if (expectedGeneration !== null && project.generation !== expectedGeneration) throw new ManagerError('stale_generation');
    if (!['ready', 'busy'].includes(project.state)) throw new ManagerError('environment_not_ready');
    const container = await this.inspect(repo, project.generation, 'container');
    if (!container?.State.Running || container.State.StartedAt !== project.started_at) {
      this.restartAlone(repo, project.generation, 'its container stopped or restarted outside the manager');
      throw new ManagerError('recovery_required');
    }
    const name = this.names(repo, project.generation).container;
    const client = this.docker.runnerClient?.(name);
    if (!client) throw new ManagerError('runner_async_unsupported', 501);
    return { project, client };
  }
  async startCommand(repo, input) {
    if (!/^[a-f0-9]{48}$/.test(input?.operation_id || '') || !Number.isSafeInteger(input?.generation)) throw new ManagerError('invalid_operation', 400);
    validateCall(input.request);
    if (!commandTypes.includes(input.request.type)) throw new ManagerError('invalid_runner_request', 400);
    const { client } = await this._activeRunnerClient(repo, input.generation);
    const limit = input.request.timeout_ms == null ? null : Math.max(input.request.timeout_ms, 100);
    return client.startCommand({ ...input.request, timeout_ms: limit, operation_id: input.operation_id });
  }
  async commandStatus(repo, operation) {
    if (!/^[a-f0-9]{48}$/.test(operation || '')) throw new ManagerError('invalid_operation', 400);
    const { client } = await this._activeRunnerClient(repo);
    const status = await client.commandStatus(operation);
    if (!status) throw new ManagerError('operation_not_found', 404);
    return status;
  }
  async waitCommand(repo, operation, { offset = 0, timeoutMs = 25_000 } = {}) {
    if (!/^[a-f0-9]{48}$/.test(operation || '') || !Number.isSafeInteger(offset) || offset < 0) throw new ManagerError('invalid_operation', 400);
    const { client } = await this._activeRunnerClient(repo);
    const res = await client.waitCommand(operation, { offset, timeoutMs });
    if (res.status === 404) throw new ManagerError('operation_not_found', 404);
    if (res.status !== 200 || !res.body?.ok) throw new ManagerError('runner_failed', 503);
    return res.body;
  }
  async cancelCommand(repo, operation) {
    if (!/^[a-f0-9]{48}$/.test(operation || '')) throw new ManagerError('invalid_operation', 400);
    const { client } = await this._activeRunnerClient(repo);
    return client.cancelCommand(operation);
  }
  async executeHarnessPoll(repo, input) {
    const project = await this.get(repo);
    if (!project) throw new ManagerError('project_not_registered', 404);
    if (project.generation !== input.generation) throw new ManagerError('stale_generation');
    if (!['ready', 'busy'].includes(project.state)) throw new ManagerError('environment_not_ready');
    const container = await this.inspect(repo, project.generation, 'container');
    if (!container?.State.Running || container.State.StartedAt !== project.started_at) {
      this.restartAlone(repo, input.generation, 'its container stopped or restarted outside the manager');
      throw new ManagerError('recovery_required');
    }
    return this.docker.runner(this.names(repo, project.generation).container, { ...input.request, operation_id: input.operation_id }, 90000);
  }
  async operate(repo, action, input) {
    this.validate(repo);
    // A run's SSH (#1379) and secret (#1464) grants ride next to calls that start processes. They are not part of the
    // operation: never recorded, hashed or replayed, and they reach the computer only over the daemon's socket.
    let ssh = null;
    if (input && typeof input === 'object' && Object.hasOwn(input, 'ssh')) {
      const { ssh: grant, ...rest } = input;
      if (action !== 'execute' || ![...SSH_COMMAND_TYPES, ...SSH_AGENT_TYPES].includes(rest.request?.type)) throw new ManagerError('invalid_ssh_grant', 400);
      try { ssh = validSshGrant(grant); } catch { throw new ManagerError('invalid_ssh_grant', 400); }
      input = rest;
    }
    let secrets = null;
    if (input && typeof input === 'object' && Object.hasOwn(input, 'secrets')) {
      const { secrets: grant, ...rest } = input;
      if (action !== 'execute' || ![...SECRET_COMMAND_TYPES, ...SECRET_AGENT_TYPES].includes(rest.request?.type)) throw new ManagerError('invalid_secret_grant', 400);
      try { secrets = validSecretGrant(grant); } catch { throw new ManagerError('invalid_secret_grant', 400); }
      input = rest;
    }
    if (!['start', 'stop', 'reset', 'delete', 'execute', 'configure', 'refresh'].includes(action) || !/^[a-f0-9]{48}$/.test(input.operation_id || '') || !Number.isSafeInteger(input.generation)) throw new ManagerError('invalid_operation', 400);
    // An invalid spec or runner request is rejected before it is recorded, so it never touches the running computer.
    if (action === 'configure') validateSpec(input.request);
    if (action === 'execute') validateCall(input.request);
    if (action === 'delete' && input.request !== undefined && (!input.request || Object.keys(input.request).some(key => key !== 'delete_notes') || input.request.delete_notes !== true)) throw new ManagerError('invalid_operation', 400);
    // Read-only runner polling and liveness probes run outside the shared parallel slot (unless a lifecycle action holds
    // the exclusive lock) and skip ledger/trajectory fsyncs so active polling neither starves concurrent mailbox replies
    // nor bloats the manager database (#705, #1266).
    if (action === 'execute' && ['workspace_harness_poll', 'workspace_agent_poll', 'workspace_agent_live', 'workspace_agent_runtime'].includes(input.request.type)) {
      return this.gates.get(repo)?.exclusive ? this.lock(repo, () => this.executeHarnessPoll(repo, input), true) : this.executeHarnessPoll(repo, input);
    }
    // Running commands hold their slots; a new stop, reset or delete interrupts all of them by stopping the container.
    if (['stop', 'reset', 'delete'].includes(action) && this.running(repo)
      && !(await this.db.sql`SELECT 1 FROM operations WHERE id = ${input.operation_id}`).length
      && (await this.get(repo))?.generation === input.generation) await this.stopGeneration(repo, input.generation).catch(() => {});
    return this.lock(repo, async () => {
      const hash = digest(JSON.stringify(input)), id = input.operation_id;
      // A repeated call answers from the row it left; the same id sent twice at once records one row, and the later call
      // is answered from it like any repetition.
      const replay = async old => {
        if (old.repository_id !== repo || old.action !== action || old.input_sha256 !== hash) throw new ManagerError('operation_id_conflict');
        if (old.state !== 'completed') throw new ManagerError('operation_interrupted');
        // A recorded result that fails its hash is refused rather than run again; one removed after its retention
        // window (TrajectoryExpiry) is answered as expired, never with another result.
        try { return (await this.trajectories.read(old.result_ref)).data; } catch (error) {
          if (error?.code === 'trajectory_expired') throw new ManagerError('operation_result_expired', 410);
          logFailure(`operation ${id} result`, error); throw new ManagerError('operation_record_unreadable');
        }
      };
      const [old] = await this.db.sql`SELECT * FROM operations WHERE id = ${id}`;
      if (old) return replay(old);
      const project = await this.get(repo);
      if (!project) throw new ManagerError('project_not_registered', 404);
      if (project.generation !== input.generation) throw new ManagerError('stale_generation');
      // Other tasks' calls keep the computer busy; that alone never refuses a call.
      if (action === 'execute' && !['ready', 'busy'].includes(project.state)) throw new ManagerError('environment_not_ready');
      if (action === 'start' && project.state === 'reset_failed') throw new ManagerError('reset_required');
      // The input goes to the file of the project and task workspace first; the row keeps its header, hash and ref. The
      // file is indexed before the row names it, so the expiry never sees a ref without its file.
      const scope = Trajectories.scope(repo, action === 'execute' ? input.request.workspace_id : undefined);
      const inputRef = this.trajectories.append(scope, 'tool_call', id, sanitizeTrajectoryInput(input));
      await this.trajectories.indexed(inputRef);
      const [recorded] = await this.db.sql`INSERT INTO operations (id, repository_id, action, generation, input, state, input_ref, input_sha256)
        VALUES (${id}, ${repo}, ${action}, ${input.generation}, ${json(inputHeader(input))}::text::jsonb, 'running', ${inputRef}, ${hash})
        ON CONFLICT (id) DO NOTHING RETURNING id`;
      if (!recorded) return replay((await this.db.sql`SELECT * FROM operations WHERE id = ${id}`)[0]);
      const interrupt = () => this.db.sql`UPDATE operations SET state = 'interrupted' WHERE id = ${id} AND state = 'running'`;
      try {
        let result;
        if (action === 'configure') {
          // Only the project's own values are saved; a null resource is removed, so it follows the default again.
          const { rerun_setup: rerun, rebuild, ...requested } = input.request;
          const own = { ...ownOf(project), ...requested };
          for (const key of resourceKeys) if (own[key] === null) delete own[key];
          if (own.packages !== undefined) own.packages = normalizePackages(own.packages);
          const forceRebuild = rebuild === true || rerun === true;
          const [globalEnv, globalRes] = await Promise.all([this.globalEnvironmentDefaults(), this.resourceDefaults()]);
          const nextSpec = specOf(own, globalRes, globalEnv);
          const hostInfoForConfigure = await this.hostInfo();
          const hostCapForConfigure = hostInfoForConfigure?.memory_mb ? hostMemoryCap(hostInfoForConfigure.memory_mb) : (hostInfoForConfigure?.fallback_cap_mb ?? null);
          const hostCpusForConfigure = hostInfoForConfigure?.cpus ?? hostInfoForConfigure?.fallback_cpus ?? null;
          if (requested.cpus != null || requested.memory_mb != null || requested.tmp_mb != null) {
            if (hostCpusForConfigure !== null && requested.cpus != null && requested.cpus > hostCpusForConfigure) throw Object.assign(new ManagerError('cpus_exceed_host', 400), { untouched: true });
            if (hostCapForConfigure !== null && requested.memory_mb != null && requested.memory_mb > hostCapForConfigure) throw Object.assign(new ManagerError('memory_exceeds_host', 400), { untouched: true });
            const effectiveNextMemory = clampMemoryToHost(nextSpec.memory_mb, hostInfoForConfigure);
            if (requested.tmp_mb != null && requested.tmp_mb > effectiveNextMemory) throw Object.assign(new ManagerError('tmp_exceeds_memory', 400), { untouched: true });
          }
          nextSpec.memory_mb = clampMemoryToHost(nextSpec.memory_mb, hostInfoForConfigure);
          nextSpec.tmp_mb = Math.min(nextSpec.tmp_mb, nextSpec.memory_mb);
          const approved = await this.docker.request('GET', `/images/${encodeURIComponent(this.image)}/json`);
          if (!approved?.Id) throw new ManagerError('approved_image_missing', 503);
          const toolchain = approved.Config?.Labels?.['department.bot.toolchain'] || null;
          const projectOverlay = { packages: normalizePackages(own.packages || []), setup_script: own.setup_script || '', env: own.env || {} };
          const requestedKeys = Object.keys(requested);
          const cache = await this.images.checkLayeredCache({ approvedImage: approved, globalSpec: globalEnv, projectSpec: projectOverlay, egress: nextSpec.egress });
          const needsBuild = forceRebuild ? (nextSpec.packages.length > 0 || !!normalizeScript(globalEnv.setup_script) || !!normalizeScript(projectOverlay.setup_script)) : !cache.cached;
          if (!needsBuild) {
            const pendingJob = this.projectBuildJobs.get(repo);
            if (pendingJob) { pendingJob.superseded = true; pendingJob.handle.cancel(); this.projectBuildJobs.delete(repo); }
            await this.saveSpec(repo, own, requestedKeys);
            if (project.desired === 'ready' && project.state !== 'reset_failed') {
              this.background.delete(repo); await this.stopGeneration(repo, project.generation); await this.provision(repo);
            } else {
              const finished_at = new Date().toISOString();
              await this.recordBuild(repo, {
                state: cache.tag ? 'ready' : 'none', tag: cache.tag, image_key: cache.image_key, toolchain,
                packages: nextSpec.packages, can_cancel: false, finished_at,
              });
              await this.recordPrecompiledSetup(repo, project.generation, globalEnv.setup_script, projectOverlay.setup_script, 'succeeded', finished_at, null);
            }
          } else {
            // Asynchronous build outside the project lock: running container and tasks stay uninterrupted while
            // live progress streams and callers may cancel at any time.
            this.startProjectBuild(repo, { approvedImage: approved, toolchain, globalSpec: globalEnv, nextOwn: own, nextSpec, requestedKeys, forceRebuild });
          }
          result = await this.describe(repo);
        } else if (action === 'refresh') {
          // Applies the current spec, such as changed resource defaults, to a ready computer. provision replaces the container
          // only when it differs; the work volume and generation stay. The control plane sends it only while no task runs there.
          if (project.desired === 'ready' && project.state === 'ready') { this.background.delete(repo); await this.provision(repo); }
          result = await this.describe(repo);
        } else if (action === 'execute') {
          await this.settleBusy(repo);
          const container = await this.inspect(repo, project.generation, 'container');
          if (!container?.State.Running || container.State.StartedAt !== project.started_at) throw new ManagerError('recovery_required');
          const call = input.request, kept = this.kept(repo);
          if (call.type === 'reap') {
            // A task's release ends its own processes, kept background work included. The last task on the computer (idle)
            // clears every leftover process, so the next task starts on a clean computer — unless another shared call
            // (such as a concurrent board extension build) or another kept workspace is still active on this computer.
            const hasOtherActive = this.running(repo) > 1 || [...kept].some(ws => ws !== call.workspace_id);
            if (!call.workspace_id || (call.idle === true && !hasOtherActive)) { kept.clear(); result = { ok: true, result: await this.reap(repo, project.generation) }; }
            else { kept.delete(call.workspace_id); result = { ok: true, result: await this.reap(repo, project.generation, { workspace_id: call.workspace_id }) }; }
          } else {
            // Commands run until they end unless the caller sets its own timeout_ms; stop, reset or delete interrupts them.
            const limit = call.timeout_ms == null ? null : Math.max(call.timeout_ms, 100), command = commandTypes.includes(call.type);
            const request = command ? { ...call, timeout_ms: limit } : call,
              timeout = command ? (limit === null ? 0 : limit + 60000) : ['workspace_restore','workspace_snapshot','workspace_finalize','workspace_blob','workspace_checkout','workspace_advance','workspace_worktree_create','workspace_worktree_bind','workspace_import_commits','workspace_verify_merge','workspace_git_inspect','workspace_git_export_pack','git_import','tasks_remove','worktrees_remove'].includes(call.type) ? 0 : ['tasks_list','worktrees_list'].includes(call.type) ? 300000 : 90000;
            const containerName = this.names(repo, project.generation).container;
            if (ssh) await this.writeSshConfig(containerName, ssh.targets);
            result = await this.docker.runner(containerName, { ...request, operation_id: input.operation_id, ...(ssh ? { ssh } : {}), ...(secrets ? { secrets } : {}) }, timeout);
            if (['tasks_remove', 'worktrees_remove'].includes(call.type) && result.ok && result.result?.removed?.length) {
              // Exclude the pre-cleanup total until the next background check scans the volume.
              // A scan already in flight may have visited the deleted directories too.
              if (this.scanning === repo) this.scanInvalidated = true;
              await this.db.sql`DELETE FROM computer_storage WHERE repository_id = ${repo} AND generation = ${project.generation}`;
            }
            if (commandTypes.includes(call.type)) {
              if (call.type === 'workspace_command' && call.keep_background === true && result.ok) kept.add(call.workspace_id);
              // Processes that escaped a task command's process group end here, unless the task keeps background work; the
              // task's waiting agent and every other task's processes stay. A plain command clears the computer as before.
              else if (!call.workspace_id) await this.reap(repo, project.generation);
              else if (!kept.has(call.workspace_id)) await this.reap(repo, project.generation, { workspace_id: call.workspace_id, keep_agent: true });
            }
          }
        } else {
          // #774: re-enabling or resetting a project that still owes a notes purge reclaims the old notes first, so the new
          // generation cannot read them; a refusal here leaves the row as it was instead of starting on top of the residue.
          // The state is not part of the test (#783): the purge marker is what says the cleanup is still owed.
          if (['start', 'reset'].includes(action)) await this.reclaimStaleNotes(repo);
          await this.update(repo, action === 'reset' ? 'resetting' : 'recovering', action === 'stop' ? 'stopped' : action === 'delete' ? 'deleted' : 'ready');
          await this.stopAll(repo);
          if (action === 'reset') { this.projectStateVersion++; await this.db.sql`UPDATE projects SET generation = generation + 1 WHERE repository_id = ${repo}`; }
          if (action === 'start' || action === 'reset') result = await this.provision(repo);
          else {
            if (action === 'delete') {
              for (const { generation } of await this.db.sql`SELECT generation FROM resources WHERE repository_id = ${repo} ORDER BY generation`) {
                const cname = this.names(repo, generation).container;
                if (await this.inspect(repo, generation, 'container')) await this.docker.request('DELETE', `/containers/${cname}`);
                await this.cleanupRunnerSocket(cname);
                if (await this.inspect(repo, generation, 'network')) await this.docker.request('DELETE', `/networks/${this.names(repo, generation).network}`);
              }
              // Deleting just a computer keeps project notes; only the project-removal flow requests their deletion.
              if (input.request?.delete_notes) {
                try {
                  await this.purgeNotesVolume(repo, { clearOrphanProject: false });
                } catch (error) {
                  // The deletion is committed; the volume it could not remove is owed a purge, which the next enable, a
                  // notes read of the still-deleted project, or the sweep performs (#774).
                  await this.db.sql`UPDATE projects SET notes_purge = true WHERE repository_id = ${repo}`;
                  throw error;
                }
              }
            }
            const state = action === 'stop' && project.state === 'reset_failed' ? 'reset_failed' : action === 'stop' ? 'stopped' : 'deleted';
            await this.update(repo, state, action === 'stop' ? 'stopped' : 'deleted', state === 'reset_failed' ? project.error : null); result = await this.get(repo);
          }
        }
        // A repeated call replays this result: it is on disk before the row points to it.
        const trajectoryResult = action === 'execute' ? sanitizeTrajectoryResult(input.request.type, result) : result;
        const resultRef = this.trajectories.append(scope, 'tool_result', id, trajectoryResult);
        await this.trajectories.sync(resultRef);
        await this.db.sql`UPDATE operations SET state = 'completed', result_ref = ${resultRef} WHERE id = ${id}`;
        // A task's release ends its workspace's calls: its file is complete.
        if (action === 'execute' && input.request.type === 'reap' && input.request.workspace_id) this.trajectories.close(scope.key);
        return result;
      } catch (error) {
        if (error?.untouched) { await interrupt(); throw error; }
        // The container stopped or restarted on its own before this call ran anything in it: the call fails, so its task
        // starts again, and the computer is brought back alone instead of being stopped as failed.
        if (error?.message === 'recovery_required') {
          await interrupt();
          this.restartAlone(repo, input.generation, 'its container stopped or restarted outside the manager'); throw error;
        }
        // A task's failed runner call ends that task's processes; when that works, the computer and the other tasks on it
        // keep running. When they cannot be ended, the computer is restarted alone, which ends them too: this call holds a
        // shared slot, and stopping the computer here would fail the other tasks' calls running beside it.
        const workspace = action === 'execute' ? input.request.workspace_id : undefined, current = await this.get(repo);
        if (workspace && current?.generation === input.generation && ['ready', 'busy'].includes(current.state)) {
          const reaped = await this.docker.runner(this.names(repo, input.generation).container, { operation_id: randomId(), type: 'reap', workspace_id: workspace }).catch(() => null);
          this.kept(repo).delete(workspace); await interrupt();
          if (!reaped?.ok) this.restartAlone(repo, input.generation, `a failed ${input.request.type} left processes that could not be ended`, error);
          throw error;
        }
        // Listing or removing task directories starts no project process, and a removal that goes on after a lost answer
        // deletes only what it was sent: the call fails, and the computer and the tasks on it keep running.
        if (action === 'execute' && isCleanupCall(input.request.type)) {
          logFailure(`project ${repo} ${input.request.type} failed`, error);
          await interrupt(); throw error;
        }
        if(action==='execute'&&!workspace&&current?.generation===input.generation&&['ready','busy'].includes(current.state)){
          const container=this.names(repo,input.generation).container;
          const reaped=await this.docker.runner(container,{operation_id:randomId(),type:'reap_operation',target_operation_id:input.operation_id},10000).catch(()=>null);
          const health=await this.docker.runner(container,{operation_id:randomId(),type:'health'},10000).catch(()=>null);
          if(reaped?.ok&&health?.ok&&health.result?.ready){
            logFailure(`project ${repo} ${input.request.type} failed, operation ended and runner healthy`,error);
            await interrupt();throw error;
          }
          logFailure(`project ${repo} operation recovery failed (${!reaped?.ok?'operation cleanup failed':'runner health check failed'})`,error);
        }
        // A failed lifecycle action or a runner that cannot be recovered still stops the computer.
        logFailure(`project ${repo} ${action === 'execute' ? input.request.type : action} failed, computer stopped`, error);
        try { await this.stopAll(repo); } catch {}
        // A deletion that only failed to remove the notes volume stays deleted: the rows and the computer are gone, and the
        // leftover volume is what #774's reclaim and sweep clean up (#758 already reports it instead of failing the call).
        // A re-enable that failed before it changed the row (the residue could not be cleared) stays deleted for the same
        // reason: turning it 'failed' would make the next notes read mistake the residue for a live project's notes.
        const staysDeleted = action === 'delete' || (await this.get(repo))?.state === 'deleted';
        await this.update(repo, staysDeleted ? 'deleted' : action === 'reset' ? 'reset_failed' : 'failed',
          staysDeleted ? 'deleted' : 'stopped', error instanceof ManagerError ? error.message : 'operation_failed');
        await interrupt();
        throw error;
      }
    }, action === 'execute');
  }
  async recover() {
    const interrupted = await this.reconcileInterruptedBuilds();
    await this.cleanupOrphanedInstallers().catch(error => logFailure('cleaning orphaned ACP installer containers failed', error));
    await this.reconcileGlobalImage().catch(error => logFailure('reconciling global precompiled image on start failed', error));
    for (const row of await this.list()) await this.lock(row.repository_id, async () => {
      // The calls the previous process left running end here; RETURNING reads them in the same statement.
      const pending = await this.db.sql`UPDATE operations SET state = 'interrupted' WHERE repository_id = ${row.repository_id} AND state = 'running' RETURNING action`;
      try {
        await this.stopAll(row.repository_id);
        if (pending.some(p => p.action === 'reset')) { await this.update(row.repository_id, 'reset_failed', 'stopped', 'reset_interrupted'); return; }
        if (row.state === 'reset_failed') return;
        if (row.desired === 'ready') {
          await this.update(row.repository_id, 'recovering', 'ready');
          await this.provision(row.repository_id, { deferBuild: true });
          // Preserve the interrupted-build notice when recovery reused a cached image (and did not enqueue a new build).
          if (interrupted.has(row.repository_id) && !this.projectBuildJobs.has(row.repository_id)) {
            await this.recordBuild(row.repository_id, interrupted.get(row.repository_id));
          }
        }
        else await this.update(row.repository_id, row.desired, row.desired, row.error);
      } catch (error) {
        logFailure(`project ${row.repository_id} recovery on start failed`, error);
        await this.update(row.repository_id, row.state === 'resetting' ? 'reset_failed' : 'failed', 'stopped', 'recovery_failed').catch(() => {});
      }
    });
  }
  async protectedImageRefs(assistantImages = []) {
    const protectedImageIds = new Set(), protectedTags = new Set();
    const globalImg = await this.currentGlobalImage();
    if (globalImg?.id) protectedImageIds.add(globalImg.id);
    if (globalImg?.tag) protectedTags.add(globalImg.tag);
    for (const row of await this.db.sql`SELECT r.image FROM resources r JOIN projects p ON p.repository_id = r.repository_id AND p.generation = r.generation WHERE p.state <> 'deleted'`) {
      if (row.image) protectedImageIds.add(row.image);
    }
    for (const ref of assistantImages || []) {
      if (!ref) continue;
      if (String(ref).startsWith('sha256:')) protectedImageIds.add(ref);
      else protectedTags.add(ref);
    }
    return { protectedImageIds, protectedTags };
  }
  async listPrecompiledImages(assistantImages = []) {
    return this.images.listImages(await this.protectedImageRefs(assistantImages));
  }
  async prunePrecompiledImages(assistantImages = [], options = {}) {
    return this.images.prune({ ...await this.protectedImageRefs(assistantImages), ...options });
  }
  // Liveness check of idle computers only: one with runner calls in flight is skipped rather than queued behind them.
  async check(assistantImages = []) {
    const versionBefore = this.projectStateVersion;
    const [projects, resourceRows] = await Promise.all([
      this.list(),
      this.db.sql`SELECT repository_id, generation FROM resources`,
    ]);
    const registeredResources = new Set(resourceRows.map(row => `${row.repository_id}:${Number(row.generation)}`));
    for (const row of projects) if (['ready', 'busy'].includes(row.state)) this.prune(row.repository_id, row.generation);
    const track = work => {
      if (!work) return;
      const settled = work.catch(error => logFailure('background maintenance failed', error));
      this.pending.add(settled);
      void settled.finally(() => this.pending.delete(settled));
    };
    track(this.scanStorage(Date.now(), projects)); track(this.readDockerUsage()); track(this.refreshFootprint());
    track(this.reconcileGlobalImage());
    if (Date.now() - this.lastPruneAt >= 30 * 60_000) {
      this.lastPruneAt = Date.now();
      track(this.prunePrecompiledImages(assistantImages, { force: false }));
    }
    await Promise.all(projects.filter(p => p.state === 'ready' && !this.gates.has(p.repository_id)).map(row => this.lock(row.repository_id, async () => {
      const unchanged = this.projectStateVersion === versionBefore;
      const current = unchanged ? row : await this.get(row.repository_id);
      if (current?.state !== 'ready') return;
      try {
        const verified = unchanged && registeredResources.has(`${current.repository_id}:${Number(current.generation)}`);
        const container = await this.inspect(row.repository_id, current.generation, 'container', verified);
        if (!container?.State.Running || container.State.StartedAt !== current.started_at) {
          await this.update(row.repository_id, 'recovering', 'ready'); await this.stopAll(row.repository_id); await this.provision(row.repository_id);
        }
      } catch (error) {
        logFailure(`project ${row.repository_id} recovery after its container stopped failed`, error);
        await this.update(row.repository_id, 'failed', 'stopped', 'recovery_failed').catch(() => {});
      }
    })));
  }
  // The storage page's numbers from this manager: trajectory totals per project (kind 'open' sizes the files still being
  // written, one per running task; 'expired' counts the files removed after their window), the database's size, the disk
  // with its reserve and the expiry. trajectory_usage holds a few rows per project: nothing here scans the ledger.
  async reclaimStorage(input) {
    await this.setRetention(input);
    const result = await this.expiry.pass();
    await this.readingFootprint;
    this.footprint = null;
    await this.refreshFootprint(Date.now(), { force: true });
    return result;
  }
  async storage() {
    await this.loadScanState();
    const sql = this.db.sql;
    const [usage, openFiles, [{ bytes }], computers, docker, precompiledRows, workspaces, expiry] = await Promise.all([
      sql`SELECT repository_id, kind, count, bytes FROM trajectory_usage`,
      sql`SELECT repository_id, path FROM trajectory_files WHERE closed_at IS NULL`,
      sql`SELECT pg_database_size(current_database()) AS bytes`,
      // The last scan of each computer's work volume, and Docker's images, containers and build cache, as the background
      // work left them.
      sql`SELECT s.repository_id, s.generation, s.scanned_at, s.result FROM computer_storage s
        JOIN projects p ON p.repository_id = s.repository_id AND p.generation = s.generation WHERE p.state <> 'deleted'`,
      readSetting(this.db, 'docker_usage'),
      sql`SELECT image_key, state, size_bytes FROM precompiled_images`,
      sql`SELECT DISTINCT r.repository_id FROM resources r JOIN projects p ON p.repository_id = r.repository_id AND p.generation = r.generation WHERE p.state <> 'deleted'`,
      this.expiry.state(),
    ]);
    const open = new Map();
    for (const row of openFiles) {
      let size = 0; try { size = statSync(this.trajectories.root + '/' + row.path).size; } catch {}
      const entry = open.get(row.repository_id) ?? { repository_id: row.repository_id, kind: 'open', count: 0, bytes: 0 }; entry.count++; entry.bytes += size; open.set(row.repository_id, entry);
    }
    const ready = precompiledRows.filter(r => r.state === 'ready');
    const precompiled = {
      count: ready.length,
      total_bytes: ready.reduce((sum, r) => sum + (Number(r.size_bytes) || 0), 0),
      queue_length: this.images.queue.length,
      active_build: this.images.active ? { image_key: this.images.active.imageKey, tag: this.images.active.tag, kind: this.images.active.kind, started_at: this.images.active.startedAt } : null,
    };
    return { footprint: this.footprint ?? null, workspace_projects: workspaces.map(row => row.repository_id), usage: [...usage, ...open.values()], database: { bytes },
      disk: this.disk.check(), expiry, computers: computers.map(row => ({ ...row, scanned_at: row.scanned_at.toISOString() })), docker, precompiled_images: precompiled, scan_schedule: this.getScanSchedule() };
  }
  /**
   * Reads the saved schedule, the time of the last Docker usage reading and the last footprint once; the scans wait for
   * it. A failed read keeps the defaults and is tried again by the next caller.
   */
  loadScanState() {
    return this.scanState ??= Promise.all([readSetting(this.db, 'storage_scan_schedule'), readSetting(this.db, 'docker_usage'), readSetting(this.db, 'storage_footprint')])
      .then(([schedule, docker, footprint]) => {
        this._scanSchedule = normalizeStorageScanSchedule(schedule, defaultStorageScanSchedule());
        const readAt = docker?.read_at ? Date.parse(docker.read_at) : NaN;
        if (Number.isFinite(readAt) && readAt > this.dockerUsageAt) this.dockerUsageAt = readAt;
        if (!this.footprint && footprint && typeof footprint === 'object' && typeof footprint.measured_at === 'string' && Array.isArray(footprint.entries))
          this.footprint = footprint;
      }, error => { this.scanState = null; logFailure('reading the storage scan state failed', error); });
  }
  getScanSchedule() {
    return { ...this._scanSchedule };
  }
  async setScanSchedule(input) {
    await this.loadScanState();
    let parsed;
    try { parsed = parseStorageScanScheduleInput(input, this._scanSchedule); }
    catch (error) { throw new ManagerError(error?.code || 'invalid_storage_scan_schedule', 400); }
    await writeSetting(this.db, 'storage_scan_schedule', parsed);
    this._scanSchedule = parsed;
    return this.getScanSchedule();
  }
  /** Saves the expiry window in days (1–365); the next expiry pass uses it. */
  async setRetention(input) {
    if (!input || Object.keys(input).some(key => key !== 'payload_days') || !Number.isSafeInteger(input.payload_days) || input.payload_days < 1 || input.payload_days > 365)
      throw new ManagerError('invalid_retention', 400);
    await writeSetting(this.db, 'payload_retention', { days: input.payload_days });
    return this.expiry.state();
  }
  async cleanupOrphanedInstallers() {
    const filters = encodeURIComponent(JSON.stringify({ label: [`department.bot.deployment=${this.deployment}`, 'department.bot.kind=acp-installer'] }));
    const containers = await this.docker.request('GET', `/containers/json?all=true&filters=${filters}`).catch(() => []);
    for (const c of Array.isArray(containers) ? containers : []) {
      if (c?.Id) await this.docker.request('DELETE', `/containers/${encodeURIComponent(c.Id)}?force=true`).catch(() => {});
    }
  }
  /**
   * Runs Python/uv ACP product installation (e.g. WorkSwarm with sdist dependencies) in an ephemeral one-shot container
   * mounting ONLY the `agent-tools` volume (no `/keys`, `/data`, `/internal`, `/workspace`, or Docker socket) on the
   * isolated build egress network, so PEP 517 build scripts never execute inside the control-plane container (#1260).
   */
  async installAcpProduct(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ManagerError('invalid_input', 400);
    const allowedKeys = ['product', 'version', 'source_dir', 'uv_bin', 'offline'];
    if (Object.keys(input).some(k => !allowedKeys.includes(k))) throw new ManagerError('invalid_input', 400);
    const { product, version, source_dir: sourceDir, uv_bin: uvBin, offline = false } = input;
    if (typeof product !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(product)) throw new ManagerError('invalid_input', 400);
    if (typeof version !== 'string' || !/^[0-9][a-zA-Z0-9._+-]{0,63}$/.test(version)) throw new ManagerError('invalid_input', 400);
    if (typeof sourceDir !== 'string' || !sourceDir.startsWith('/opt/agent-tools/.staging/') || sourceDir.includes('..') || sourceDir.includes('\0')) {
      throw new ManagerError('invalid_input', 400);
    }
    if (typeof uvBin !== 'string' || !uvBin.startsWith('/opt/agent-tools/uv/') || uvBin.includes('..') || uvBin.includes('\0')) {
      throw new ManagerError('invalid_input', 400);
    }
    if (typeof offline !== 'boolean') throw new ManagerError('invalid_input', 400);
    const toolsVolume = await this.agentToolsVolume();
    if (!toolsVolume) throw new ManagerError('agent_tools_volume_missing', 503);
    const baseImage = await this.docker.request('GET', `/images/${encodeURIComponent(this.image)}/json`);
    if (!baseImage?.Id) throw new ManagerError('project_image_missing', 503);
    const networkMode = offline ? 'none' : await this.images.ensureBuildNetwork();
    const name = `dbot-${this.deployment}-acp-install-${randomId().slice(0, 12)}`;
    const cmd = [
      'node', '/opt/runner/acp-install-worker.mjs',
      '--root', '/opt/agent-tools',
      '--product', product,
      '--version', version,
      '--source-dir', sourceDir,
      '--uv-bin', uvBin,
      ...(offline ? ['--offline'] : []),
    ];
    await this.docker.request('POST', `/containers/create?name=${encodeURIComponent(name)}`, {
      Image: baseImage.Id,
      User: '10001:10001',
      WorkingDir: '/tmp',
      Cmd: cmd,
      Env: ['LANG=C.UTF-8', 'HOME=/tmp', 'TMPDIR=/tmp'],
      Labels: {
        'department.bot.deployment': this.deployment,
        'department.bot.kind': 'acp-installer',
        'department.bot.product': product,
      },
      HostConfig: {
        ReadonlyRootfs: true,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges:true'],
        Privileged: false,
        Memory: 4096 * mib,
        MemorySwap: 4096 * mib,
        NanoCpus: Math.round(2 * 1e9),
        PidsLimit: 512,
        NetworkMode: networkMode,
        Init: true,
        RestartPolicy: { Name: 'no' },
        Tmpfs: { '/tmp': `rw,exec,nosuid,nodev,size=${1024 * mib},mode=1777` },
        Mounts: [{ Type: 'volume', Source: toolsVolume, Target: '/opt/agent-tools', ReadOnly: false }],
      },
    });
    try {
      await this.docker.request('POST', `/containers/${encodeURIComponent(name)}/start`);
      const waited = await this.docker.request('POST', `/containers/${encodeURIComponent(name)}/wait`, undefined, false, 20 * 60_000);
      const code = Number(waited?.StatusCode ?? -1);
      if (code !== 0) {
        const rawLogs = await this.docker.request('GET', `/containers/${encodeURIComponent(name)}/logs?stdout=true&stderr=true&tail=40`, undefined, true, 10_000).catch(() => Buffer.alloc(0));
        const text = Buffer.isBuffer(rawLogs) ? rawLogs.toString('utf8').replace(/[\x00-\x08\x0e-\x1f]/g, '').trim().slice(-600) : '';
        throw Object.assign(new ManagerError('acp_install_failed', 502), { detail: `exit=${code}${text ? ': ' + text : ''}` });
      }
      return { ok: true, product, version };
    } finally {
      await this.docker.request('DELETE', `/containers/${encodeURIComponent(name)}?force=true`).catch(() => {});
    }
  }
  /** Inspects, writes, or deletes allowlisted CLI config files under `/workspace/home` without returning or logging file content. */
  async cliConfig(repo, method, input = {}) {
    const project = await this.get(repo);
    if (!project || !['ready', 'busy'].includes(project.state)) {
      if (method === 'GET') {
        return { available: false, reason: 'computer_not_ready', clis: { claude_code: { configured: false, files: {} }, codex: { configured: false, files: {} } } };
      }
      throw new ManagerError('environment_not_ready', 409);
    }
    const container = this.names(repo, project.generation).container;
    if (method === 'GET') {
      const answer = await this.docker.runner(container, { operation_id: randomId(), type: 'cli_config_status' }, 15_000);
      if (!answer?.ok) throw new ManagerError(answer?.error || 'cli_config_failed', 503);
      return { available: true, reason: null, clis: answer.result };
    }
    if (method === 'PUT') {
      if (!input || Object.keys(input).some(k => !['cli', 'file', 'content'].includes(k)) ||
          typeof input.cli !== 'string' || typeof input.file !== 'string' || typeof input.content !== 'string') {
        throw new ManagerError('invalid_input', 400);
      }
      if (!input.content.trim() || input.content.includes('\0') || Buffer.byteLength(input.content, 'utf8') > MAX_CLI_CONFIG_BYTES) {
        throw new ManagerError('invalid_cli_config_content', 400);
      }
      // Pass config content via exec Env (base64) instead of Cmd argv so credentials never appear in container process
      // cmdlines and JSON escaping cannot blow past the 64 KiB runner request limit (#1260).
      const contentB64 = Buffer.from(input.content, 'utf8').toString('base64');
      const answer = await this.docker.runner(
        container,
        { operation_id: randomId(), type: 'cli_config_write', cli: input.cli, file: input.file },
        15_000,
        [`BOT_CLI_CONFIG_B64=${contentB64}`],
      );
      if (!answer?.ok) throw new ManagerError(answer?.error || 'cli_config_failed', answer?.error?.startsWith('invalid_') ? 400 : 409);
      return answer.result;
    }
    if (method === 'DELETE') {
      if (!input || Object.keys(input).some(k => !['cli', 'file'].includes(k)) ||
          typeof input.cli !== 'string' || typeof input.file !== 'string') {
        throw new ManagerError('invalid_input', 400);
      }
      const answer = await this.docker.runner(container, { operation_id: randomId(), type: 'cli_config_delete', cli: input.cli, file: input.file }, 15_000);
      if (!answer?.ok) throw new ManagerError(answer?.error || 'cli_config_failed', answer?.error?.startsWith('invalid_') ? 400 : 409);
      return answer.result;
    }
    throw new ManagerError('method_not_allowed', 405);
  }
  async shutdown() {
    await this.images.shutdown();
    // The database stays open: its owner (main.mjs, the compute driver) closes it once this returns.
    await this.expiry.stop();
    await Promise.allSettled([...this.pending, this.readingFootprint, this.reconcilingGlobal]);
    for (const row of await this.list()) await this.stopAll(row.repository_id);
    this.trajectories.closeAll(); await this.trajectories.settle(); await Promise.all([...this.chains.values()]);
  }
}
