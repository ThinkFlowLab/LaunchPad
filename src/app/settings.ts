import { type Store } from '../storage/database.js';
import { type Actor, superAdmin } from './auth.js';
import { fail, fields, type Json } from '../core/security.js';
import type { Manager } from '../projects/service.js';
import type { AssistantComputerService } from '../service-roles/assistant-computers.js';
import { lockProjectConfiguration } from '../projects/repo/configuration.js';
import {
  PROJECT_TOOLS_QUOTA_KEY,
  projectToolsQuotaBounds,
  projectToolsQuotaGb,
  validateProjectToolsQuotaGb,
} from '../projects/tools.js';

// Tasks one project computer runs at the same time: a global default, optionally overridden per project.
export const concurrencyBounds = [1, 32] as const;
const concurrencyKey = 'tasks.concurrency' as const;
// Platform-wide guardrail across all repositories: null means unlimited (each project uses its own limit).
export const platformConcurrencyBounds = [1, 256] as const;
const platformConcurrencyKey = 'tasks.platform_concurrency' as const;

export function concurrencyValue(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < concurrencyBounds[0] || (value as number) > concurrencyBounds[1]) return fail(400, 'invalid_task_concurrency');
  return value as number;
}
export function platformConcurrencyValue(value: unknown): number | null {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || (value as number) < platformConcurrencyBounds[0] || (value as number) > platformConcurrencyBounds[1]) {
    return fail(400, 'invalid_platform_task_concurrency', 'platform_task_concurrency');
  }
  return value as number;
}
export function defaultConcurrency(store: Store): number {
  const value = store.settings.get(concurrencyKey);
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= concurrencyBounds[0] && value <= concurrencyBounds[1] ? value : 1;
}
export function platformConcurrency(store: Store): number | null {
  const value = store.settings.get(platformConcurrencyKey);
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= platformConcurrencyBounds[0] && value <= platformConcurrencyBounds[1] ? value : null;
}
/**
 * Work-conserving reserved review slots effective for a project whose effective concurrency is `effectiveLimit`:
 * always bounded to `0 <= R < effectiveLimit` (0 when `effectiveLimit <= 1`) so non-review tasks never deadlock.
 */
export function effectiveReviewReservedSlots(raw: unknown, effectiveLimit: number): number {
  if (raw == null || effectiveLimit <= 1) return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(Math.trunc(parsed), Math.max(0, effectiveLimit - 1));
}
export function reviewReservedSlotsValue(value: unknown, effectiveLimit: number): number | null {
  if (value === null) return null;
  const maxAllowed = Math.max(0, Math.min(effectiveLimit, concurrencyBounds[1]) - 1);
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > maxAllowed) {
    return fail(400, 'invalid_review_reserved_slots', 'review_reserved_slots', {
      effective_task_concurrency: effectiveLimit,
      min: 0,
      max: maxAllowed,
    });
  }
  return value as number;
}
/** How many tasks the project may run at once: its own setting, else the default. */
export async function repositoryConcurrency(store: Store, repositoryId: string): Promise<number> {
  const [row] = await store.pg.sql`SELECT task_concurrency FROM policies WHERE repository_id=${repositoryId}`;
  return row?.task_concurrency == null ? defaultConcurrency(store) : Number(row.task_concurrency);
}
/** Read-only platform capacity & nominal project-computer resource allocation summary across enabled repositories. */
export async function platformCapacitySummary(store: Store, computerDefaults: Json | null): Promise<Json> {
  const defaultConc = defaultConcurrency(store);
  const [projectRows, [runningRow]] = await Promise.all([
    store.pg.sql`SELECT r.id, p.task_concurrency, p.review_reserved_slots, cs.spec AS computer_spec
      FROM repositories r
      JOIN policies p ON p.repository_id = r.id
      LEFT JOIN computer_console_specs cs ON cs.repository_id = r.id
      WHERE p.enabled = 1 AND r.removing_by IS NULL`,
    store.pg.sql`SELECT count(*)::int AS n FROM task_claims c JOIN tasks t ON t.id = c.task_id WHERE t.status = 'running'`,
  ]);
  const defaultsObj = computerDefaults && typeof computerDefaults === 'object' && !Array.isArray(computerDefaults)
    ? (computerDefaults as Record<string, unknown>).defaults as Record<string, unknown> | undefined
    : undefined;
  const hostObj = computerDefaults && typeof computerDefaults === 'object' && !Array.isArray(computerDefaults)
    ? (computerDefaults as Record<string, unknown>).host as Record<string, unknown> | undefined
    : undefined;
  const defaultCpus = typeof defaultsObj?.cpus === 'number' && Number.isFinite(defaultsObj.cpus) ? defaultsObj.cpus : null;
  const defaultMemoryMb = typeof defaultsObj?.memory_mb === 'number' && Number.isFinite(defaultsObj.memory_mb) ? defaultsObj.memory_mb : null;
  const hostCpus = typeof hostObj?.cpus === 'number' && Number.isFinite(hostObj.cpus) ? hostObj.cpus : null;
  const hostMemoryMb = typeof hostObj?.memory_mb === 'number' && Number.isFinite(hostObj.memory_mb) ? hostObj.memory_mb : null;

  let effectiveConcurrencySum = 0;
  let reviewReservedSlotsSum = 0;
  let projectOverridesCount = 0;
  let nominalCpusSum = 0;
  let nominalMemoryMbSum = 0;
  const canSumNominal = defaultCpus !== null && defaultMemoryMb !== null;

  for (const row of projectRows) {
    const effConc = row.task_concurrency == null ? defaultConc : Number(row.task_concurrency);
    effectiveConcurrencySum += effConc;
    reviewReservedSlotsSum += effectiveReviewReservedSlots(row.review_reserved_slots, effConc);
    if (row.task_concurrency != null) projectOverridesCount++;
    if (canSumNominal) {
      let spec: Record<string, unknown> | null = null;
      if (typeof row.computer_spec === 'string' && row.computer_spec.trim()) {
        try {
          const parsed = JSON.parse(row.computer_spec);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) spec = parsed as Record<string, unknown>;
        } catch { /* ignore malformed console spec */ }
      }
      const cpus = typeof spec?.cpus === 'number' && Number.isFinite(spec.cpus) ? spec.cpus : defaultCpus!;
      const memoryMb = typeof spec?.memory_mb === 'number' && Number.isFinite(spec.memory_mb) ? spec.memory_mb : defaultMemoryMb!;
      nominalCpusSum += cpus;
      nominalMemoryMbSum += memoryMb;
    }
  }

  return {
    enabled_projects: projectRows.length,
    project_overrides_count: projectOverridesCount,
    effective_concurrency_sum: effectiveConcurrencySum,
    review_reserved_slots_sum: reviewReservedSlotsSum,
    running_tasks: Number(runningRow?.n ?? 0),
    nominal_cpus_sum: canSumNominal ? Math.round(nominalCpusSum * 100) / 100 : null,
    nominal_memory_mb_sum: canSumNominal ? Math.round(nominalMemoryMbSum) : null,
    host_cpus: hostCpus,
    host_memory_mb: hostMemoryMb,
  };
}
// The image tag the control plane runs, from BOT_IMAGE_TAG; empty means it runs from a source checkout.
export function runningVersion(imageTag: string | undefined): Json {
  const tag = String(imageTag || '').trim().slice(0, 128);
  return tag ? { image_tag: tag, source: 'image' } : { image_tag: null, source: 'source' };
}
// The experimental evaluation task-bank console UI (#83) ships dark: one super-admin switch stored in
// the settings table like every other platform value. The key being absent reads as off, so an
// upgraded deployment keeps rendering the console exactly as before until a super admin opts in.
export const EVAL_TASK_BANK_UI_KEY = 'eval.task_bank_ui' as const;
export function evalTaskBankUiEnabled(store: Store): boolean {
  return store.settings.get(EVAL_TASK_BANK_UI_KEY) === true;
}
// The experimental skill-candidate pipeline (RSI step 3) ships dark the same way: one super-admin
// switch in the settings table, the key being absent reads as off. Unlike the eval task bank the
// switch locks an API, not just a console view — while off, every skill-candidate endpoint fails
// closed (409 skill_candidates_disabled) and nothing can widen the library behind anyone's back.
// The flag surfaces only through the super-admin /api/auth/me payload: the /api/settings view keeps
// its exact pre-flag shape, so the global settings response stays byte-identical for everyone.
export const EVAL_SKILL_CANDIDATES_UI_KEY = 'eval.skill_candidates_ui';
export function evalSkillCandidatesUiEnabled(store: Store): boolean {
  return store.settings.get(EVAL_SKILL_CANDIDATES_UI_KEY) === true;
}
// The paired skill-variant evaluation (RSI step 3) ships dark the same way: one
// super-admin switch in the settings table, the key being absent reads as off. While off every
// pairing endpoint fails closed (409 skill_candidate_pairing_disabled) and the pairing engine is
// unreachable, so evaluation runs behave exactly as before. Like the candidate switch it surfaces
// only through the super-admin /api/auth/me payload; the /api/settings view keeps its exact shape.
export const EVAL_SKILL_VARIANTS_PAIRING_KEY = 'eval.skill_variants_pairing';
export function evalSkillVariantsPairingEnabled(store: Store): boolean {
  return store.settings.get(EVAL_SKILL_VARIANTS_PAIRING_KEY) === true;
}
// The promotion gate (RSI step 4) ships dark the same way: one super-admin switch in the settings
// table, the key being absent reads as off. While off every promotion, rejection and rollback
// endpoint fails closed (409 skill_promotion_disabled) and an evaluating candidate stays frozen
// exactly as before — evaluating candidates only resolve through this stage, so the switch keeps
// the whole pipeline parked without changing any pre-existing behavior. Like the other two
// switches it surfaces only through the super-admin /api/auth/me payload; the /api/settings view
// keeps its exact shape.
export const EVAL_SKILL_PROMOTION_KEY = 'eval.skill_promotion';
export function evalSkillPromotionEnabled(store: Store): boolean {
  return store.settings.get(EVAL_SKILL_PROMOTION_KEY) === true;
}
// Real historical PR diff replay evaluation (#48 S1a) ships dark the same way: one super-admin switch,
// the key being absent reads as off. While off every replay endpoint fails closed (409
// eval_pr_replay_disabled) so an upgraded deployment keeps its pre-existing eval behavior untouched.
export const EVAL_PR_REPLAY_KEY = 'eval.pr_replay';
export function evalPrReplayEnabled(store: Store): boolean {
  return store.settings.get(EVAL_PR_REPLAY_KEY) === true;
}
// The default computer resources live in the manager, which applies them; computer_defaults is null while it cannot be read.
// assistant_computers (#457): the manager keeps the container settings, the control plane the HOME settings; null when the
// deployment has no assistant computers.
export async function settingsApi(store: Store, user: Actor, method: string, path: string, input: Json, imageTag?: string, manager?: Manager, assistants?: AssistantComputerService): Promise<Json | undefined> {
  if (path !== '/api/settings' && path !== '/api/version' && path !== '/api/settings/computer-defaults/build/cancel') return undefined;
  superAdmin(user);
  if (path === '/api/version') return method === 'GET' ? runningVersion(imageTag) : undefined;
  if (path === '/api/settings/computer-defaults/build/cancel') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    if (!manager) fail(503, 'manager_not_configured');
    const result = await manager!.call('POST', '/v1/defaults/build/cancel', {});
    store.audit(user.id, 'settings.updated', 'computer.defaults.build_cancel');
    return { ...result, computer_defaults: await manager!.call('GET', '/v1/defaults').catch(() => null) };
  }
  const view = async (computer?: Json) => {
    const resolvedComputer = computer ?? await manager?.call('GET', '/v1/defaults').catch(() => null) ?? null;
    const [assistantComputers, capacitySummary] = await Promise.all([
      assistants?.settingsView().catch(() => null) ?? Promise.resolve(null),
      platformCapacitySummary(store, resolvedComputer),
    ]);
    return {
      settings: {
        task_concurrency: defaultConcurrency(store),
        task_concurrency_bounds: [...concurrencyBounds],
        platform_task_concurrency: platformConcurrency(store),
        platform_task_concurrency_bounds: [...platformConcurrencyBounds],
        platform_capacity_summary: capacitySummary,
        project_tools_quota_gb: projectToolsQuotaGb(store),
        project_tools_quota_bounds: [...projectToolsQuotaBounds],
        eval_task_bank_ui: evalTaskBankUiEnabled(store),
        computer_defaults: resolvedComputer,
        assistant_computers: assistantComputers,
      },
      version: runningVersion(imageTag),
    };
  };
  if (method === 'GET') return view();
  if (method !== 'PATCH') return undefined;
  fields(input, ['task_concurrency', 'platform_task_concurrency', 'project_tools_quota_gb', 'eval_task_bank_ui', 'eval_skill_candidates_ui', 'eval_skill_variants_pairing', 'eval_skill_promotion', 'eval_pr_replay', 'computer_defaults', 'assistant_computers']);
  if (input.task_concurrency === undefined && input.platform_task_concurrency === undefined && input.project_tools_quota_gb === undefined && input.eval_task_bank_ui === undefined && input.eval_skill_candidates_ui === undefined && input.eval_skill_variants_pairing === undefined && input.eval_skill_promotion === undefined && input.eval_pr_replay === undefined && input.computer_defaults === undefined && input.assistant_computers === undefined) fail(400, 'invalid_settings');
  const value = input.task_concurrency === undefined ? undefined : concurrencyValue(input.task_concurrency);
  const platformValue = input.platform_task_concurrency === undefined ? undefined : platformConcurrencyValue(input.platform_task_concurrency);
  const toolsQuota = input.project_tools_quota_gb === undefined ? undefined : validateProjectToolsQuotaGb(input.project_tools_quota_gb);
  if (input.eval_task_bank_ui !== undefined && typeof input.eval_task_bank_ui !== 'boolean') fail(400, 'invalid_settings');
  if (input.eval_skill_candidates_ui !== undefined && typeof input.eval_skill_candidates_ui !== 'boolean') fail(400, 'invalid_settings');
  if (input.eval_skill_variants_pairing !== undefined && typeof input.eval_skill_variants_pairing !== 'boolean') fail(400, 'invalid_settings');
  if (input.eval_skill_promotion !== undefined && typeof input.eval_skill_promotion !== 'boolean') fail(400, 'invalid_settings');
  if (input.eval_pr_replay !== undefined && typeof input.eval_pr_replay !== 'boolean') fail(400, 'invalid_settings');
  const defaults = input.computer_defaults as Json | undefined;
  if (defaults !== undefined && (!defaults || typeof defaults !== 'object' || Array.isArray(defaults))) fail(400, 'invalid_defaults');
  if (defaults !== undefined && !manager) fail(503, 'manager_not_configured');
  if (input.assistant_computers !== undefined && !assistants) fail(503, 'assistant_computers_unavailable');
  // The manager checks the values against its bounds and the host's CPUs.
  const computer = defaults === undefined ? undefined : await manager!.call('PUT', '/v1/defaults', defaults);
  if (input.assistant_computers !== undefined) { await assistants!.saveSettings(input.assistant_computers as Json); store.audit(user.id, 'settings.updated', 'assistant_computers'); }
  // Each setting commits with its audit; the computer defaults the manager already applied are audited with them.
  await store.pg.transaction(async sql => {
    if (value !== undefined) {
      await store.settings.set(concurrencyKey, value, user.id);
      store.audit(user.id, 'settings.updated', concurrencyKey);
      // Re-clamp stored `review_reserved_slots` on projects inheriting the global default so the documented
      // `0 <= R < effective_task_concurrency` invariant holds immediately in storage, API reads, and console forms.
      const maxReserved = Math.max(0, value - 1);
      const candidates = await sql`SELECT repository_id FROM policies
        WHERE task_concurrency IS NULL AND review_reserved_slots IS NOT NULL AND review_reserved_slots > ${maxReserved}
        ORDER BY repository_id`;
      const clamped: { repositoryId: string; previous: number }[] = [];
      for (const candidate of candidates) {
        const repoId = String(candidate.repository_id);
        await lockProjectConfiguration(sql, repoId);
        const [updated] = await sql`
          WITH before AS (
            SELECT repository_id, review_reserved_slots AS previous
            FROM policies
            WHERE repository_id = ${repoId}
              AND task_concurrency IS NULL
              AND review_reserved_slots IS NOT NULL
              AND review_reserved_slots > ${maxReserved}
          )
          UPDATE policies p
          SET review_reserved_slots = ${maxReserved}
          FROM before b
          WHERE p.repository_id = b.repository_id
          RETURNING b.previous`;
        if (updated) {
          clamped.push({ repositoryId: repoId, previous: Number(updated.previous) });
        }
      }
      if (clamped.length) {
        await store.changes.changed('policies');
        await store.pg.afterCommit(() => {
          for (const entry of clamped) {
            store.audit(user.id, 'policy.review_reserved_slots', `${entry.previous} -> ${maxReserved} (clamped)`, entry.repositoryId);
          }
        });
      }
    }
    if (platformValue !== undefined) {
      if (platformValue === null) await store.settings.remove(platformConcurrencyKey);
      else await store.settings.set(platformConcurrencyKey, platformValue, user.id);
      store.audit(user.id, 'settings.updated', platformConcurrencyKey);
    }
    if (toolsQuota !== undefined) { await store.settings.set(PROJECT_TOOLS_QUOTA_KEY, toolsQuota, user.id); store.audit(user.id, 'settings.updated', PROJECT_TOOLS_QUOTA_KEY); }
    if (input.eval_task_bank_ui !== undefined) { await store.settings.set(EVAL_TASK_BANK_UI_KEY, input.eval_task_bank_ui as boolean, user.id); store.audit(user.id, 'settings.updated', EVAL_TASK_BANK_UI_KEY); }
    if (input.eval_skill_candidates_ui !== undefined) {
      await store.settings.set(EVAL_SKILL_CANDIDATES_UI_KEY, input.eval_skill_candidates_ui as boolean, user.id);
      store.audit(user.id, 'settings.updated', EVAL_SKILL_CANDIDATES_UI_KEY);
    }
    if (input.eval_skill_variants_pairing !== undefined) {
      await store.settings.set(EVAL_SKILL_VARIANTS_PAIRING_KEY, input.eval_skill_variants_pairing as boolean, user.id);
      store.audit(user.id, 'settings.updated', EVAL_SKILL_VARIANTS_PAIRING_KEY);
    }
    if (input.eval_skill_promotion !== undefined) {
      await store.settings.set(EVAL_SKILL_PROMOTION_KEY, input.eval_skill_promotion as boolean, user.id);
      store.audit(user.id, 'settings.updated', EVAL_SKILL_PROMOTION_KEY);
    }
    if (input.eval_pr_replay !== undefined) {
      await store.settings.set(EVAL_PR_REPLAY_KEY, input.eval_pr_replay as boolean, user.id);
      store.audit(user.id, 'settings.updated', EVAL_PR_REPLAY_KEY);
    }
    if (computer) store.audit(user.id, 'settings.updated', 'computer.defaults');
  });
  return view(computer);
}
