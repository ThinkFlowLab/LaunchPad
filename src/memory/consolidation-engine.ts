import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Row, Store } from '../storage/database.js';
import type { Manager } from '../projects/service.js';
import type { ManagementService } from '../management/service.js';
import type { ChannelService } from '../channels/service.js';
import type { AssistantComputerService } from '../service-roles/assistant-computers.js';
import { ownerId as assistantOwnerId } from '../service-roles/assistant-computers.js';
import { personFence } from '../management/agent.js';
import { repositoryConcurrency } from '../app/settings.js';
import { configuredRedactor } from '../core/redaction.js';
import { fail, HttpError, randomId, type Json } from '../core/security.js';
import { Redactor, stop, TaskError } from '../agent/common.js';
import { openModel, readVisibleModel, servesProject, type RuntimeModel } from '../agent/model.js';
import { oldSql } from '../db/old-sql.js';
import { runAgent, type AgentServices, type AgentSpec } from '../agent/runtime.js';
import { Workspace } from '../agent/workspace.js';
import { assistantResultOwner, projectResultOwner, ResultSession, resultScope } from '../agent/tool-results.js';
import { roleHarness } from '../roles/harness.js';
import { groupAssistant, managementAssistant, modelGaps, serviceRole } from '../service-roles/roles.js';
import { scopeProjects } from '../channels/service-bindings.js';
import { assertCurrent, resolvePrincipalActor, type ActorContext } from '../identity/authorization.js';
import {
  beginConsolidationRun,
  consolidationSettings,
  consolidationStaggerKey,
  evaluateConsolidationWindow,
  finishConsolidationRun,
  getConsolidationState,
  hasNightlyRunForDay,
  interruptConsolidationRuns,
  isConsolidationEnabledForScope,
  listConsolidationRuns,
  parsePersonalScopeId,
  personalScopeId,
  runningConsolidationRun,
  type ConsolidationFileChange,
  type ConsolidationRunRow,
  type ConsolidationScopeKind,
  type ConsolidationSettings,
  type ConsolidationStateRow,
  type ConsolidationTrigger,
} from './consolidation-storage.js';
import {
  createGroupConsolidationExecutor,
  createMutationTracker,
  createPersonalConsolidationExecutor,
  createProjectConsolidationExecutor,
  groupConsolidationTools,
  listBoundPersonalPrivateChats,
  personalConsolidationTools,
  projectConsolidationTools,
  type ConsolidationMutationTracker,
} from './consolidation-tools.js';
import {
  AssistantMemoryStaging,
  ProjectNotesStaging,
  type ConsolidationStagingHandle,
} from './consolidation-staging.js';
import { executeSubmitFeedback, feedbackGuidance, isFeedbackEnabled, SUBMIT_FEEDBACK_TOOL_NAME, submitFeedbackTool } from '../feedback/tool.js';
import { RecentToolTracker } from '../feedback/snapshot.js';
import { withProfileIsolation, sanitizeToolArguments, scrubProfileData, type ProfileIsolationContext } from '../identity/profile/isolation.js';
import { loadStoredProfile } from '../identity/profile/repository.js';
import { resolvePresentation } from '../identity/profile/resolver.js';
import { privatePresentationContext } from '../identity/profile/presentation.js';
import { channelAll, channelGet } from '../channels/repo.js';
import {
  consolidationRunRetentionWindow,
  consolidationRunsRetentionDays,
  projectDispatchRetentionWindow,
  retentionSettings,
} from '../storage/retention.js';

const CONSOLIDATION_PROMPT_PATH = resolve(import.meta.dirname, '../../docs/prompts/memory-consolidation.md');

export function loadConsolidationPrompt(): string {
  return readFileSync(CONSOLIDATION_PROMPT_PATH, 'utf8').trim();
}

export interface ConsolidationSubmission {
  summary: string;
  changed_files?: string[];
  deleted_files?: string[];
  notes?: string;
}

export interface ResolvedConsolidationModel {
  model: RuntimeModel;
  source: 'scope' | 'global' | 'inherited';
}

export type ConsolidationModelResolution =
  | ResolvedConsolidationModel
  | { unavailable: string; detail: string };

/**
 * Resolves the model for a consolidation run without ever silently downgrading or switching models:
 *   scope override model -> global default consolidation model -> subject's own existing model.
 * If an explicit override is set and unavailable/unkeyed/unauthorized, returns `{ unavailable }` directly.
 */
export async function resolveConsolidationModel(
  store: Store,
  scopeKind: ConsolidationScopeKind,
  scopeId: string,
  state?: ConsolidationStateRow,
  globalSettings: ConsolidationSettings = consolidationSettings(store),
): Promise<ConsolidationModelResolution> {
  state ??= await getConsolidationState(store, scopeKind, scopeId);
  const tryOpen = (row: Row | undefined, source: 'scope' | 'global' | 'inherited'): ConsolidationModelResolution => {
    if (!row) return { unavailable: 'model_unavailable', detail: 'Selected consolidation model does not exist or is not authorized for this scope.' };
    if (!row.api_key) return { unavailable: 'model_unavailable', detail: `Model ${row.model_name} has no API key configured.` };
    try {
      return { model: openModel(store, row), source };
    } catch (error) {
      return { unavailable: 'model_unavailable', detail: error instanceof Error ? error.message : 'model_unavailable' };
    }
  };

  if (scopeKind === 'project') {
    if (state.model_id) {
      return tryOpen(await readVisibleModel(store, scopeId, state.model_id), 'scope');
    }
    if (globalSettings.model_id) {
      return tryOpen(await readVisibleModel(store, scopeId, globalSettings.model_id), 'global');
    }
    // Subject's own model: reviewer role model first, else project default policy model.
    let roleModelId: string | null = null;
    const [saved] = await store.pg.sql`SELECT (SELECT config FROM role_config_heads WHERE repository_id=${scopeId}) AS value,
      (SELECT model_id FROM policies WHERE repository_id=${scopeId}) AS policy_model`;
    try {
      const roles = saved?.value ? JSON.parse(String(saved.value))?.roles : null;
      const reviewer = Array.isArray(roles) ? roles.find((r: any) => r?.role_id === 'reviewer') : null;
      if (typeof reviewer?.model_profile_ref?.model_id === 'string' && reviewer.model_profile_ref.model_id) {
        roleModelId = reviewer.model_profile_ref.model_id;
      }
    } catch { /* ignore */ }
    const modelId = roleModelId ?? (saved?.policy_model ? String(saved.policy_model) : null);
    if (!modelId) return { unavailable: 'model_unavailable', detail: 'No project model configured.' };
    return tryOpen(await readVisibleModel(store, scopeId, modelId), 'inherited');
  }

  if (scopeKind === 'group_assistant') {
    const binding = (await channelGet(store, 'SELECT * FROM channel_service_bindings WHERE chat_id=? AND enabled=1', scopeId));
    if (!binding) return { unavailable: 'channel_service_binding_disabled', detail: 'Group assistant binding is disabled.' };
    const projects = scopeProjects(store, String(binding.principal_id));
    if (!projects.length) return { unavailable: 'channel_service_scope_paused', detail: 'Group binding has no active projects.' };
    const checkGroupModel = async (modelId: string, source: 'scope' | 'global' | 'inherited'): Promise<ConsolidationModelResolution> => {
      const row = await oldSql(store.pg).get('SELECT * FROM models WHERE id=?', modelId) as Row | undefined;
      if (!row) return { unavailable: 'model_unavailable', detail: 'Configured model not found.' };
      if (modelGaps(store, row.id, projects).length) {
        return { unavailable: 'model_unavailable', detail: `Model ${row.model_name} is not authorized for all projects in group scope.` };
      }
      return tryOpen(row, source);
    };
    if (state.model_id) return checkGroupModel(state.model_id, 'scope');
    if (globalSettings.model_id) return checkGroupModel(globalSettings.model_id, 'global');
    if (!binding.model_id) return { unavailable: 'model_unavailable', detail: 'Group assistant has no model configured.' };
    return checkGroupModel(String(binding.model_id), 'inherited');
  }

  // personal_assistant: shared models only (never borrows a project-owned model).
  const checkSharedModel = async (modelId: string, source: 'scope' | 'global' | 'inherited'): Promise<ConsolidationModelResolution> => {
    const row = await oldSql(store.pg).get('SELECT * FROM models WHERE id=? AND repository_id IS NULL', modelId) as Row | undefined;
    return tryOpen(row, source);
  };
  if (state.model_id) return checkSharedModel(state.model_id, 'scope');
  if (globalSettings.model_id) return checkSharedModel(globalSettings.model_id, 'global');
  const role = serviceRole(store, managementAssistant);
  if (!role?.enabled || !role.model_id) {
    return { unavailable: 'model_unavailable', detail: 'Management assistant has no shared model configured.' };
  }
  return checkSharedModel(String(role.model_id), 'inherited');
}

export async function isPersonalAssistantEligible(store: Store, management: ManagementService, actor: ActorContext): Promise<boolean> {
  try {
    if (management.user(actor).role === 'super_admin') return true;
    if ((await management.pendingRepositories(actor)).length > 0) return true;
    for (const project of management.projects(actor)) {
      try { await management.scope(actor, project, 'tasks.write'); return true; }
      catch (error) { if (error instanceof HttpError && error.status === 403) continue; throw error; }
    }
    return false;
  } catch {
    return false;
  }
}

export interface ConsolidationCandidate {
  scope_kind: ConsolidationScopeKind;
  scope_id: string;
}

export interface ConsolidationEngineDeps {
  store: Store;
  manager?: Manager;
  management: ManagementService;
  channels?: ChannelService;
  assistants?: AssistantComputerService;
  engine?: { working(repositoryId: string): Promise<unknown>[] };
  projects?: { isRemoving(repositoryId: string): boolean };
  clock?: () => number;
  tickMs?: number;
  firstDelayMs?: number;
  /** Optional override for unit tests that verify scheduler/deferral/tools without launching Pi subprocesses. */
  runner?: (ctx: ConsolidationRunContext) => Promise<ConsolidationSubmission>;
}

export interface ConsolidationRunContext {
  run: ConsolidationRunRow;
  scope_kind: ConsolidationScopeKind;
  scope_id: string;
  model: RuntimeModel;
  system: string;
  prompt: string;
  tools: Json[];
  execute: (name: string, args: unknown) => Promise<Json>;
  guard: () => Promise<void>;
  signal: AbortSignal;
  mutations: ConsolidationMutationTracker;
}

function validateSubmission(args: unknown): ConsolidationSubmission {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return fail(400, 'invalid_consolidation_submission');
  const input = args as Record<string, unknown>;
  if (typeof input.summary !== 'string' || !input.summary.trim()) return fail(400, 'invalid_consolidation_submission');
  const strList = (val: unknown) => Array.isArray(val) ? val.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).slice(0, 500) : [];
  return {
    summary: input.summary.trim().slice(0, 4000),
    changed_files: strList(input.changed_files),
    deleted_files: strList(input.deleted_files),
    ...(typeof input.notes === 'string' && input.notes.trim() ? { notes: input.notes.trim().slice(0, 2000) } : {}),
  };
}

function scopeKey(kind: ConsolidationScopeKind, id: string): string {
  return `${kind}:${id}`;
}

/**
 * Pure internal background Nightly Memory Consolidation engine.
 * - Fixed exclusively to the Pi harness (no other backends).
 * - Enabled by default (`enabled: true`), no incremental activity gate, no artificial per-run turn/token/wall limits.
 * - No default-branch code checkout on projects; allows deletion; supports full-history read-only inspection.
 * - Zero external side effects (no Feishu messages, no GitHub writes, no user schedules).
 */
export class MemoryConsolidationService {
  readonly active = new Map<string, { runId: string; controller: AbortController; promise: Promise<ConsolidationRunRow | null>; pendingCount: () => number }>();
  private timer?: ReturnType<typeof setInterval>;
  private first?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private ticking = false;

  constructor(readonly deps: ConsolidationEngineDeps) {
    // Runs a stopped process left running fail as interrupted before any run of this process starts (tick, triggerManual).
    this.ready = interruptConsolidationRuns(deps.store);
    this.ready.catch(error => console.error('[memory-consolidation] marking interrupted runs failed:', error));
  }
  private readonly ready: Promise<number>;

  private now(): number {
    return this.deps.clock?.() ?? Date.now();
  }

  start(): void {
    if (this.timer || this.stopped) return;
    const tickMs = this.deps.tickMs ?? 60_000;
    const firstDelay = this.deps.firstDelayMs ?? 15_000;
    this.first = setTimeout(() => { void this.tick().catch(err => console.error('[memory-consolidation] tick failed:', err)); }, firstDelay);
    this.first.unref?.();
    this.timer = setInterval(() => { void this.tick().catch(err => console.error('[memory-consolidation] tick failed:', err)); }, tickMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.first);
    clearInterval(this.timer);
    this.timer = undefined;
    for (const entry of this.active.values()) {
      entry.controller.abort(new TaskError('consolidation_stopped', 'cancelled'));
    }
    await Promise.allSettled([...this.active.values()].map(entry => entry.promise));
  }

  /** Running consolidation promises for a given repository, so project deletion waits cleanly before dropping rows/notes. */
  workingForProject(repositoryId: string): Promise<unknown>[] {
    const entry = this.active.get(scopeKey('project', repositoryId));
    return entry ? [entry.promise] : [];
  }

  /** Cancels any running consolidation for a specific scope (used by manual stop, project removal, and group unbind). */
  async stopScope(scopeKind: ConsolidationScopeKind, scopeId: string): Promise<{ stopped: boolean; run: ConsolidationRunRow | null }> {
    const key = scopeKey(scopeKind, scopeId);
    const entry = this.active.get(key);
    const current = await runningConsolidationRun(this.deps.store, scopeKind, scopeId);
    if (!entry && !current) return { stopped: false, run: null };
    if (entry) {
      entry.controller.abort(new TaskError('consolidation_cancelled', 'cancelled'));
    }
    if (current) {
      const discarded = entry?.pendingCount?.() ?? 0;
      const updated = await finishConsolidationRun(this.deps.store, current.id, {
        status: 'cancelled',
        error_code: 'consolidation_cancelled',
        ...(discarded > 0 ? { error_detail: `已手动停止本轮记忆整理（已丢弃 ${discarded} 项未提交暂存变更，正式笔记未被修改）。` } : {}),
        finished_at: new Date(this.now()).toISOString(),
      });
      return { stopped: true, run: updated };
    }
    return { stopped: true, run: null };
  }

  /** Lists all active consolidation candidates across all three tracks (no incremental activity threshold). */
  async enumerateCandidates(): Promise<ConsolidationCandidate[]> {
    const { store, management } = this.deps;
    const candidates: ConsolidationCandidate[] = [];

    // 1. Enabled projects
    for (const row of await store.pg.sql`SELECT r.id FROM repositories r JOIN policies p ON p.repository_id=r.id WHERE p.enabled=1 ORDER BY r.id`) {
      candidates.push({ scope_kind: 'project', scope_id: String(row.id) });
    }

    // 2. Active bound Feishu groups
    for (const row of await channelAll(store,
      "SELECT b.chat_id FROM channel_service_bindings b JOIN channel_chats h ON h.id=b.chat_id WHERE b.enabled=1 AND h.chat_type='group' AND h.state='active' ORDER BY b.chat_id",
    )) {
      candidates.push({ scope_kind: 'group_assistant', scope_id: String(row.chat_id) });
    }

    // 3. Eligible active human users (per distinct tenant HOME scope, default '' for platform scope)
    {
      const humans = store.directory.principals().filter(p => store.directory.activePerson(p.id)).map(p => p.id).sort();
      // Every person's HOME and conversation tenants, in one read.
      const seen = new Map<string, Set<string>>(humans.map(id => [id, new Set([''])]));
      if (humans.length) for (const row of await store.pg.sql`SELECT subject AS principal_id, tenant FROM assistant_homes
          WHERE kind='person' AND subject=ANY(${humans}::text[])
        UNION SELECT principal_id, tenant_id FROM management_conversations
          WHERE principal_id=ANY(${humans}::text[]) AND deleted_at IS NULL AND scope NOT LIKE 'onboarding:%'`) {
        const tenant = String(row.tenant ?? '');
        if (!tenant.startsWith('tenants:')) seen.get(String(row.principal_id))?.add(tenant);
      }
      for (const principalId of humans) {
        for (const tenant of seen.get(principalId)!) {
          try {
            const actor = resolvePrincipalActor(store, principalId, tenant || null, undefined, 'web');
            if (await isPersonalAssistantEligible(store, management, actor)) {
              candidates.push({ scope_kind: 'personal_assistant', scope_id: personalScopeId(principalId, tenant) });
            }
          } catch { /* principal has no active access in this tenant */ }
        }
      }
    }

    return candidates;
  }

  /** Whether real-time work is currently occupying this scope (nightly runs yield and retry later in the window). */
  async isScopeBusyForNightly(scopeKind: ConsolidationScopeKind, scopeId: string): Promise<boolean> {
    const { store, engine, projects } = this.deps;
    if (scopeKind === 'project') {
      if (projects?.isRemoving(scopeId)) return true;
      const activeCount = engine?.working(scopeId).length ?? 0;
      return activeCount >= await repositoryConcurrency(store, scopeId);
    }
    if (scopeKind === 'group_assistant') {
      return !!(await channelGet(store, "SELECT 1 FROM channel_service_turns WHERE chat_id=? AND state='running'", scopeId));
    }
    const { principalId } = parsePersonalScopeId(scopeId);
    return (await store.pg.sql`SELECT 1 FROM management_messages m JOIN management_conversations c ON c.id=m.conversation_id
      WHERE c.principal_id=${principalId} AND c.deleted_at IS NULL AND m.state IN ('pending','running') LIMIT 1`).length > 0;
  }

  /** One scheduler tick: checks nightly window, enumerates eligible subjects, yields to real-time work, respects concurrency cap. */
  async tick(): Promise<{ launched: number; skipped: number; deferred: number }> {
    if (this.stopped || this.ticking) return { launched: 0, skipped: 0, deferred: 0 };
    this.ticking = true;
    let launched = 0, skipped = 0, deferred = 0;
    try {
      await this.ready;
      const settings = consolidationSettings(this.deps.store);
      if (!settings.enabled) return { launched, skipped, deferred };
      const nowMs = this.now();
      const { inWindow, logicalDay } = evaluateConsolidationWindow(nowMs, settings);
      if (!inWindow) return { launched, skipped, deferred };

      const candidates: ConsolidationCandidate[] = [];
      for (const c of await this.enumerateCandidates()) {
        if (!await isConsolidationEnabledForScope(this.deps.store, c.scope_kind, c.scope_id)) continue;
        if (this.active.has(scopeKey(c.scope_kind, c.scope_id))) continue;
        if (await hasNightlyRunForDay(this.deps.store, c.scope_kind, c.scope_id, logicalDay)) continue;
        candidates.push(c);
      }
      candidates.sort((a, b) => consolidationStaggerKey(logicalDay, a.scope_kind, a.scope_id).localeCompare(consolidationStaggerKey(logicalDay, b.scope_kind, b.scope_id)));

      for (const candidate of candidates) {
        if (this.stopped) break;
        if (this.active.size >= settings.max_concurrency) break;
        if (await this.isScopeBusyForNightly(candidate.scope_kind, candidate.scope_id)) {
          deferred++;
          continue;
        }
        const started = await this.launch(candidate.scope_kind, candidate.scope_id, 'nightly', logicalDay);
        if (started === 'skipped') skipped++;
        else if (started === 'launched') launched++;
      }
    } finally {
      this.ticking = false;
    }
    return { launched, skipped, deferred };
  }

  /** Starts a manual consolidation pass immediately for one subject (returns the run record). */
  async triggerManual(scopeKind: ConsolidationScopeKind, scopeId: string): Promise<ConsolidationRunRow> {
    await this.ready;
    const key = scopeKey(scopeKind, scopeId);
    if (this.active.has(key) || await runningConsolidationRun(this.deps.store, scopeKind, scopeId)) {
      fail(409, 'consolidation_already_running');
    }
    const settings = consolidationSettings(this.deps.store);
    const { logicalDay } = evaluateConsolidationWindow(this.now(), settings);
    const resolved = await resolveConsolidationModel(this.deps.store, scopeKind, scopeId, undefined, settings);
    if ('unavailable' in resolved) {
      const skipped = await beginConsolidationRun(this.deps.store, {
        scope_kind: scopeKind,
        scope_id: scopeId,
        logical_day: logicalDay,
        trigger: 'manual',
        model_id: null,
        started_at: new Date(this.now()).toISOString(),
        initial_status: 'skipped',
        error_code: resolved.unavailable,
        error_detail: resolved.detail,
      });
      return skipped!;
    }
    const run = await beginConsolidationRun(this.deps.store, {
      scope_kind: scopeKind,
      scope_id: scopeId,
      logical_day: logicalDay,
      trigger: 'manual',
      model_id: resolved.model.id,
      started_at: new Date(this.now()).toISOString(),
    });
    if (!run) fail(409, 'consolidation_already_running');
    this.startExecution(run!, resolved.model);
    return run!;
  }

  private async launch(
    scopeKind: ConsolidationScopeKind,
    scopeId: string,
    trigger: ConsolidationTrigger,
    logicalDay: string,
  ): Promise<'launched' | 'skipped' | 'busy'> {
    const key = scopeKey(scopeKind, scopeId);
    if (this.active.has(key)) return 'busy';
    const settings = consolidationSettings(this.deps.store);
    const resolved = await resolveConsolidationModel(this.deps.store, scopeKind, scopeId, undefined, settings);
    if ('unavailable' in resolved) {
      await beginConsolidationRun(this.deps.store, {
        scope_kind: scopeKind,
        scope_id: scopeId,
        logical_day: logicalDay,
        trigger,
        model_id: null,
        started_at: new Date(this.now()).toISOString(),
        initial_status: 'skipped',
        error_code: resolved.unavailable,
        error_detail: resolved.detail,
      });
      return 'skipped';
    }
    const run = await beginConsolidationRun(this.deps.store, {
      scope_kind: scopeKind,
      scope_id: scopeId,
      logical_day: logicalDay,
      trigger,
      model_id: resolved.model.id,
      started_at: new Date(this.now()).toISOString(),
    });
    if (!run) return 'busy';
    this.startExecution(run, resolved.model);
    return 'launched';
  }

  private startExecution(run: ConsolidationRunRow, model: RuntimeModel): void {
    const key = scopeKey(run.scope_kind, run.scope_id);
    const controller = new AbortController();
    let activeStaging: ConsolidationStagingHandle | undefined;
    const bindStaging = (handle: ConsolidationStagingHandle) => { activeStaging = handle; };
    const promise = this.executeRun(run, model, controller.signal, bindStaging)
      .catch(error => {
        console.error(`[memory-consolidation] unhandled failure for ${key}:`, error instanceof Error ? error.message : error);
        return null;
      })
      .finally(() => {
        if (this.active.get(key)?.runId === run.id) this.active.delete(key);
      });
    this.active.set(key, { runId: run.id, controller, promise, pendingCount: () => activeStaging?.pendingCount() ?? 0 });
  }

  private async executeRun(
    run: ConsolidationRunRow,
    model: RuntimeModel,
    signal: AbortSignal,
    bindStaging: (handle: ConsolidationStagingHandle) => void,
  ): Promise<ConsolidationRunRow | null> {
    const { store } = this.deps;
    const mutations = createMutationTracker();
    const redactor = new Redactor();
    redactor.add(model.key);
    let currentStaging: ConsolidationStagingHandle | undefined;
    const registerStaging = (handle: ConsolidationStagingHandle) => {
      currentStaging = handle;
      bindStaging(handle);
    };

    const checkBase = async () => {
      if (this.stopped || signal.aborted) fail(409, 'consolidation_cancelled');
      const [current] = await store.pg.sql`SELECT status FROM memory_consolidation_runs WHERE id=${run.id}`;
      if (!current || current.status !== 'running') fail(409, 'consolidation_cancelled');
    };

    try {
      const submission = run.scope_kind === 'project'
        ? await this.runProject(run, model, signal, redactor, checkBase, mutations, registerStaging)
        : run.scope_kind === 'group_assistant'
          ? await this.runGroup(run, model, signal, redactor, checkBase, mutations, registerStaging)
          : await this.runPersonal(run, model, signal, redactor, checkBase, mutations, registerStaging);

      // Final guard check before recording completed state
      await checkBase();
      const cleanedSummary = configuredRedactor(store).text(redactor.text(submission.summary)).slice(0, 4000);
      return await finishConsolidationRun(store, run.id, {
        status: 'completed',
        model_id: model.id,
        summary: cleanedSummary,
        changed_files: mutations.changed(),
        deleted_files: mutations.deleted(),
        finished_at: new Date(this.now()).toISOString(),
      });
    } catch (error) {
      const [existing] = await store.pg.sql`SELECT status FROM memory_consolidation_runs WHERE id=${run.id}`;
      if (!existing || existing.status === 'cancelled') return null;
      const code = error instanceof HttpError || error instanceof TaskError
        ? error.code
        : typeof (error as { code?: unknown })?.code === 'string' && /^[a-z0-9_]+$/.test(String((error as { code?: unknown }).code))
          ? String((error as { code?: unknown }).code)
          : 'consolidation_failed';
      const cancelled = code === 'consolidation_cancelled' || code === 'consolidation_stopped' || code === 'harness_cancelled' || signal.aborted;
      const httpDetail = error instanceof HttpError && error.detail
        ? (typeof error.detail === 'string'
          ? error.detail
          : typeof (error.detail as { message?: unknown })?.message === 'string'
            ? String((error.detail as { message?: unknown }).message)
            : '')
        : '';
      const baseDetail = error instanceof TaskError && error.detail
        ? error.detail
        : httpDetail || (error instanceof Error ? error.message : String(error));
      const discarded = currentStaging?.pendingCount() ?? 0;
      const rawDetail = discarded > 0 && !baseDetail.includes('已丢弃') && !baseDetail.toLowerCase().includes('discarded')
        ? `${baseDetail ? baseDetail + ' ' : ''}（已丢弃 ${discarded} 项未提交暂存变更，正式笔记未被修改）`
        : baseDetail;
      const detail = configuredRedactor(store).text(redactor.text(rawDetail)).slice(0, 1000);
      return await finishConsolidationRun(store, run.id, {
        status: cancelled ? 'cancelled' : 'failed',
        model_id: model.id,
        changed_files: mutations.changed(),
        deleted_files: mutations.deleted(),
        error_code: cancelled ? 'consolidation_cancelled' : code,
        error_detail: detail || null,
        finished_at: new Date(this.now()).toISOString(),
      });
    }
  }

  private withFeedback(input: {
    run: ConsolidationRunRow;
    model: RuntimeModel;
    system: string;
    tools: Json[];
    execute: (name: string, args: unknown) => Promise<Json>;
    redactor: Redactor;
    repositoryId: string | null;
    repositoryFullName?: string | null;
    permissions?: Json | null;
    scopeSummary: Json;
    environmentProfile: 'workspace' | 'assistant';
  }): { system: string; tools: Json[]; execute: (name: string, args: unknown) => Promise<Json> } {
    const { store } = this.deps;
    const enabled = isFeedbackEnabled(store);
    const system = enabled ? `${input.system}\n\n${feedbackGuidance}` : input.system;
    const tools = enabled ? [...input.tools, submitFeedbackTool as unknown as Json] : input.tools;
    const startedAt = new Date(this.now()).toISOString();
    const recentTools = new RecentToolTracker(20);
    const driver = roleHarness('pi');
    const execute = async (name: string, args: unknown): Promise<Json> => {
      if (name === SUBMIT_FEEDBACK_TOOL_NAME) {
        const res = await executeSubmitFeedback({
          store,
          idempotencyScope: 'memory_consolidation:' + input.run.id,
          extraSecrets: input.redactor.values,
          now: () => this.now(),
          snapshot: () => ({
            source_kind: 'memory_consolidation',
            untrusted_context: false,
            repository_id: input.repositoryId,
            repository_full_name: input.repositoryFullName ?? null,
            scope_summary: input.scopeSummary,
            role: {
              role_id: 'memory-consolidation',
              role_name: 'Memory Consolidation',
              kind: 'controller',
              system_prompt: system,
              permissions: input.permissions ?? null,
              offered_tools: tools.map(t => String((t as { function?: { name?: string } })?.function?.name ?? '')).filter(Boolean),
            },
            model: {
              id: input.model.id,
              name: input.model.model,
              version: input.model.version,
              source: 'memory_consolidation',
              api_url: input.model.url,
              interface_type: input.model.protocol?.interface_type ?? null,
            },
            harness: {
              id: 'pi',
              version: driver.version,
              environment: input.environmentProfile,
            },
            execution: {
              consolidation_run_id: input.run.id,
              consolidation_scope_kind: input.run.scope_kind,
              consolidation_scope_id: input.run.scope_id,
              conversation_id: input.run.scope_kind === 'group_assistant' ? input.run.scope_id : null,
              started_at: startedAt,
              recent_tools: recentTools.snapshot(),
            },
          }),
        }, args);
        recentTools.record(name, res.accepted ? 'ok' : 'error', res.error ?? null);
        return res as unknown as Json;
      }
      const out = await input.execute(name, args);
      const errCode = out && typeof out === 'object' && 'error' in out && typeof (out as { error?: unknown }).error === 'string'
        ? (out as { error: string }).error
        : null;
      recentTools.record(name, errCode ? 'error' : 'ok', errCode);
      return out;
    };
    return { system, tools, execute };
  }

  private async runPiSession(input: {
    run: ConsolidationRunRow;
    model: RuntimeModel;
    system: string;
    prompt: string;
    tools: Json[];
    execute: (name: string, args: unknown) => Promise<Json>;
    guard: () => Promise<void>;
    signal: AbortSignal;
    redactor: Redactor;
    workspace: Workspace;
    resultOwner: () => string;
    taskRow: Row;
    projectId: string;
    tenantId: string;
    principalRef: string;
    environmentProfile: 'workspace' | 'assistant';
    staging: ConsolidationStagingHandle;
  }): Promise<ConsolidationSubmission> {
    const { store } = this.deps;
    const driver = roleHarness('pi');
    const token = randomId();
    input.redactor.add(token);
    const binding = `consolidation:${input.run.id}`;
    const results = new ResultSession(
      store,
      resultScope(store, input.taskRow),
      input.resultOwner,
      input.guard,
      input.redactor.values,
      () => false,
    );
    const wrappedExecute = (name: string, args: unknown) =>
      results.execute(name, args, () => input.execute(name, args), true);

    // Unified passthrough model gateway keeps long-lived API keys inside the control plane and records exact billing
    // in model_requests across all three supported model protocols (Chat Completions, Responses, Anthropic Messages).
    const spec: AgentSpec<ConsolidationSubmission> = {
      store,
      task: input.taskRow,
      redactor: input.redactor,
      guard: input.guard,
      executionSignal: input.signal,
      cancelSignal: input.signal,
      model: input.model,
      requestPrefix: `consolidation:${input.run.id}:`,
      system: input.system,
      prompt: input.prompt,
      tools: input.tools,
      execute: wrappedExecute,
      resultSession: results,
      finish: {
        name: 'finish_consolidation',
        validate: args => validateSubmission(args),
      },
      onTurnEnd: turn => {
        if (input.staging.hasPending()) {
          stop('consolidation_not_finished', 'failed', '记忆整理会话未调用 finish_consolidation 收口，已丢弃全部暂存变更，正式笔记未被修改。');
        }
        return {
          summary: turn.text.trim() ? turn.text.trim().slice(0, 4000) : 'Memory consolidation pass completed.',
        };
      },
      roleWorkspace: input.workspace,
      harnessAccess: {
        workspace: 'none',
        fileTools: 'none',
        commands: false,
        network: false,
        github: { repository: null, scopes: [] },
        trustedCheckout: false,
      },
      harnessTurnLimit: undefined, // No artificial max_turns / max_tokens / max_wall_ms cap.
      harnessSessionKey: binding,
      harnessState: { value: {}, save: () => {} },
      containerOptions: {
        manager: input.workspace.manager,
        egress: false,
      },
      runAccess: { token, check: presented => { if (presented !== token) stop('run_token_invalid', 'failed'); } },
      runContext: () => ({
        protocol: 'bot.role-run/1',
        candidate_ref: null,
        task_id: null,
        conversation_id: String(input.taskRow.conversation_id ?? binding),
        assignment_id: binding,
        run_id: input.run.id,
        tenant_id: input.tenantId,
        project_id: input.projectId,
        principal_ref: input.principalRef,
        source_ref: `memory_consolidation:${input.run.id}`,
        configuration_snapshot_ref: `memory_consolidation:${input.run.scope_kind}:${input.run.scope_id}`,
        lease_epoch: 1,
        contract_revision: 0,
        policy_revision: 'memory_consolidation',
        role_revision: '1',
        harness_revision: driver.version,
        skill_revisions: [],
        model_revision: String(input.model.version),
        budget: {
          policy_ref: 'unbounded',
          accounting: 'per_run',
          max_turns: null,
          max_output_tokens: null,
          max_total_tokens: null,
          max_model_requests: null,
          max_tool_calls: null,
          max_wall_ms: null,
          max_concurrency: 1,
        },
        execution_context: {
          role_instance_id: binding,
          role: 'memory-consolidation',
          kind: 'controller',
          environment_profile: input.environmentProfile,
        },
      }),
      pi: {
        workspace: input.workspace,
        key: `consolidation:${input.run.id}:${randomId()}`,
        resume: false,
        runtime: { version: driver.version, report: () => {} },
      },
    };

    const adapter = driver.adapter(spec);
    return await runAgent({
      ...spec,
      adapter: (services: AgentServices) => adapter({
        ...services,
        request: (body, id, onToken, onFinish, options) =>
          services.request(body, id, onToken, onFinish, { ...options, harnessTools: true }),
      }),
    });
  }

  private async runProject(
    run: ConsolidationRunRow,
    model: RuntimeModel,
    signal: AbortSignal,
    redactor: Redactor,
    checkBase: () => Promise<void>,
    mutations: ConsolidationMutationTracker,
    registerStaging: (handle: ConsolidationStagingHandle) => void,
  ): Promise<ConsolidationSubmission> {
    const { store, manager, projects } = this.deps;
    const repoId = run.scope_id;
    const repo = await oldSql(store.pg).get('SELECT * FROM repositories WHERE id=?', repoId);
    if (!repo) return fail(404, 'repository_not_found');
    if (!manager) return fail(503, 'manager_unavailable');

    const guard = async () => {
      await checkBase();
      if (projects?.isRemoving(repoId)) fail(409, 'repository_deleting');
      // The project, its enablement and the model's visibility, in one read.
      const [found] = await store.pg.sql`SELECT EXISTS(SELECT 1 FROM policies WHERE repository_id=r.id AND enabled=1) AS enabled,
          EXISTS(SELECT 1 FROM models m WHERE m.id=${model.id} AND ${servesProject(store.pg.sql, repoId)}) AS visible
        FROM repositories r WHERE r.id=${repoId}`;
      if (!found) fail(404, 'repository_not_found');
      if (run.trigger === 'nightly' && !found!.enabled) fail(409, 'project_disabled');
      if (!found!.visible) fail(409, 'model_unavailable');
    };
    await guard();

    const state = await getConsolidationState(store, 'project', repoId);
    const nowMs = this.now();
    const retention = projectDispatchRetentionWindow(retentionSettings(store), repoId, nowMs);
    const [counts] = await store.pg.sql`SELECT
      (SELECT count(*)::int FROM tasks WHERE repository_id=${repoId}) AS tasks,
      (SELECT count(*)::int FROM dispatch_threads WHERE repository_id=${repoId}) AS stored_threads,
      (SELECT count(*)::int FROM dispatch_events WHERE repository_id=${repoId}) AS dispatch_events,
      (SELECT count(*)::int FROM (
        SELECT thread_key FROM dispatch_threads WHERE repository_id=${repoId}
        UNION
        SELECT thread_key FROM dispatch_events WHERE repository_id=${repoId}
      ) visible) AS visible_threads`;
    const taskCount = Number(counts?.tasks ?? 0);
    const storedThreadCount = Number(counts?.stored_threads ?? 0);
    const dispatchEventCount = Number(counts?.dispatch_events ?? 0);
    const visibleThreadCount = Number(counts?.visible_threads ?? 0);
    const notesListing = await manager.call('GET', `/v1/projects/${repoId}/file-tree?directory=&query=&include_deleted=0&deleted_only=0&recursive=1&preview=0`).catch(() => ({ files: [] }));

    const baseSystem = loadConsolidationPrompt();
    const prompt = JSON.stringify({
      scope: {
        kind: 'project',
        repository: repo.full_name,
        notes_location: '../notes/',
        multi_branch_warning: 'No default-branch git checkout is mounted. Preserve branch-specific notes with clear branch/date labels.',
      },
      consolidation: {
        run_id: run.id,
        trigger: run.trigger,
        logical_day: run.logical_day,
        now_utc: new Date(nowMs).toISOString(),
        last_completed_at: state.last_completed_at,
      },
      overview: {
        existing_note_files: (Array.isArray(notesListing?.files) ? notesListing.files : []).map((f: any) => ({ id: f.id, path: f.path, revision: f.revision, bytes: f.bytes })),
        total_historical_tasks: taskCount,
        total_dispatch_threads: visibleThreadCount,
        stored_dispatch_threads: storedThreadCount,
        total_dispatch_events: dispatchEventCount,
        retention,
      },
      instruction: 'Inspect all existing project notes and freely explore historical tasks, task records/traces/logs, and dispatch threads/events using the offered tools. Check overview.retention before interpreting absent older dispatch threads or consolidation runs—records older than pruned_before may have been pruned by rolling retention rather than lost. Before writing any normative claim about human reviewer/maintainer acceptance, preferences, or rule exemptions, verify the actual human review text in historical records and cite date, PR/Issue number, and record ref; delete unverified leftover drafts/scripts directly instead of promoting them. All edits/moves/deletes are staged and committed atomically only when you call finish_consolidation.',
    });

    const staging = new ProjectNotesStaging({ store, manager, repositoryId: repoId, runId: run.id, guard, mutations });
    registerStaging(staging);
    const baseExecute = createProjectConsolidationExecutor({ store, manager, repositoryId: repoId, runId: run.id, guard, mutations, staging, now: () => this.now() });
    const { system, tools, execute } = this.withFeedback({
      run, model, system: baseSystem, tools: projectConsolidationTools, execute: baseExecute, redactor,
      repositoryId: repoId, repositoryFullName: String(repo.full_name),
      scopeSummary: { scope_kind: 'project', scope_id: repoId, trigger: run.trigger, logical_day: run.logical_day },
      environmentProfile: 'workspace',
    });

    if (this.deps.runner) {
      const submission = await this.deps.runner({
        run, scope_kind: 'project', scope_id: repoId, model, system, prompt,
        tools, execute, guard, signal, mutations,
      });
      await staging.commit();
      return submission;
    }

    let env = await manager.call('GET', '/v1/projects/' + repoId);
    if (!env) env = await manager.call('PUT', '/v1/projects/' + repoId);
    if (!['ready', 'busy'].includes(String(env?.state))) stop('environment_not_ready', 'waiting_environment', '项目电脑尚未就绪，无法启动 Pi 记忆整理会话。');

    const workspaceId = randomId();
    const taskRow: Row = {
      id: `consolidation:${run.id}`,
      repository_id: repoId,
      service_role_id: null,
      role_id: 'memory-consolidation',
      kind: 'memory.consolidation',
      consolidation_scope: 'project',
      consolidation_scope_id: repoId,
      conversation_id: `consolidation:project:${repoId}:${run.id}`,
      workspace_id: workspaceId,
      generation: env.generation,
    };
    const workspace = new Workspace(store, manager, taskRow, redactor, guard, () => {}, 'service_role_operations');
    try {
      // Lightweight workspace_init ONLY — mounts ../notes/ without checking out any git worktree!
      const init = await workspace.call('consolidation-init:' + randomId(), { type: 'workspace_init' });
      if (init?.error) stop('controller_workspace_unavailable', 'waiting_environment', '初始化项目记忆整理工作区失败。');
      const submission = await this.runPiSession({
        run, model, system, prompt, tools, execute, guard, signal, redactor,
        workspace,
        resultOwner: () => projectResultOwner(repoId),
        taskRow,
        projectId: repoId,
        tenantId: String(repo.owner_id ?? 'project'),
        principalRef: 'system:memory-consolidation',
        environmentProfile: 'workspace',
        staging,
      });
      await staging.commit();
      return submission;
    } finally {
      await workspace.release(false).catch(() => {});
    }
  }

  private async runGroup(
    run: ConsolidationRunRow,
    model: RuntimeModel,
    signal: AbortSignal,
    redactor: Redactor,
    checkBase: () => Promise<void>,
    mutations: ConsolidationMutationTracker,
    registerStaging: (handle: ConsolidationStagingHandle) => void,
  ): Promise<ConsolidationSubmission> {
    const { store, manager, channels, assistants } = this.deps;
    if (!channels) return fail(503, 'channels_unavailable');
    const homes = assistants?.homes;
    if (!assistants || !homes) return fail(503, 'assistant_computers_unavailable');
    const chatId = run.scope_id;
    const chat = (await channelGet(store, "SELECT * FROM channel_chats WHERE id=? AND chat_type='group' AND state='active'", chatId));
    const binding = chat ? await channels.serviceBindings.active(chatId) : undefined;
    if (!chat || !binding) return fail(403, 'channel_service_binding_disabled');
    await channels.serviceBindings.assertUsable(binding);
    const initialFence = await channels.serviceBindings.fence(chatId);
    const projects = scopeProjects(store, String(binding.principal_id));
    if (!projects.length) return fail(403, 'channel_service_scope_paused');
    const billedRepo = binding.scope === 'repositories' && projects.length === 1 ? projects[0]! : null;
    const owner = { kind: 'group' as const, subject: chatId, tenant: String(chat.installation_tenant ?? '') };
    const facts = () => ({ binding: String(binding.id), role: String(binding.service_role_id), repositories: channels.serviceBindings.reach(binding).projects.map(p => p.id) });
    const prepared = await homes.prepare(owner, facts(), { touch: false });
    const initialGeneration = prepared.generation;
    const ownerKey = prepared.id;

    const guard = async () => {
      await checkBase();
      await channels.serviceBindings.assertUsable(binding);
      if (await channels.serviceBindings.fence(chatId) !== initialFence) fail(409, 'conversation_source_changed');
      if ((await homes.row(ownerKey))?.generation !== initialGeneration) fail(409, 'assistant_home_sealed');
      const liveProjects = scopeProjects(store, String(binding.principal_id));
      if (!liveProjects.length || modelGaps(store, model.id, liveProjects).length) fail(409, 'model_unavailable');
    };
    await guard();

    // Catch up structured topic summaries upstream so the nightly ~/memory/ pass can inspect up-to-date topics (#1508).
    if (channels.topicSummaries) {
      const catchUp = await channels.topicSummaries.catchUpForNightly(chatId, {
        signal,
        guard,
        logicalDay: run.logical_day,
      });
      if (catchUp.error) {
        console.warn(`[memory-consolidation] group ${chatId} topic summary catch-up warning: ${catchUp.error}`);
      }
      await guard();
    }

    const state = await getConsolidationState(store, 'group_assistant', chatId);
    const nowMs = this.now();
    const runRetention = consolidationRunRetentionWindow(retentionSettings(store), undefined, nowMs);
    const msgCount = Number((await channelGet(store, 'SELECT count(*) AS n FROM channel_messages WHERE chat_id=? AND deleted=0 AND sensitive=0 AND created_at>=?', chatId, Number(chat.retained_after ?? 0)))?.n ?? 0);
    const topicSummaryCount = Number((await channelGet(store, 'SELECT count(*) AS n FROM channel_topic_summaries WHERE chat_id=? AND authorization_fence=?', chatId, initialFence))?.n ?? 0);
    const [ownTaskCountRow] = await store.pg.sql`SELECT count(*) AS n FROM service_role_own_tasks WHERE owner_kind='channel'
      AND owner_id=${chatId} AND service_role_id=${String(binding.service_role_id)} AND principal_id=${String(binding.principal_id)} AND fence=${initialFence}`;
    const ownTaskCount = Number(ownTaskCountRow?.n ?? 0);
    const listedMem = await homes.list(prepared.directory, 'memory', true).catch(() => ({ exists: false, entries: [], truncated: false }));
    const permissions = channels.serviceBindings.permissions(binding);
    const baseTools = groupConsolidationTools(permissions);

    const baseSystem = loadConsolidationPrompt();
    const prompt = JSON.stringify({
      scope: {
        kind: 'group_assistant',
        chat_name: chat.display_name || chat.chat_id,
        memory_location: '~/memory/',
        write_constraint: 'You may write and delete files strictly inside ~/memory/ only.',
      },
      consolidation: {
        run_id: run.id,
        trigger: run.trigger,
        logical_day: run.logical_day,
        now_utc: new Date(nowMs).toISOString(),
        last_completed_at: state.last_completed_at,
      },
      overview: {
        existing_memory_files: listedMem.entries,
        total_visible_messages: msgCount,
        total_topic_summaries: topicSummaryCount,
        total_own_tasks: ownTaskCount,
        reachable_projects: channels.serviceBindings.reach(binding).projects.map(p => p.full_name),
        retention: {
          consolidation_runs_retention_days: runRetention.retention_days,
          consolidation_runs_pruned_before: runRetention.pruned_before,
        },
      },
      instruction: 'Inspect all existing files under ~/memory/ and freely explore structured topic summaries (read_conversation_summary, filterable by time/participant/keyword), raw group messages (search_conversation_history / read_conversation_message), cached members, own tasks, and authorized project context using the offered tools. Verify normative claims about human decisions or preferences against original messages/records and cite date and source ref; delete unverified scratchpads directly instead of promoting them. All edits/deletes are staged and committed atomically only when you call finish_consolidation.',
    });

    let computer: ReturnType<AssistantComputerService['turn']> | undefined;
    if (!this.deps.runner) {
      if (!assistants.available()) return fail(503, 'assistant_computers_unavailable');
      computer = assistants.turn({
        owner,
        turn: `consolidation:${run.id}`,
        exclusive: true,
        fence: () => channels.serviceBindings.fence(chatId),
        facts,
        check: guard,
        commands: () => false,
        eligible: () => { if (!channels.serviceBindings.reach(binding, ['tasks.read']).projects.length) fail(403, 'capability_forbidden'); },
      });
    }

    const homeAccessor = { homes, ownerId: ownerKey, generation: initialGeneration, directory: prepared.directory, mode: prepared.mode, ...(computer ? { computer } : {}) };
    const staging = new AssistantMemoryStaging({ store, home: homeAccessor, guard, mutations });
    registerStaging(staging);
    const baseExecute = createGroupConsolidationExecutor({
      store, manager, channels, chat, binding, fence: initialFence,
      home: homeAccessor,
      guard, mutations, staging, now: () => this.now(),
    });
    const { system, tools, execute } = this.withFeedback({
      run, model, system: baseSystem, tools: baseTools, execute: baseExecute, redactor,
      repositoryId: billedRepo, permissions: permissions as unknown as Json,
      scopeSummary: { scope_kind: 'group_assistant', scope_id: chatId, chat_name: String(chat.display_name || chat.chat_id || ''), trigger: run.trigger, logical_day: run.logical_day },
      environmentProfile: 'assistant',
    });

    if (this.deps.runner) {
      try {
        const submission = await this.deps.runner({
          run, scope_kind: 'group_assistant', scope_id: chatId, model, system, prompt,
          tools, execute, guard, signal, mutations,
        });
        await staging.commit();
        return submission;
      } finally {
        await homes.measure(ownerKey).catch(() => {});
      }
    }

    const activeComputer = computer!;
    const taskRow: Row = {
      id: `consolidation:${run.id}`,
      repository_id: billedRepo,
      service_role_id: groupAssistant,
      role_id: 'memory-consolidation',
      kind: 'memory.consolidation',
      consolidation_scope: 'group_assistant',
      consolidation_scope_id: chatId,
      conversation_id: chatId,
    };
    const workspaceId = randomId();
    let workspace: Workspace | undefined;
    try {
      workspace = await activeComputer.sessionWorkspace(taskRow, workspaceId, redactor, () => {});
      const submission = await this.runPiSession({
        run, model, system, prompt, tools, execute, guard, signal, redactor,
        workspace,
        resultOwner: () => assistantResultOwner(ownerKey),
        taskRow,
        projectId: billedRepo ?? 'service',
        tenantId: String(chat.installation_tenant ?? 'service'),
        principalRef: `service:${groupAssistant}`,
        environmentProfile: 'assistant',
        staging,
      });
      await staging.commit();
      return submission;
    } finally {
      await workspace?.release(false).catch(() => {});
      await activeComputer.close(await channels.serviceBindings.fence(chatId) !== initialFence).catch(() => {});
      await homes.measure(ownerKey).catch(() => {});
    }
  }

  private async runPersonal(
    run: ConsolidationRunRow,
    model: RuntimeModel,
    signal: AbortSignal,
    redactor: Redactor,
    checkBase: () => Promise<void>,
    mutations: ConsolidationMutationTracker,
    registerStaging: (handle: ConsolidationStagingHandle) => void,
  ): Promise<ConsolidationSubmission> {
    const { store, manager, management, channels, assistants } = this.deps;
    const homes = assistants?.homes;
    if (!assistants || !homes) return fail(503, 'assistant_computers_unavailable');
    const { principalId, tenant } = parsePersonalScopeId(run.scope_id);
    const actor = resolvePrincipalActor(store, principalId, tenant || null, undefined, 'web');
    if (!(await isPersonalAssistantEligible(store, management, actor))) return fail(403, 'capability_forbidden');
    const initialFence = personFence(store, principalId, tenant);
    const owner = { kind: 'person' as const, subject: principalId, tenant };
    // Read once: the run's computer prepares the same HOME again with them.
    const facts = {
      repositories: [...new Set([...management.projects(actor), ...(await management.pendingRepositories(actor)).map(r => r.id)])],
    };
    const prepared = await homes.prepare(owner, facts, { touch: false });
    const initialGeneration = prepared.generation;
    const ownerKey = prepared.id;

    const guard = async () => {
      await checkBase();
      assertCurrent(actor);
      if (personFence(store, principalId, tenant) !== initialFence) fail(409, 'authorization_changed');
      if (!(await isPersonalAssistantEligible(store, management, actor))) fail(403, 'capability_forbidden');
      if ((await homes.row(ownerKey))?.generation !== initialGeneration) fail(409, 'assistant_home_sealed');
      if (!(await store.pg.sql`SELECT 1 FROM models WHERE id=${model.id} AND repository_id IS NULL AND api_key IS NOT NULL`).length) {
        fail(409, 'model_unavailable');
      }
    };
    await guard();

    const state = await getConsolidationState(store, 'personal_assistant', run.scope_id);
    const nowMs = this.now();
    const runRetention = consolidationRunRetentionWindow(retentionSettings(store), undefined, nowMs);
    const convCount = Number((await store.pg.sql`SELECT count(*)::int AS n FROM management_conversations
      WHERE principal_id=${principalId} AND deleted_at IS NULL AND scope NOT LIKE 'onboarding:%'${tenant ? store.pg.sql` AND (tenant_id='' OR tenant_id=${tenant})` : store.pg.sql``}`)[0]?.n ?? 0);
    const privateChats = await listBoundPersonalPrivateChats(store, principalId, tenant);
    const listedMem = await homes.list(prepared.directory, 'memory', true).catch(() => ({ exists: false, entries: [], truncated: false }));

    const baseSystem = loadConsolidationPrompt();
    const prompt = JSON.stringify({
      scope: {
        kind: 'personal_assistant',
        memory_location: '~/memory/',
        shared_across: 'Web console management conversations and bound Feishu private chats',
        write_constraint: 'You may write and delete files strictly inside ~/memory/ only.',
      },
      consolidation: {
        run_id: run.id,
        trigger: run.trigger,
        logical_day: run.logical_day,
        now_utc: new Date(nowMs).toISOString(),
        last_completed_at: state.last_completed_at,
      },
      overview: {
        existing_memory_files: listedMem.entries,
        total_management_conversations: convCount,
        bound_feishu_private_chats: privateChats.map(c => ({ chat_id: c.id, app_name: c.app_name || '', tenant_name: c.tenant_name || '' })),
        accessible_projects: management.projects(actor).length,
        retention: {
          consolidation_runs_retention_days: runRetention.retention_days,
          consolidation_runs_pruned_before: runRetention.pruned_before,
        },
      },
      instruction: 'Inspect all existing files under ~/memory/ and freely explore all your Web management conversations, bound Feishu private chat history, own tasks, and authorized projects using the offered tools. Verify normative claims about human decisions or preferences against original messages/conversations and cite date and source ref; delete unverified scratchpads directly instead of promoting them. All edits/deletes are staged and committed atomically only when you call finish_consolidation.',
    });

    let computer: ReturnType<AssistantComputerService['turn']> | undefined;
    if (!this.deps.runner) {
      if (!assistants.available()) return fail(503, 'assistant_computers_unavailable');
      computer = assistants.turn({
        owner,
        turn: `consolidation:${run.id}`,
        exclusive: true,
        fence: () => personFence(store, principalId, tenant),
        facts: () => facts,
        check: guard,
        commands: () => false,
        // The computer runs check (guard, which checks eligibility in PostgreSQL) right before it asks this.
        eligible: () => {},
      });
    }

    const homeAccessor = { homes, ownerId: ownerKey, generation: initialGeneration, directory: prepared.directory, mode: prepared.mode, ...(computer ? { computer } : {}) };
    const staging = new AssistantMemoryStaging({ store, home: homeAccessor, guard, mutations });
    registerStaging(staging);
    const baseExecute = createPersonalConsolidationExecutor({
      store, manager, management, channels, actor, scopeId: run.scope_id, tenant,
      home: homeAccessor,
      guard, mutations, staging, now: () => this.now(),
    });
    // A profile is private presentation, never durable memory: strip its explicit free text and projection from the
    // consolidation run's traces, feedback and memory writes. A profile read failure is fail-closed (see design §8).
    const profilePrincipal = store.directory.principal(principalId);
    const profileUser = profilePrincipal?.kind === 'human' && profilePrincipal.user_id ? String(profilePrincipal.user_id) : '';
    let profileContext: ProfileIsolationContext = { injected: false, values: [], projection: null, revision: '0', privacyEpoch: '0', language: 'zh-CN', detail: 'standard' };
    if (profileUser) {
      const stored = await loadStoredProfile(store, store.pg.sql, profileUser);
      if (stored.hasProfile) {
        const values = [...new Set([
          ...(stored.profile.address ? [stored.profile.address] : []),
          ...(stored.profile.background ? [stored.profile.background] : []),
          ...(stored.profile.focus?.topics ?? []),
          ...(stored.profile.focus?.repository_ids ?? []),
        ].filter((value): value is string => typeof value === 'string' && value.length > 0))];
        const presentation = resolvePresentation(store, profileUser, management.projects(actor).map(String), stored.profile);
        profileContext = {
          injected: true, values, projection: privatePresentationContext(presentation, redactor),
          revision: stored.revision.toString(), privacyEpoch: stored.privacyEpoch.toString(),
          language: presentation.language, detail: presentation.detail,
        };
      }
    }
    const { system, tools, execute: baseExecuteWithFeedback } = this.withFeedback({
      run, model, system: baseSystem, tools: personalConsolidationTools, execute: baseExecute, redactor,
      repositoryId: null,
      scopeSummary: { scope_kind: 'personal_assistant', scope_id: run.scope_id, trigger: run.trigger, logical_day: run.logical_day, accessible_projects: management.projects(actor).length },
      environmentProfile: 'assistant',
    });
    const execute = (name: string, args: unknown) =>
      baseExecuteWithFeedback(name, profileContext.injected ? sanitizeToolArguments(args, '', profileContext) : args);
    return await withProfileIsolation(profileContext, async () => {
      if (this.deps.runner) {
        try {
          const submission = await this.deps.runner({
            run, scope_kind: 'personal_assistant', scope_id: run.scope_id, model, system: scrubProfileData(system, profileContext), prompt: scrubProfileData(prompt, profileContext),
            tools, execute, guard, signal, mutations,
          });
          await staging.commit();
          return submission;
        } finally {
          await homes.measure(ownerKey).catch(() => {});
        }
      }

      const activeComputer = computer!;
      const taskRow: Row = {
        id: `consolidation:${run.id}`,
        repository_id: null,
        service_role_id: managementAssistant,
        role_id: 'memory-consolidation',
        kind: 'memory.consolidation',
        consolidation_scope: 'personal_assistant',
        consolidation_scope_id: run.scope_id,
        conversation_id: `consolidation:person:${run.scope_id}:${run.id}`,
      };
      const workspaceId = randomId();
      let workspace: Workspace | undefined;
      try {
        workspace = await activeComputer.sessionWorkspace(taskRow, workspaceId, redactor, () => {});
        const submission = await this.runPiSession({
          run, model, system, prompt, tools, execute, guard, signal, redactor,
          workspace,
          resultOwner: () => assistantResultOwner(ownerKey),
          taskRow,
          projectId: 'service',
          tenantId: tenant || 'service',
          principalRef: `service:${managementAssistant}`,
          environmentProfile: 'assistant',
          staging,
        });
        await staging.commit();
        return submission;
      } finally {
        await workspace?.release(false).catch(() => {});
        await activeComputer.close(personFence(store, principalId, tenant) !== initialFence).catch(() => {});
        await homes.measure(ownerKey).catch(() => {});
      }
    });
  }

  /** Summary view of consolidation status, settings, models and recent runs for one scope. */
  async scopeView(scopeKind: ConsolidationScopeKind, scopeId: string): Promise<Json> {
    const global = consolidationSettings(this.deps.store);
    const state = await getConsolidationState(this.deps.store, scopeKind, scopeId);
    const effectiveEnabled = state.enabled_override === null ? global.enabled : state.enabled_override;
    const resolved = await resolveConsolidationModel(this.deps.store, scopeKind, scopeId, state, global);
    const running = await runningConsolidationRun(this.deps.store, scopeKind, scopeId);
    const { runs, total, has_more, next_offset } = await listConsolidationRuns(this.deps.store, { scope_kind: scopeKind, scope_id: scopeId, limit: 20 });
    const runsRetentionDays = consolidationRunsRetentionDays(
      retentionSettings(this.deps.store),
      scopeKind === 'project' ? scopeId : undefined,
    );
    return {
      global_settings: global,
      state,
      effective_enabled: effectiveEnabled,
      effective_model: 'model' in resolved
        ? { id: resolved.model.id, model_name: resolved.model.model, source: resolved.source }
        : { id: null, model_name: null, source: null, unavailable: resolved.unavailable, detail: resolved.detail },
      running_run: running,
      runs,
      runs_total: total,
      runs_has_more: has_more,
      runs_next_offset: next_offset,
      runs_retention_days: runsRetentionDays,
    };
  }
}

export async function assistantOwnerIdForScope(scopeKind: 'group_assistant' | 'personal_assistant', scopeId: string, store: Store): Promise<string | null> {
  if (scopeKind === 'group_assistant') {
    const chat = await channelGet(store, 'SELECT installation_tenant FROM channel_chats WHERE id=?', scopeId);
    if (!chat) return null;
    return assistantOwnerId({ kind: 'group', subject: scopeId, tenant: String(chat.installation_tenant ?? '') });
  }
  const { principalId, tenant } = parsePersonalScopeId(scopeId);
  return assistantOwnerId({ kind: 'person', subject: principalId, tenant });
}
