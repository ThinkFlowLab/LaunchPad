import { createHash, randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { ManagerError } from './docker.mjs';
import { CONSERVATIVE_FALLBACK_CPUS, CONSERVATIVE_FALLBACK_MEMORY_MB, clampMemoryToHost, hostMemoryCap, resourceBounds, validResource } from './computer-resources.mjs';
import { logFailure, validateCall as validateProjectCall } from './projects.mjs';
import { readSetting, updateSetting } from './settings.mjs';
import { SSH_AGENT_TYPES, SSH_COMMAND_TYPES, validSshGrant } from '../runner/ssh-config.mjs';
import { SECRET_AGENT_TYPES, SECRET_COMMAND_TYPES, validSecretGrant } from '../runner/secret-config.mjs';

/**
 * Assistant computers (#457, #1491): one short-lived container per conversation owner (a group, or a person's private
 * chats and console conversations), created by the trusted manager beside the other containers. The control plane
 * decides the owner, its authorization fence and its HOME generation; the model never names a container, volume or path.
 *
 * Lifecycle of an owner's lease, in memory only (a manager restart removes every assistant container):
 * - acquire: multiple concurrent turns of the same owner share one container (tracked in lease.holders, up to
 *   maxHoldersPerOwner) as long as fence, HOME generation, HOME mode, harness and exclusive requirements are compatible;
 *   an idle container is reused when all config (resources, image, env, project_tools, egress, lifetime) still matches.
 *   While active holders exist, non-security incompatibilities (HOME generation, HOME mode, harness upgrade, exclusive
 *   overlap, or tainted pending cleanup) never discard the running container and instead queue the newcomer
 *   (`owner_incompatible` / `owner_exclusive`); a changed authorization `fence` is the sole documented security
 *   exception that replaces the container immediately;
 * - renew: the control plane renews each active turn's holder while it runs (model thinking included); an in-flight
 *   operation counts as use too. An individual holder that stops renewing is evicted via scoped reap; if all holders
 *   are abandoned the container is removed;
 * - release: when other holders remain active, only the departing turn's unshared workspace_ids are reaped and SSH
 *   config is narrowed to the remaining holders' union; if a scoped cleanup fails while sibling holders remain live,
 *   only the departing holder is detached and the lease is marked tainted (`needsDiscardOnIdle`) so the container is
 *   discarded fail-closed once the last active holder finishes (never killing live siblings mid-turn). When the last
 *   holder releases cleanly, all container processes are reaped, the journal and SSH config are cleared, and the idle
 *   timer starts;
 * - idle for idle_minutes, idle past max_lifetime, a changed fence or an explicit removal: removed at once (SIGKILL).
 * Capacity is max_containers: an idle container used longest ago gives way, otherwise new owners wait in arrival order.
 *
 * Hardening: uid 10001, read-only root, every capability dropped, no-new-privileges, init,
 * isolated network (configurable egress, default enabled on a dedicated ICC-disabled bridge network isolated from the
 * control network; when egress is disabled, no network at all), private IPC, CPU/memory (no swap)/PID limits, ephemeral
 * disk-backed Docker volumes for /workspace and /tmp (decoupled from cgroup memory and deleted with the container), Docker's default runtime.
 * The only persistent mount is the owner's current HOME generation, a subpath of the shared HOME volume, never its parent.
 */
const mib = 1024 * 1024, ownerPattern = /^[a-f0-9]{32}$/, idPattern = /^[a-f0-9]{48}$/, turnPattern = /^[A-Za-z0-9_-]{1,64}$/;
export const assistantHome = '/home/assistant';
// Maximum concurrent turns sharing a single owner's assistant computer container (#1491).
export const maxHoldersPerOwner = 8;
// Timers, capacity, and ephemeral disk-backed /workspace & /tmp soft limits belong to assistant computers;
// baseline CPU, memory, PIDs, egress, precompiled image and global env are inherited from global `computer_defaults` (#1555).
// /workspace and /tmp are ephemeral disk-backed Docker volumes so large checkouts and builds (default 20 GiB)
// do not consume the container's 16 GiB RAM limit (#1279).
// An idle computer stays half an hour (#1254): a harness turn (Pi, Codex, Claude Code) needs one every turn, and an idle
// container costs a few MiB; when capacity is full the one used longest ago still gives way.
export const assistantOwnDefaults = { idle_minutes: 30, max_containers: 20, max_lifetime_minutes: 240, tmp_mb: 20480, workspace_mb: 20480 };
export const assistantBaselineDefaults = { cpus: 2, memory_mb: 16384, pids: 1024, egress: true };
export const assistantDefaults = { ...assistantOwnDefaults, ...assistantBaselineDefaults };
export const assistantOwnKeys = Object.keys(assistantOwnDefaults);
export const assistantSharedKeys = Object.keys(assistantBaselineDefaults);
const timerBounds = { idle_minutes: [1, 120], max_containers: [1, 500], max_lifetime_minutes: [10, 7 * 24 * 60] };
const scratchBounds = { tmp_mb: resourceBounds.tmp_mb, workspace_mb: resourceBounds.tmp_mb }, scratchKeys = Object.keys(scratchBounds);
const sizeBounds = { ...resourceBounds, workspace_mb: resourceBounds.tmp_mb }, resourceKeys = Object.keys(sizeBounds);
const bounds = { ...timerBounds, ...sizeBounds };
const resourcesOf = settings => Object.fromEntries(resourceKeys.map(key => [key, settings[key]]));
// A busy lease whose turn stopped renewing for this long (and runs nothing) is abandoned. The control plane renews every 30 s.
export const abandonAfterMs = 120_000;
// A waiting owner keeps its place while it asks again within this time; the control plane retries every 2 s.
const ticketMs = 15_000;
// Runner operations an assistant computer accepts: a shell command in /workspace (or a session subdir), file access
// below HOME, /workspace and /tmp, and control-plane staged repository archive extraction into /workspace or /tmp.
const types = ['command', 'assistant_list', 'assistant_read', 'assistant_write', 'assistant_delete', 'assistant_archive_stage', 'assistant_archive_extract', 'assistant_archive_pack', 'assistant_archive_read', 'assistant_archive_cleanup'];
const keys = {
  command: ['command', 'timeout_ms', 'keep_background', 'workspace_id', 'cwd'],
  assistant_list: ['path', 'recursive'],
  assistant_read: ['path', 'offset', 'limit'],
  assistant_write: ['path', 'base64', 'offset'],
  assistant_delete: ['path'],
  assistant_archive_stage: ['stage_id', 'base64', 'offset'],
  assistant_archive_extract: ['stage_id', 'destination', 'overwrite'],
  assistant_archive_pack: ['pack_id', 'path', 'max_bytes'],
  assistant_archive_read: ['pack_id', 'offset', 'limit'],
  assistant_archive_cleanup: ['pack_id'],
};

function validCommandCwd(value) {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0') || value.includes('\\')) return false;
  if (value === '/workspace') return true;
  if (!value.startsWith('/workspace/')) return false;
  const segments = value.slice('/workspace/'.length).split('/');
  return segments.length > 0 && segments.every(seg => seg && seg !== '.' && seg !== '..' && seg !== '.runner-journal' && seg !== '.bot-bg');
}

function defaultHolderWorkspaceId(owner, turn) {
  return createHash('sha256').update(`assistant-holder:${owner}:${turn}`).digest('hex').slice(0, 48);
}

function makeHolder(turn, workspaceId, now, harness, exclusive = false) {
  return { turn, workspace_id: workspaceId, workspace_ids: new Set([workspaceId]), renewed: now, inflight: 0, harness, exclusive, sshTargets: [] };
}

function validateCall(call, harness = false) {
  if(harness&&(call?.type==='workspace_init'||call?.type==='reap'||call?.type==='tasks_remove'||call?.type?.startsWith('workspace_agent_')||call?.type?.startsWith('workspace_harness_'))){validateProjectCall(call);return;}
  if (!call || typeof call !== 'object' || !types.includes(call.type) || Object.keys(call).some(k => k !== 'type' && !keys[call.type].includes(k))) throw new ManagerError('invalid_runner_request', 400);
  if (call.timeout_ms != null && !(Number.isSafeInteger(call.timeout_ms) && call.timeout_ms > 0)) throw new ManagerError('invalid_runner_request', 400);
  if (call.keep_background !== undefined && typeof call.keep_background !== 'boolean') throw new ManagerError('invalid_runner_request', 400);
  if (call.type === 'command' && call.workspace_id !== undefined && !idPattern.test(call.workspace_id || '')) throw new ManagerError('invalid_runner_request', 400);
  if (call.type === 'command' && call.cwd !== undefined && !validCommandCwd(call.cwd)) throw new ManagerError('invalid_runner_request', 400);
  if (['assistant_list', 'assistant_read', 'assistant_write', 'assistant_delete', 'assistant_archive_pack'].includes(call.type) && (typeof call.path !== 'string' || !call.path || call.path.length > 4096 || call.path.includes('\0'))) throw new ManagerError('invalid_runner_request', 400);
  if (call.type === 'assistant_list' && call.recursive !== undefined && typeof call.recursive !== 'boolean') throw new ManagerError('invalid_runner_request', 400);
  if (['assistant_archive_stage', 'assistant_archive_extract'].includes(call.type) && !idPattern.test(call.stage_id || '')) throw new ManagerError('invalid_runner_request', 400);
  if (call.type === 'assistant_archive_extract' && (typeof call.destination !== 'string' || !call.destination || call.destination.length > 4096 || call.destination.includes('\0') || (call.overwrite !== undefined && typeof call.overwrite !== 'boolean'))) throw new ManagerError('invalid_runner_request', 400);
  if (['assistant_archive_pack', 'assistant_archive_read', 'assistant_archive_cleanup'].includes(call.type) && !idPattern.test(call.pack_id || '')) throw new ManagerError('invalid_runner_request', 400);
  if (call.type === 'assistant_archive_pack' && call.max_bytes !== undefined && !(Number.isSafeInteger(call.max_bytes) && call.max_bytes > 0)) throw new ManagerError('invalid_runner_request', 400);
}

const projectToolRepoPattern = /^[1-9]\d{0,19}$/;
const projectToolMountNamePattern = /^[A-Za-z0-9._-]+__[A-Za-z0-9._-]+$/;
function normalizeAssistantProjectTools(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 200) throw new ManagerError('invalid_assistant_request', 400);
  const seen = new Set();
  const out = [];
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new ManagerError('invalid_assistant_request', 400);
    if (Object.keys(item).some(k => !['repository_id', 'mount_name', 'revision'].includes(k))) throw new ManagerError('invalid_assistant_request', 400);
    const repo = String(item.repository_id ?? ''), mountName = String(item.mount_name ?? ''), revision = item.revision;
    if (!projectToolRepoPattern.test(repo) || !projectToolMountNamePattern.test(mountName) || mountName.length > 140 || mountName.includes('..') || !Number.isSafeInteger(revision) || revision < 1) {
      throw new ManagerError('invalid_assistant_request', 400);
    }
    if (seen.has(mountName)) throw new ManagerError('invalid_assistant_request', 400);
    seen.add(mountName);
    out.push({ repository_id: repo, mount_name: mountName, revision });
  }
  return out.sort((a, b) => a.mount_name.localeCompare(b.mount_name));
}
// Aggregate busy-container burst-limit overcommit multiplier relative to the host's 75% safe memory cap
// (2x of 75% = 1.5x physical host RAM across concurrently busy assistant containers, minus running project computers).
// Linux cgroup Memory is a burst ceiling rather than pre-allocated RAM; this prevents max_containers=20 from OOM-killing
// the host/control plane while keeping multi-user concurrency on 16-32 GiB hosts (#1279).
export const AGGREGATE_MEMORY_OVERCOMMIT = 2;

export function validateAssistantSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(input).length || Object.keys(input).some(k => !Object.hasOwn(assistantOwnDefaults, k))) throw new ManagerError('invalid_assistant_settings', 400);
  for (const [key, [min, max]] of Object.entries(timerBounds)) if (input[key] !== undefined && (!Number.isSafeInteger(input[key]) || input[key] < min || input[key] > max)) throw new ManagerError('invalid_assistant_settings', 400);
  for (const key of scratchKeys) if (input[key] !== undefined && !validResource(key, input[key], scratchBounds)) throw new ManagerError('invalid_assistant_settings', 400);
  return input;
}

export class AssistantComputers {
  /** homes: where the HOME volume is mounted in the manager (read-only), to find its name and check a generation exists. */
  constructor({ docker, db, deployment, image, homes = '/assistant-homes', agentTools, modelGateway = null, runnerSocket = null, projectToolsMount = null, projectToolsVolume = null, skillStoreMount = null, skillStoreVolume = null, resultMount, globalEnvironment = null, disk = null, allocatedMemoryMb = null, maxHoldersPerOwner: holderLimit = maxHoldersPerOwner }) {
    this.docker = docker; this.db = db; this.deployment = deployment; this.image = image; this.homes = homes; this.agentTools=agentTools; this.modelGateway = modelGateway; this.runnerSocket = runnerSocket; this.projectToolsMount = projectToolsMount; this.projectToolsVolume = projectToolsVolume; this.skillStoreMount = skillStoreMount; this.skillStoreVolume = skillStoreVolume; this.resultMount=resultMount;
    this.globalEnvironment = globalEnvironment; this.disk = disk; this.allocatedMemoryMb = allocatedMemoryMb; this.lastHost = null;
    this.maxHoldersPerOwner = Number.isSafeInteger(holderLimit) && holderLimit >= 1 ? holderLimit : maxHoldersPerOwner;
    // owner -> lease; owner -> pending removal; owner -> serialized operations; owner -> serialized SSH config sync; waiting: owners queued for capacity.
    this.leases = new Map(); this.removing = new Map(); this.locks = new Map(); this.sshLocks = new Map(); this.waiting = [];
  }
  async effectiveGlobal() {
    const g = await this.globalEnvironment?.();
    return {
      image: g?.image || this.image,
      tag: g?.tag || null,
      base_image_id: g?.base_image_id || null,
      env: g?.env && typeof g.env === 'object' ? g.env : {},
      packages_count: Number.isSafeInteger(g?.packages_count) ? g.packages_count : 0,
      has_setup_script: g?.has_setup_script === true,
      defaults: g?.defaults || null,
      onStaleImage: g?.onStaleImage ?? null,
    };
  }
  activeImages() {
    return [...new Set([...this.leases.values()].map(l => l.image).filter(Boolean))];
  }
  // Assistant-unique settings (timers, capacity, ephemeral /workspace & /tmp soft limits) live in `assistant_computers`;
  // baseline CPU, memory, PIDs and egress are always inherited from unified global `computer_defaults` (#1555).
  async settings() {
    const values = await readSetting(this.db, 'assistant_computers') ?? {};
    const shared = (await this.effectiveGlobal()).defaults;
    const baseline = { ...assistantBaselineDefaults, ...(shared ? Object.fromEntries(assistantSharedKeys.filter(k => shared[k] !== undefined).map(k => [k, shared[k]])) : {}) };
    const own = Object.fromEntries(assistantOwnKeys.map(key => [key, values[key] ?? assistantOwnDefaults[key]]));
    return { ...own, ...baseline };
  }
  // The host's CPUs and memory, for the console to offer only sizes the host has.
  // Caches the last valid reading; if Docker /info transiently errors without a prior reading, returns a conservative
  // fallback memory cap instead of failing open to 16 GiB (#1279).
  async host() {
    try {
      const info = await this.docker.request('GET', '/info');
      if (info?.NCPU > 0 && info?.MemTotal > 0) {
        this.lastHost = { cpus: info.NCPU, memory_mb: Math.floor(info.MemTotal / mib) };
        return this.lastHost;
      }
      // Valid response missing host CPU/memory fields is treated as unavailable (fail closed, never fail open to 16 GiB).
      return this.lastHost ?? { cpus: null, memory_mb: null, fallback_cap_mb: CONSERVATIVE_FALLBACK_MEMORY_MB, fallback_cpus: CONSERVATIVE_FALLBACK_CPUS };
    } catch {
      return this.lastHost ?? { cpus: null, memory_mb: null, fallback_cap_mb: CONSERVATIVE_FALLBACK_MEMORY_MB, fallback_cpus: CONSERVATIVE_FALLBACK_CPUS };
    }
  }
  async settingsView() {
    // homes: whether this manager has the HOME volume, without which no computer can be created (#1254).
    const host = await this.host();
    const publicHost = host?.cpus ? { cpus: host.cpus, memory_mb: host.memory_mb } : null;
    const hostCapMb = host?.memory_mb ? hostMemoryCap(host.memory_mb) : (host?.fallback_cap_mb ?? null);
    const globalEnv = await this.effectiveGlobal();
    const configured = await this.settings();
    const effectiveMemoryMb = clampMemoryToHost(configured.memory_mb, host);
    const effective = { ...configured, memory_mb: effectiveMemoryMb };
    const hostClamped = effectiveMemoryMb !== configured.memory_mb ? { memory_mb: effectiveMemoryMb, host_cap_mb: hostCapMb } : null;
    const sharedBaseline = { ...assistantBaselineDefaults, ...(globalEnv.defaults ? Object.fromEntries(assistantSharedKeys.filter(k => globalEnv.defaults[k] !== undefined).map(k => [k, globalEnv.defaults[k]])) : {}) };
    return {
      settings: effective,
      configured_settings: configured,
      host_clamped: hostClamped,
      host_memory_cap_mb: hostCapMb,
      defaults: { ...assistantOwnDefaults, ...sharedBaseline },
      own_defaults: assistantOwnDefaults,
      inherited_from_global: [...assistantSharedKeys],
      global_environment: {
        image_tag: globalEnv.tag,
        packages_count: globalEnv.packages_count,
        has_setup_script: globalEnv.has_setup_script,
        env_keys: Object.keys(globalEnv.env || {}).sort(),
      },
      bounds,
      host: publicHost,
      homes: await this.volume().then(() => true, () => false),
      usage: { computers: this.leases.size, busy: [...this.leases.values()].filter(l => l.state === 'busy').length, waiting: this.waiting.length },
    };
  }
  async cleanupEgressNetworkIfUnused() {
    if (!(await this.settings()).egress && !this.removing.size && ![...this.leases.values()].some(l => l.egress)) {
      await this.removeNetwork();
    }
  }
  /**
   * New values apply at once: timers on the next check, capacity on the next creation. Ephemeral scratch limits apply to
   * containers created from now on; an idle container with older limits is replaced when its owner's next turn takes it.
   */
  async setSettings(input) {
    validateAssistantSettings(input);
    // Persist only assistant-unique keys; baseline CPU/memory/PIDs/egress are owned by global `computer_defaults`.
    await updateSetting(this.db, 'assistant_computers', saved => ({ ...Object.fromEntries(Object.entries(saved ?? {}).filter(([key]) => key in assistantOwnDefaults)), ...input }));
    return this.settingsView();
  }
  validate(owner) { if (!ownerPattern.test(owner || '')) throw new ManagerError('invalid_assistant_owner', 400); }
  name(owner) { return `dbot-${this.deployment}-ac-${owner}`; }
  workspaceVolumeName(owner) { return `dbot-${this.deployment}-ac-${owner}-ws`; }
  tmpVolumeName(owner) { return `dbot-${this.deployment}-ac-${owner}-tmp`; }
  networkName() { return `dbot-${this.deployment}-ac-egress`; }
  labels(owner) { return { 'department.bot.deployment': this.deployment, 'department.bot.kind': 'assistant', 'department.bot.owner': owner }; }
  scratchVolumeLabels(owner, kind) { return { 'department.bot.deployment': this.deployment, 'department.bot.kind': kind, 'department.bot.owner': owner }; }
  networkLabels() { return { 'department.bot.deployment': this.deployment, 'department.bot.kind': 'assistant' }; }
  async removeScratchVolumes(owner) {
    for (const [volName, kind] of [[this.workspaceVolumeName(owner), 'assistant-workspace'], [this.tmpVolumeName(owner), 'assistant-tmp']]) {
      const existing = await this.docker.request('GET', `/volumes/${volName}`).catch(() => null);
      if (!existing) continue;
      if (Object.entries(this.scratchVolumeLabels(owner, kind)).some(([k, v]) => existing.Labels?.[k] !== v)) {
        logFailure(`assistant scratch volume ${volName} ownership mismatch`, 'skipped removal');
        continue;
      }
      await this.docker.request('DELETE', `/volumes/${volName}?force=true`).catch(error => logFailure(`assistant scratch volume ${volName} removal failed`, error));
    }
  }
  async createScratchVolume(volName, owner, kind) {
    const labels = this.scratchVolumeLabels(owner, kind);
    const existing = await this.docker.request('GET', `/volumes/${volName}`).catch(() => null);
    if (existing) {
      if (Object.entries(labels).some(([k, v]) => existing.Labels?.[k] !== v)) throw new ManagerError('resource_ownership_mismatch', 403);
      await this.docker.request('DELETE', `/volumes/${volName}?force=true`);
    }
    await this.docker.request('POST', '/volumes/create', { Name: volName, Labels: labels });
    return volName;
  }
  networkValid(network) {
    return !!network
      && !Object.entries(this.networkLabels()).some(([k, v]) => network.Labels?.[k] !== v)
      && network.Internal === false
      && network.Options?.['com.docker.network.bridge.enable_icc'] === 'false';
  }
  async ensureNetwork() {
    const name = this.networkName();
    const existing = await this.docker.request('GET', `/networks/${name}`).catch(() => null);
    if (existing) {
      if (Object.entries(this.networkLabels()).some(([k, v]) => existing.Labels?.[k] !== v)) throw new ManagerError('resource_ownership_mismatch', 403);
      if (this.networkValid(existing)) return name;
      const removed = await this.docker.request('DELETE', `/networks/${name}`).then(() => true, () => false);
      if (!removed) throw new ManagerError('assistant_network_misconfigured', 503);
    }
    try {
      await this.docker.request('POST', '/networks/create', {
        Name: name, Driver: 'bridge', Internal: false, CheckDuplicate: true,
        Options: { 'com.docker.network.bridge.enable_icc': 'false' },
        Labels: this.networkLabels(),
      });
    } catch (error) {
      const created = await this.docker.request('GET', `/networks/${name}`).catch(() => null);
      if (!this.networkValid(created)) throw error;
    }
    return name;
  }
  async removeNetwork() {
    const name = this.networkName();
    const existing = await this.docker.request('GET', `/networks/${name}`).catch(() => null);
    if (!existing || Object.entries(this.networkLabels()).some(([k, v]) => existing.Labels?.[k] !== v)) return;
    await this.docker.request('DELETE', `/networks/${name}`).catch(error => logFailure(`assistant egress network ${name} removal failed`, error));
  }
  lock(owner, fn) { const previous = this.locks.get(owner) || Promise.resolve(), next = previous.then(fn, fn); const tail = next.catch(() => {}); this.locks.set(owner, tail); tail.then(() => { if (this.locks.get(owner) === tail) this.locks.delete(owner); }); return next; }
  sshLock(owner, fn) { const previous = this.sshLocks.get(owner) || Promise.resolve(), next = previous.then(fn, fn); const tail = next.catch(() => {}); this.sshLocks.set(owner, tail); tail.then(() => { if (this.sshLocks.get(owner) === tail) this.sshLocks.delete(owner); }); return next; }
  mergedSshTargets(lease) {
    const byId = new Map();
    const byAlias = new Map();
    for (const holder of lease.holders.values()) {
      for (const row of holder.sshTargets ?? []) {
        if (byAlias.has(row.alias) && byAlias.get(row.alias) !== row.id) {
          byId.delete(byAlias.get(row.alias));
        }
        byId.set(row.id, row);
        byAlias.set(row.alias, row.id);
      }
    }
    return [...byId.values()].sort((a, b) => a.alias.localeCompare(b.alias) || a.id.localeCompare(b.id));
  }
  async syncSshConfig(lease) {
    if (!this.runnerSocket?.writeSshConfig && !this.runnerSocket?.clearSshConfig) return;
    return this.sshLock(lease.owner, async () => {
      if (lease.removed || this.leases.get(lease.owner) !== lease) return;
      const containerName = this.name(lease.owner);
      const targets = this.mergedSshTargets(lease);
      if (targets.length) {
        await this.runnerSocket?.writeSshConfig?.(containerName, targets);
        lease.sshConfigured = true;
      } else {
        await this.runnerSocket?.clearSshConfig?.(containerName);
        lease.sshConfigured = false;
      }
    });
  }
  async reapHolders(lease, removedHolders) {
    const activeWorkspaces = new Set();
    for (const holder of lease.holders.values()) {
      for (const wsId of holder.workspace_ids) activeWorkspaces.add(wsId);
    }
    const reapWorkspaces = new Set();
    let hadSsh = false;
    for (const holder of removedHolders) {
      if (holder.sshTargets?.length) hadSsh = true;
      for (const wsId of holder.workspace_ids) {
        if (!activeWorkspaces.has(wsId)) reapWorkspaces.add(wsId);
      }
    }
    let clean = true;
    for (const workspaceId of reapWorkspaces) {
      const reaped = await this.docker.runner(this.name(lease.owner), { operation_id: randomBytes(24).toString('hex'), type: 'reap', workspace_id: workspaceId }).catch(error => ({ ok: false, error }));
      if (!reaped?.ok) {
        clean = false;
        lease.needsDiscardOnIdle = true;
        logFailure(`assistant computer ${lease.owner} scoped reap (${workspaceId}) failed; deferring container discard until remaining holders finish`, reaped?.error || 'no detail');
      }
    }
    if ((hadSsh || lease.sshConfigured) && (this.runnerSocket?.writeSshConfig || this.runnerSocket?.clearSshConfig)) {
      try {
        await this.syncSshConfig(lease);
      } catch (error) {
        clean = false;
        lease.needsDiscardOnIdle = true;
        logFailure(`assistant computer ${lease.owner} ssh config sync failed; deferring container discard until remaining holders finish`, error);
      }
    }
    return clean;
  }
  async volume() {
    if (this.volumeName) return this.volumeName;
    const name = await this.docker.volumeName(this.homes).catch(() => null);
    if (!name) throw new ManagerError('assistant_homes_unavailable', 503);
    return this.volumeName = name;
  }
  async serviceSkillsMount(skillScope = 'service') {
    if (!this.skillStoreMount || !this.skillStoreVolume) return [];
    const volume = await this.skillStoreVolume();
    if (!volume) return [];
    if (skillScope !== 'service' && !/^personal\/[A-Za-z0-9._-]+$/.test(skillScope)) {
      throw new ManagerError('skill_store_path_invalid', 400);
    }
    const checkPath = `${this.skillStoreMount}/${skillScope}`;
    const info = await lstat(checkPath).catch(() => null);
    if (!info) return [];
    if (info.isSymbolicLink() || !info.isDirectory()) throw new ManagerError('skill_store_path_invalid', 409);
    return [{ Type: 'volume', Source: volume, Target: '/opt/bot-skills', ReadOnly: true, VolumeOptions: { NoCopy: true, Subpath: skillScope } }];
  }
  view(lease) {
    const holders = [...lease.holders.values()];
    const renewedAt = holders.length ? Math.max(...holders.map(h => h.renewed)) : lease.renewed;
    const runningOperations = holders.reduce((sum, h) => sum + h.inflight, 0);
    return {
      owner: lease.owner,
      state: lease.state,
      turn: holders.length ? holders[0].turn : null,
      turns: holders.map(h => h.turn),
      holder_count: holders.length,
      holders: holders.map(h => ({
        turn: h.turn,
        workspace_id: h.workspace_id,
        renewed_at: h.renewed,
        running_operations: h.inflight,
        harness: h.harness,
      })),
      fence: lease.fence,
      home: { generation: lease.generation, mode: lease.mode },
      resources: lease.resources,
      egress: lease.egress,
      image: lease.image,
      project_tools: lease.projectTools ?? [],
      created_at: lease.created,
      used_at: lease.used,
      renewed_at: renewedAt,
      running_operations: runningOperations,
    };
  }
  async list() { return { computers: [...this.leases.values()].filter(l => l.state !== 'creating').map(l => this.view(l)), waiting: this.waiting.length, settings: await this.settings() }; }
  /** Inspected facts of the owner's container, for the control plane's own policy check and for tests. */
  async inspect(owner) {
    const container = await this.docker.request('GET', `/containers/${this.name(owner)}/json`);
    if (container && Object.entries(this.labels(owner)).some(([k, v]) => container.Config?.Labels?.[k] !== v)) throw new ManagerError('resource_ownership_mismatch', 403);
    return container;
  }
  facts(container) {
    const host = container?.HostConfig ?? {}, config = container?.Config ?? {};
    return container ? { running: !!container.State?.Running, user: config.User ?? null, readonly_rootfs: host.ReadonlyRootfs === true, privileged: host.Privileged === true,
      cap_drop: host.CapDrop ?? [], cap_add: host.CapAdd ?? [], security_opt: host.SecurityOpt ?? [], network_mode: host.NetworkMode ?? null,
      network_policy: host.NetworkMode === 'none' ? 'none' : host.NetworkMode === this.networkName() ? 'internet egress' : null, runtime: host.Runtime ?? null,
      mounts: (host.Mounts ?? []).map(m => ({ type: m.Type, source: m.Source, target: m.Target, read_only: !!m.ReadOnly, subpath: m.VolumeOptions?.Subpath ?? null })),
      binds: host.Binds ?? [], tmpfs: host.Tmpfs ?? {}, memory: host.Memory ?? 0, memory_swap: host.MemorySwap ?? 0, nano_cpus: host.NanoCpus ?? 0, pids_limit: host.PidsLimit ?? 0,
      ipc_mode: host.IpcMode ?? null, pid_mode: host.PidMode ?? '', userns_mode: host.UsernsMode ?? '' } : null;
  }
  // Removes a lease now: it leaves the map at once (freeing its slot) and the container is killed in the background; a
  // later creation for the same owner waits for that. Never waits for the owner's lock, so it can stop a running command.
  discard(lease, reason) {
    if (this.leases.get(lease.owner) === lease) this.leases.delete(lease.owner);
    lease.removed = reason;
    const containerName = this.name(lease.owner);
    this.docker.unregisterRunnerEndpoint?.(containerName);
    const previous = this.removing.get(lease.owner) || Promise.resolve();
    const done = previous.then(() => this.docker.request('DELETE', `/containers/${containerName}?force=true`))
      .then(() => this.runnerSocket?.cleanup(containerName))
      .then(() => this.removeScratchVolumes(lease.owner))
      .then(async () => { if (!(await this.settings()).egress && ![...this.leases.values()].some(l => l.egress)) return this.removeNetwork(); })
      .catch(error => logFailure(`assistant computer ${lease.owner} removal (${reason}) failed`, error))
      .finally(() => { if (this.removing.get(lease.owner) === done) this.removing.delete(lease.owner); });
    this.removing.set(lease.owner, done);
    return done;
  }
  ticket(owner, turn) {
    const now = Date.now(); this.waiting = this.waiting.filter(t => now - t.seen < ticketMs);
    let ticket = this.waiting.find(t => t.owner === owner && t.turn === turn);
    if (!ticket) { ticket = { owner, turn, seen: now }; this.waiting.push(ticket); } else ticket.seen = now;
    return this.waiting.indexOf(ticket) + 1;
  }
  /**
   * The turn's computer, created when needed. Answers { state: 'ready', ... } or, without taking anything,
   * { state: 'queued', reason: 'capacity' | 'owner_busy' | 'owner_incompatible' | 'owner_exclusive', position }
   * for the caller to ask again.
   */
  async acquire(owner, input) {
    this.validate(owner);
    if (input?.harness !== undefined && typeof input.harness !== 'boolean') throw new ManagerError('invalid_assistant_request', 400);
    if (input?.exclusive !== undefined && typeof input.exclusive !== 'boolean') throw new ManagerError('invalid_assistant_request', 400);
    if (input?.workspace_id !== undefined && !idPattern.test(input.workspace_id || '')) throw new ManagerError('invalid_assistant_request', 400);
    if (input?.skill_scope !== undefined && input.skill_scope !== 'service' && !/^personal\/[A-Za-z0-9._-]+$/.test(String(input.skill_scope || ''))) throw new ManagerError('invalid_assistant_request', 400);
    if (!input || typeof input !== 'object' || Object.keys(input).some(k => !['turn', 'fence', 'home_generation', 'home_mode', 'harness', 'exclusive', 'project_tools', 'workspace_id', 'skill_scope'].includes(k))) throw new ManagerError('invalid_assistant_request', 400);
    const { turn, fence, home_generation: generation, home_mode: mode } = input;
    const skillScope = input.skill_scope || 'service';
    const wantExclusive = input.exclusive === true;
    const holderWorkspaceId = input.workspace_id || defaultHolderWorkspaceId(owner, turn);
    const projectTools = normalizeAssistantProjectTools(input.project_tools);
    const projectToolsSignature = JSON.stringify(projectTools);
    if (!turnPattern.test(turn || '') || !/^[a-f0-9]{16,128}$/.test(fence || '') || !Number.isSafeInteger(generation) || generation < 1 || !['rw', 'ro'].includes(mode)) throw new ManagerError('invalid_assistant_request', 400);
    return this.lock(owner, async () => {
      const now = Date.now(), settings = await this.settings(), globalEnv = await this.effectiveGlobal();
      const host = await this.host();
      const effectiveResources = { ...resourcesOf(settings), memory_mb: clampMemoryToHost(settings.memory_mb, host) };
      let targetImage = globalEnv.image;
      // Validate BOTH the live approved base image digest AND the stored image ID (not only the tag):
      // if the approved base image changed before the next 5s reconcile timer or the stored ID was pruned,
      // adopt a moved tag only when its base label matches the current approved base; otherwise fall back
      // immediately to the approved base image and trigger background reconciliation.
      if (targetImage !== this.image) {
        const [approvedImg, presentById] = await Promise.all([
          this.docker.request('GET', `/images/${encodeURIComponent(this.image)}/json`).catch(() => null),
          this.docker.request('GET', `/images/${encodeURIComponent(targetImage)}/json`).catch(() => null),
        ]);
        const currentApprovedId = approvedImg?.Id || globalEnv.base_image_id || null;
        const storedBaseMatches = !currentApprovedId || !globalEnv.base_image_id || globalEnv.base_image_id === currentApprovedId;
        const idBaseLabel = presentById?.Config?.Labels?.['department.bot.base_image_id'];
        const idValid = storedBaseMatches && !!presentById?.Id && (!currentApprovedId || !idBaseLabel || idBaseLabel === currentApprovedId);
        if (!idValid) {
          const presentByTag = storedBaseMatches && globalEnv.tag
            ? await this.docker.request('GET', `/images/${encodeURIComponent(globalEnv.tag)}/json`).catch(() => null)
            : null;
          const tagBase = presentByTag?.Config?.Labels?.['department.bot.base_image_id'];
          const tagValid = storedBaseMatches && !!presentByTag?.Id && (!currentApprovedId || !tagBase || tagBase === currentApprovedId);
          targetImage = tagValid ? presentByTag.Id : this.image;
          globalEnv.onStaleImage?.();
        }
      }
      const env = globalEnv.env, envSignature = JSON.stringify(Object.entries(env).sort());
      const wantSkills = (await this.serviceSkillsMount(skillScope)).length > 0;
      let lease = this.leases.get(owner);
      if (lease?.state === 'busy') {
        const abandoned = [...lease.holders.values()].filter(h => h.turn !== turn && !h.inflight && now - h.renewed >= abandonAfterMs);
        if (abandoned.length) {
          if (abandoned.length === lease.holders.size) {
            this.discard(lease, 'abandoned');
            lease = undefined;
          } else {
            for (const h of abandoned) lease.holders.delete(h.turn);
            lease.exclusive = [...lease.holders.values()].some(h => h.exclusive);
            await this.reapHolders(lease, abandoned);
          }
        }
      }
      if (lease?.state === 'busy') {
        const existingHolder = lease.holders.get(turn);
        // Security fence change (authorization revocation/change) is the sole exception that immediately discards
        // an active container; non-security mismatches never kill live sibling sessions.
        if (lease.fence === fence) {
          const running = (await this.inspect(owner).catch(() => null))?.State?.Running === true;
          if (running) {
            if (existingHolder) {
              const compatible = lease.generation === generation && lease.mode === mode
                && (!input.harness || lease.harness)
                && (!wantExclusive || (lease.exclusive && lease.holders.size === 1));
              if (compatible) {
                existingHolder.renewed = now;
                existingHolder.workspace_ids.add(holderWorkspaceId);
                if (input.workspace_id) existingHolder.workspace_id = input.workspace_id;
                if (input.harness === true) existingHolder.harness = true;
                lease.renewed = now;
                return { state: 'ready', reused: false, computer: this.view(lease) };
              }
              if (lease.holders.size > 1) {
                return { state: 'queued', reason: wantExclusive ? 'owner_exclusive' : 'owner_incompatible', position: 1 };
              }
            } else {
              // While active holders exist, incompatible mount/harness/taint or exclusive requests queue cleanly
              // instead of discarding the shared container; ordinary config/image/resource changes apply once idle.
              if (lease.needsDiscardOnIdle || lease.generation !== generation || lease.mode !== mode) {
                return { state: 'queued', reason: 'owner_incompatible', position: 1 };
              }
              if (lease.exclusive || wantExclusive) {
                return { state: 'queued', reason: 'owner_exclusive', position: 1 };
              }
              if (input.harness === true && !lease.harness) {
                return { state: 'queued', reason: 'owner_incompatible', position: 1 };
              }
              if (lease.holders.size >= this.maxHoldersPerOwner) {
                return { state: 'queued', reason: 'owner_busy', position: 1 };
              }
              lease.holders.set(turn, makeHolder(turn, holderWorkspaceId, now, input.harness === true, false));
              lease.renewed = now;
              return { state: 'ready', reused: true, computer: this.view(lease) };
            }
          }
        }
        this.discard(lease, 'replaced');
      } else if (lease) {
        const current = !lease.needsDiscardOnIdle && lease.fence === fence && lease.generation === generation && lease.mode === mode && (!input.harness || lease.harness)
          && lease.image === targetImage && (lease.envSignature ?? '[]') === envSignature
          && (lease.projectToolsSignature ?? '[]') === projectToolsSignature
          && (lease.skillScope ?? 'service') === skillScope
          && (lease.skillsMounted ?? false) === wantSkills
          && lease.egress === settings.egress && JSON.stringify(lease.resources) === JSON.stringify(effectiveResources) && now - lease.created < settings.max_lifetime_minutes * 60_000;
        const running = current && (await this.inspect(owner).catch(() => null))?.State?.Running === true;
        if (running) {
          let clean = true;
          if (this.runnerSocket?.clearSshConfig) {
            try {
              await this.sshLock(owner, () => this.runnerSocket.clearSshConfig(this.name(owner)));
              lease.sshConfigured = false;
            } catch (error) {
              logFailure(`assistant computer ${owner} reused ssh config clear failed, replaced`, error);
              clean = false;
            }
          }
          if (clean) {
            lease.state = 'busy';
            lease.exclusive = wantExclusive;
            lease.holders.clear();
            lease.holders.set(turn, makeHolder(turn, holderWorkspaceId, now, input.harness === true, wantExclusive));
            lease.renewed = now;
            return { state: 'ready', reused: true, computer: this.view(lease) };
          }
        }
        // A changed fence, HOME generation or mode, other resources or image, or a container past its lifetime: replaced,
        // keeping the owner's slot.
        this.discard(lease, 'replaced');
      }
      // Disk free-space admission (#1279): ephemeral /workspace and /tmp volumes share the host Docker data disk with
      // the manager's data and the control plane. Reclaim idle scratch volumes first, then fail closed if still below reserve.
      if (this.disk?.check()?.low) {
        const idles = [...this.leases.values()].filter(l => l.state === 'idle' && l.owner !== owner);
        if (idles.length) {
          await Promise.all(idles.map(idle => this.discard(idle, 'disk_pressure')));
        }
        if (this.disk.check(true)?.low) throw new ManagerError('disk_full', 507);
      }
      if (!lease) {
        // A new container needs a free slot and its turn in the queue; an idle container used longest ago gives way.
        const position = this.waiting.length || this.leases.size >= settings.max_containers ? this.ticket(owner, turn) : 0;
        if (position > 1) return { state: 'queued', reason: 'capacity', position };
        if (this.leases.size >= settings.max_containers) {
          const idle = [...this.leases.values()].filter(l => l.state === 'idle').sort((a, b) => a.used - b.used)[0];
          if (!idle) return { state: 'queued', reason: 'capacity', position: Math.max(position, 1) };
          this.discard(idle, 'capacity');
        }
      }
      // Aggregate memory admission on known hosts (#1279): cgroup Memory is a burst ceiling rather than reserved RAM,
      // so cap concurrently busy assistant containers at 2x the host's 75% safe memory cap (= 1.5x host RAM) minus
      // memory of actively busy project computers (idle 'ready' project containers use ~7.5 MiB RSS and are excluded).
      // Over-budget requests queue (no unconditional floor).
      const hostCapMb = host?.memory_mb ? hostMemoryCap(host.memory_mb) : (host?.fallback_cap_mb ?? null);
      if (hostCapMb !== null) {
        const busyLeases = [...this.leases.values()].filter(l => l.owner !== owner && (l.state === 'busy' || l.state === 'creating'));
        const busyMemoryMb = busyLeases.reduce((sum, l) => sum + (l.resources?.memory_mb || 0), 0);
        const projectAllocatedMb = Math.max(0, Number(await this.allocatedMemoryMb?.()) || 0);
        const aggregateBudgetMb = Math.max(0, hostCapMb * AGGREGATE_MEMORY_OVERCOMMIT - projectAllocatedMb);
        if (busyMemoryMb + effectiveResources.memory_mb > aggregateBudgetMb) {
          const position = this.ticket(owner, turn);
          return { state: 'queued', reason: 'capacity', position };
        }
      }
      this.waiting = this.waiting.filter(t => t.owner !== owner);
      const holders = new Map([[turn, makeHolder(turn, holderWorkspaceId, now, input.harness === true, wantExclusive)]]);
      lease = { owner, holders, fence, generation, mode, harness: input.harness === true, exclusive: wantExclusive, needsDiscardOnIdle: false, resources: effectiveResources, egress: settings.egress, image: targetImage, env, envSignature, projectTools, projectToolsSignature, skillScope, sshConfigured: false, state: 'creating', created: now, used: now, renewed: now };
      this.leases.set(owner, lease);
      try {
        await this.create(lease);
      } catch (error) {
        // A removal during creation (the first reconcile after a control-plane start) kills the starting container, so
        // creation fails as well (runner_not_ready). That is the same release as below: the control plane takes it again once.
        const removed = lease.removed;
        this.discard(lease, removed || 'create_failed');
        if (removed) throw new ManagerError('assistant_computer_released', 410);
        throw error instanceof ManagerError ? error : Object.assign(new ManagerError('assistant_computer_create_failed', 503), { detail: String(error?.message || error) });
      }
      // Removed while it was being created (a changed fence, a reconcile): its removal may have run before the container
      // existed, so it is removed again now.
      if (lease.removed) { await this.discard(lease, lease.removed); throw new ManagerError('assistant_computer_released', 410); }
      const readyAt = Date.now();
      lease.state = 'busy'; lease.created = lease.used = lease.renewed = readyAt;
      const initialHolder = lease.holders.get(turn);
      if (initialHolder) initialHolder.renewed = readyAt;
      return { state: 'ready', reused: false, computer: this.view(lease) };
    });
  }
  async create(lease) {
    const { owner } = lease, name = this.name(owner), l = lease.resources, volume = await this.volume(), subpath = `${owner}/home-${lease.generation}`;
    // The control plane creates the generation directory; it must be a real directory inside this owner's directory.
    if (this.homes) for (const path of [`${this.homes}/${owner}`, `${this.homes}/${subpath}`]) {
      const info = await lstat(path).catch(() => null);
      if (!info?.isDirectory()) throw new ManagerError('assistant_home_missing', 409);
    }
    await this.removing.get(owner);
    // A container left by an earlier lease of this owner (a failed removal) is never reused.
    if (await this.inspect(owner)) await this.docker.request('DELETE', `/containers/${name}?force=true`);
    // Fresh ephemeral disk-backed volumes for /workspace and /tmp so large checkouts/builds (default 20 GiB)
    // do not count against the 16 GiB memory cgroup limit and are always clean on recreate or fence change.
    const wsVol = await this.createScratchVolume(this.workspaceVolumeName(owner), owner, 'assistant-workspace');
    const tmpVol = await this.createScratchVolume(this.tmpVolumeName(owner), owner, 'assistant-tmp');
    // Docker answers 404 (no such image) with nothing: a clear creation failure, not a container gone missing later.
    const networkMode = lease.egress ? await this.ensureNetwork() : 'none';
    const tools=lease.harness?await this.agentTools?.():null, modelGatewayVol = await this.modelGateway?.(), results=await this.resultMount?.(owner)??[];
    const skillMounts = await this.serviceSkillsMount(lease.skillScope ?? 'service');
    lease.skillsMounted = skillMounts.length > 0;
    const projectToolMounts = [];
    const mountedProjectTools = [];
    if (lease.projectTools?.length) {
      const ptVol = await this.projectToolsVolume?.().catch(() => null);
      if (!ptVol) {
        console.warn(`[assistant-computers] project-tools volume unavailable; starting ${owner} without project tool mounts`);
      } else {
        for (const item of lease.projectTools) {
          const subpath = `${item.repository_id}/rev-${item.revision}`;
          let available = true;
          if (this.projectToolsMount) {
            for (const checkPath of [`${this.projectToolsMount}/${item.repository_id}`, `${this.projectToolsMount}/${subpath}`]) {
              const info = await lstat(checkPath).catch(() => null);
              if (!info?.isDirectory() || info.isSymbolicLink()) { available = false; break; }
            }
          }
          if (!available) {
            console.warn(`[assistant-computers] skipping missing project-tools subpath ${subpath} for ${owner}`);
            continue;
          }
          projectToolMounts.push({ Type: 'volume', Source: ptVol, Target: `/opt/project-tools/${item.mount_name}`, ReadOnly: true, VolumeOptions: { NoCopy: true, Subpath: subpath } });
          mountedProjectTools.push(item);
        }
      }
    }
    lease.projectTools = mountedProjectTools;
    const extraEnv = lease.env && Object.keys(lease.env).length
      ? [...Object.entries(lease.env).map(([k, v]) => `${k}=${v}`), `BOT_PROJECT_ENV_KEYS=${Object.keys(lease.env).join(',')}`]
      : [];
    const preparedSocket = await this.runnerSocket?.prepare(name);
    const made = await this.docker.request('POST', `/containers/create?name=${name}`, { Image: lease.image, User: '10001:10001', WorkingDir: '/workspace', Hostname: 'assistant',
      Cmd: ['node', '/opt/runner/daemon.mjs'], Env: [`HOME=${assistantHome}`, 'LANG=C.UTF-8', 'BOT_COMPUTER_KIND=assistant', `BOT_WORKSPACE_LIMIT_MB=${l.workspace_mb}`, `BOT_TMP_LIMIT_MB=${l.tmp_mb}`, ...extraEnv], Labels: this.labels(owner),
      HostConfig: { ReadonlyRootfs: true, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'], Privileged: false, Init: true, RestartPolicy: { Name: 'no' },
        Memory: l.memory_mb * mib, MemorySwap: l.memory_mb * mib, NanoCpus: Math.round(l.cpus * 1e9), PidsLimit: l.pids, IpcMode: 'private', NetworkMode: networkMode,
        Mounts: [
          ...results,
          { Type: 'volume', Source: volume, Target: assistantHome, ReadOnly: lease.mode === 'ro', VolumeOptions: { NoCopy: true, Subpath: subpath } },
          { Type: 'volume', Source: wsVol, Target: '/workspace', ReadOnly: false },
          { Type: 'volume', Source: tmpVol, Target: '/tmp', ReadOnly: false },
          ...(tools?[{Type:'volume',Source:tools,Target:'/opt/agent-tools',ReadOnly:true}]:[]),
          ...skillMounts,
          ...(modelGatewayVol ? [{ Type: 'volume', Source: modelGatewayVol, Target: '/run/model-gateway', ReadOnly: true }] : []),
          ...projectToolMounts,
          ...(preparedSocket ? [preparedSocket.mount] : []),
        ] } });
    if (!made) {
      await this.runnerSocket?.cleanup(name);
      throw Object.assign(new ManagerError('assistant_computer_create_failed', 503), { detail: `image ${lease.image} not found` });
    }
    if (preparedSocket) {
      this.docker.registerRunnerEndpoint?.(name, { socketPath: preparedSocket.socketPath, token: preparedSocket.token });
    }
    await this.docker.request('POST', `/containers/${name}/start`);
    const health = typeof this.docker.waitForRunner === 'function'
      ? await this.docker.waitForRunner(name, {
        isAlive: async () => Boolean((await this.inspect(owner).catch(() => null))?.State?.Running),
      })
      : await this.docker.runner(name, { operation_id: randomBytes(24).toString('hex'), type: 'health' });
    if (!health?.ok || !health.result?.ready) throw new ManagerError('runner_not_ready');
    if (preparedSocket) await this.runnerSocket?.seal?.(preparedSocket);
  }
  held(owner, turn) {
    const lease = this.leases.get(owner);
    if (!lease) throw new ManagerError('assistant_computer_released', 410);
    const holder = lease.state === 'busy' ? lease.holders.get(turn) : null;
    if (!holder) throw new ManagerError('assistant_computer_not_acquired', 409);
    return { lease, holder };
  }
  renew(owner, input) {
    this.validate(owner);
    if (!input || Object.keys(input).some(k => k !== 'turn') || !turnPattern.test(input.turn || '')) throw new ManagerError('invalid_assistant_request', 400);
    const { lease, holder } = this.held(owner, input.turn);
    const now = Date.now();
    holder.renewed = now;
    lease.renewed = now;
    return { state: 'busy', renewed_at: holder.renewed };
  }
  /** One runner operation of the turn holding the computer. A command never outlives the removal of its container. */
  async output(owner,input) {
    this.validate(owner);
    if(!input||Object.keys(input).some(k=>!['turn','operation_id','offset'].includes(k))||!turnPattern.test(input.turn||'')||!idPattern.test(input.operation_id||'')||!Number.isSafeInteger(input.offset)||input.offset<0)throw new ManagerError('invalid_operation',400);
    this.held(owner,input.turn);
    const response=await this.docker.runner(this.name(owner),{type:'tail',operation_id:input.operation_id,offset:input.offset});
    this.held(owner,input.turn);
    if(!response.ok)throw new ManagerError('output_unavailable',503);
    return response.result;
  }
  async execute(owner, input) {
    this.validate(owner);
    let ssh = null;
    if (input && typeof input === 'object' && Object.hasOwn(input, 'ssh')) {
      const { ssh: grant, ...rest } = input;
      if (![...SSH_COMMAND_TYPES, ...SSH_AGENT_TYPES].includes(rest.request?.type)) throw new ManagerError('invalid_ssh_grant', 400);
      try { ssh = validSshGrant(grant); } catch { throw new ManagerError('invalid_ssh_grant', 400); }
      input = rest;
    }
    let secrets = null;
    if (input && typeof input === 'object' && Object.hasOwn(input, 'secrets')) {
      const { secrets: grant, ...rest } = input;
      if (![...SECRET_COMMAND_TYPES, ...SECRET_AGENT_TYPES].includes(rest.request?.type)) throw new ManagerError('invalid_secret_grant', 400);
      try { secrets = validSecretGrant(grant); } catch { throw new ManagerError('invalid_secret_grant', 400); }
      input = rest;
    }
    if (!input || Object.keys(input).some(k => !['turn', 'operation_id', 'request'].includes(k)) || !turnPattern.test(input.turn || '') || !idPattern.test(input.operation_id || '')) throw new ManagerError('invalid_operation', 400);
    const { lease, holder } = this.held(owner, input.turn);
    validateCall(input.request, lease.harness);
    const writing = ['command', 'assistant_write', 'assistant_archive_stage', 'assistant_archive_extract'].includes(input.request.type);
    if (writing && this.disk?.check()?.low) throw new ManagerError('disk_full', 507);
    const command = input.request.type === 'command';
    let runnerRequest = input.request;
    if (input.request.type === 'tasks_remove') {
      const otherWorkspaces = new Set();
      for (const other of lease.holders.values()) {
        if (other !== holder) for (const wsId of other.workspace_ids) otherWorkspaces.add(wsId);
      }
      if (input.request.entries.some(entry => !holder.workspace_ids.has(entry.name) || otherWorkspaces.has(entry.name))) {
        throw new ManagerError('invalid_runner_request', 400);
      }
    } else if (command) {
      const wsId = input.request.workspace_id || holder.workspace_id;
      holder.workspace_ids.add(wsId);
      runnerRequest = { ...input.request, workspace_id: wsId };
    } else if (typeof input.request.workspace_id === 'string' && idPattern.test(input.request.workspace_id)) {
      holder.workspace_ids.add(input.request.workspace_id);
    }
    const timeoutMs = command
      ? (input.request.timeout_ms ?? 10_000) + 30_000
      : input.request.type === 'assistant_archive_extract' ? 180_000 : 90_000;
    holder.inflight++; holder.renewed = Date.now(); lease.renewed = holder.renewed;
    try {
      const containerName = this.name(owner);
      if (ssh) {
        holder.sshTargets = ssh.targets;
        await this.syncSshConfig(lease);
      }
      return await this.docker.runner(containerName, { ...runnerRequest, operation_id: input.operation_id, ...(ssh ? { ssh } : {}), ...(secrets ? { secrets } : {}) }, timeoutMs);
    } catch (error) {
      if (lease.removed) throw new ManagerError('assistant_computer_released', 410);
      throw error;
    } finally { holder.inflight = Math.max(0, holder.inflight - 1); holder.renewed = Date.now(); lease.renewed = holder.renewed; }
  }
  /**
   * A turn ended. When other concurrent holders remain active on this container, only this turn's unshared
   * workspace_ids are reaped and SSH config is narrowed to the remaining holders. Only when the last active
   * holder releases does the container run a full catch-all reap, clear journal + SSH config, and become idle.
   */
  async release(owner, input) {
    this.validate(owner);
    if (!input || Object.keys(input).some(k => !['turn', 'remove'].includes(k)) || !turnPattern.test(input.turn || '') || input.remove !== undefined && typeof input.remove !== 'boolean') throw new ManagerError('invalid_assistant_request', 400);
    return this.lock(owner, async () => {
      const lease = this.leases.get(owner);
      if (!lease || lease.state !== 'busy' || !lease.holders.has(input.turn)) return { state: lease ? lease.state : 'removed', released: false };
      if (input.remove) { await this.discard(lease, 'released'); return { state: 'removed', released: true }; }
      const departing = lease.holders.get(input.turn);
      lease.holders.delete(input.turn);
      lease.exclusive = [...lease.holders.values()].some(h => h.exclusive);
      if (lease.holders.size > 0) {
        await this.reapHolders(lease, [departing]);
        return { state: 'busy', released: true };
      }
      if (lease.needsDiscardOnIdle) {
        await this.discard(lease, 'cleanup_tainted');
        return { state: 'removed', released: true };
      }
      // Last active holder released: without a workspace id the runner ends every process except init, the idle keeper and itself.
      const reaped = await this.docker.runner(this.name(owner), { operation_id: randomBytes(24).toString('hex'), type: 'reap' }).catch(error => ({ ok: false, error }));
      if (!reaped?.ok) { logFailure(`assistant computer ${owner} reap failed, removed`, reaped?.error || 'no detail'); await this.discard(lease, 'reap_failed'); return { state: 'removed', released: true }; }
      // The runner journal only serves retries within a turn; clearing it keeps the workspace for the next turn's work.
      await this.docker.runner(this.name(owner), { operation_id: randomBytes(24).toString('hex'), type: 'journal_clear' }).catch(error => logFailure(`assistant computer ${owner} journal clear failed`, error));
      if (this.runnerSocket?.clearSshConfig) {
        try {
          await this.sshLock(owner, () => this.runnerSocket.clearSshConfig(this.name(owner)));
          lease.sshConfigured = false;
        } catch (error) {
          logFailure(`assistant computer ${owner} ssh config clear failed, removed`, error);
          await this.discard(lease, 'ssh_clear_failed');
          return { state: 'removed', released: true };
        }
      }
      lease.state = 'idle'; lease.used = Date.now(); lease.renewed = lease.used;
      return { state: 'idle', released: true };
    });
  }
  async remove(owner, reason = 'removed') {
    this.validate(owner);
    const lease = this.leases.get(owner);
    if (lease) await this.discard(lease, reason);
    else {
      // Without a lease the container may still be going away from an earlier discard (the lease leaves the map first).
      // Wait for that removal: a second DELETE meanwhile gets Docker's 409 "removal already in progress", and the caller
      // (the control plane's sweep, a console clear, retention) would fail although the computer is gone.
      await this.removing.get(owner);
      const cname = this.name(owner);
      this.docker.unregisterRunnerEndpoint?.(cname);
      if (await this.inspect(owner).catch(() => null)) await this.docker.request('DELETE', `/containers/${cname}?force=true`);
      await this.runnerSocket?.cleanup(cname);
      await this.removeScratchVolumes(owner);
    }
    return { owner, state: 'removed' };
  }
  /** After a control plane restart: only the turns it still runs keep their computers/holders. */
  async reconcile(input) {
    if (!input || Object.keys(input).some(k => k !== 'turns') || !Array.isArray(input.turns) || input.turns.length > 10_000 || input.turns.some(t => !turnPattern.test(t || ''))) throw new ManagerError('invalid_assistant_request', 400);
    // A lease being created for a turn that is not kept is removed too; its acquire removes the container once it exists.
    const keep = new Set(input.turns);
    const toDiscard = [];
    const toPrune = [];
    for (const lease of this.leases.values()) {
      if (lease.state === 'creating') {
        if (![...lease.holders.keys()].some(t => keep.has(t))) toDiscard.push(lease);
        continue;
      }
      if (lease.state !== 'busy') {
        toDiscard.push(lease);
        continue;
      }
      const alive = [...lease.holders.keys()].filter(t => keep.has(t));
      if (!alive.length) toDiscard.push(lease);
      else if (alive.length < lease.holders.size) toPrune.push(lease);
    }
    let removed = toDiscard.length;
    await Promise.all([
      ...toDiscard.map(lease => this.discard(lease, 'reconciled')),
      ...toPrune.map(lease => this.lock(lease.owner, async () => {
        if (this.leases.get(lease.owner) !== lease || lease.state !== 'busy') return;
        const dead = [...lease.holders.values()].filter(h => !keep.has(h.turn));
        if (!dead.length) return;
        if (dead.length === lease.holders.size) {
          await this.discard(lease, 'reconciled');
          removed++;
          return;
        }
        for (const h of dead) lease.holders.delete(h.turn);
        lease.exclusive = [...lease.holders.values()].some(h => h.exclusive);
        await this.reapHolders(lease, dead);
      })),
    ]);
    return { removed };
  }
  /** Every few seconds: idle timers, abandoned holders/turns and containers idle past their lifetime. */
  async check() {
    const { idle_minutes: idle, max_lifetime_minutes: lifetime } = await this.settings(), now = Date.now();
    this.waiting = this.waiting.filter(t => now - t.seen < ticketMs);
    const expired = [];
    const toPrune = [];
    for (const lease of this.leases.values()) {
      if (lease.state === 'idle' && (lease.needsDiscardOnIdle || now - lease.used >= idle * 60_000 || now - lease.created >= lifetime * 60_000)) {
        expired.push([lease, lease.needsDiscardOnIdle ? 'cleanup_tainted' : now - lease.used >= idle * 60_000 ? 'idle' : 'lifetime']);
      } else if (lease.state === 'busy') {
        const abandoned = [...lease.holders.values()].filter(h => !h.inflight && now - h.renewed >= abandonAfterMs);
        if (abandoned.length && abandoned.length === lease.holders.size) expired.push([lease, 'abandoned']);
        else if (abandoned.length) toPrune.push(lease);
      }
    }
    let discarded = expired.length;
    await Promise.all([
      ...expired.map(([lease, reason]) => this.discard(lease, reason)),
      ...toPrune.map(lease => this.lock(lease.owner, async () => {
        if (this.leases.get(lease.owner) !== lease || lease.state !== 'busy') return;
        const checkNow = Date.now();
        const abandoned = [...lease.holders.values()].filter(h => !h.inflight && checkNow - h.renewed >= abandonAfterMs);
        if (!abandoned.length) return;
        if (abandoned.length === lease.holders.size) {
          await this.discard(lease, 'abandoned');
          discarded++;
          return;
        }
        for (const h of abandoned) lease.holders.delete(h.turn);
        lease.exclusive = [...lease.holders.values()].some(h => h.exclusive);
        await this.reapHolders(lease, abandoned);
      })),
    ]);
    return discarded;
  }
  /** On start: assistant containers and their ephemeral scratch volumes of this deployment are left from before and removed, never reused. */
  async recover() {
    const filters = encodeURIComponent(JSON.stringify({ label: [`department.bot.deployment=${this.deployment}`, 'department.bot.kind=assistant'] }));
    const containers = await this.docker.request('GET', `/containers/json?all=1&filters=${filters}`) || [];
    for (const container of containers) {
      const cname = container.Names?.[0]?.replace(/^\//, '') || null;
      if (cname) this.docker.unregisterRunnerEndpoint?.(cname);
      await this.docker.request('DELETE', `/containers/${container.Id}?force=true`).catch(error => logFailure('leftover assistant computer removal failed', error));
      if (cname) await this.runnerSocket?.cleanup(cname);
    }
    for (const kind of ['assistant-workspace', 'assistant-tmp']) {
      const volFilters = encodeURIComponent(JSON.stringify({ label: [`department.bot.deployment=${this.deployment}`, `department.bot.kind=${kind}`] }));
      const listed = await this.docker.request('GET', `/volumes?filters=${volFilters}`).catch(() => null);
      for (const vol of listed?.Volumes ?? []) {
        await this.docker.request('DELETE', `/volumes/${encodeURIComponent(vol.Name)}?force=true`).catch(error => logFailure(`leftover ${kind} volume ${vol.Name} removal failed`, error));
      }
    }
    await this.removeNetwork();
    return containers.length;
  }
  async shutdown() { await Promise.all([...this.leases.values()].map(lease => this.discard(lease, 'manager_stopped'))); await Promise.all([...this.removing.values()]); await this.removeNetwork(); }
}
