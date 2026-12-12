import { type Store } from '../storage/database.js';
import { type ReadStore } from '../storage/sql-telemetry.js';
import { type Actor, superAdmin } from './auth.js';
import { fail, fields, type Json } from '../core/security.js';
import type { Manager } from '../projects/service.js';
import type { AssistantComputerService } from '../service-roles/assistant-computers.js';
import {
  PROJECT_TOOLS_QUOTA_KEY,
  projectToolsQuotaBounds,
  projectToolsQuotaGb,
  validateProjectToolsQuotaGb,
} from '../projects/tools.js';

// Tasks one project computer runs at the same time: a global default, optionally overridden per project.
export const concurrencyBounds = [1, 32] as const;
const concurrencyKey = 'tasks.concurrency';
export function concurrencyValue(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < concurrencyBounds[0] || (value as number) > concurrencyBounds[1]) return fail(400, 'invalid_task_concurrency');
  return value as number;
}
export function defaultConcurrency(store: ReadStore): number {
  const value = Number(store.get('SELECT value FROM settings WHERE key=?', concurrencyKey)?.value);
  return Number.isSafeInteger(value) && value >= concurrencyBounds[0] && value <= concurrencyBounds[1] ? value : 1;
}
export function repositoryConcurrency(store: ReadStore, repositoryId: string): number {
  const own = store.get('SELECT task_concurrency FROM policies WHERE repository_id=?', repositoryId)?.task_concurrency;
  return own == null ? defaultConcurrency(store) : Number(own);
}
// The image tag the control plane runs, from BOT_IMAGE_TAG; empty means it runs from a source checkout.
export function runningVersion(imageTag: string | undefined): Json {
  const tag = String(imageTag || '').trim().slice(0, 128);
  return tag ? { image_tag: tag, source: 'image' } : { image_tag: null, source: 'source' };
}
// The experimental evaluation task-bank console UI (#83) ships dark: one super-admin switch stored in
// the settings table like every other platform value. The key being absent reads as off, so an
// upgraded deployment keeps rendering the console exactly as before until a super admin opts in.
export const EVAL_TASK_BANK_UI_KEY = 'eval.task_bank_ui';
export function evalTaskBankUiEnabled(store: Store): boolean {
  return store.get('SELECT value FROM settings WHERE key=?', EVAL_TASK_BANK_UI_KEY)?.value === '1';
}
// The experimental skill-candidate pipeline (RSI step 3) ships dark the same way: one super-admin
// switch in the settings table, the key being absent reads as off. Unlike the eval task bank the
// switch locks an API, not just a console view — while off, every skill-candidate endpoint fails
// closed (409 skill_candidates_disabled) and nothing can widen the library behind anyone's back.
// The flag surfaces only through the super-admin /api/auth/me payload: the /api/settings view keeps
// its exact pre-flag shape, so the global settings response stays byte-identical for everyone.
export const EVAL_SKILL_CANDIDATES_UI_KEY = 'eval.skill_candidates_ui';
export function evalSkillCandidatesUiEnabled(store: Store): boolean {
  return store.get('SELECT value FROM settings WHERE key=?', EVAL_SKILL_CANDIDATES_UI_KEY)?.value === '1';
}
// The paired skill-variant evaluation (RSI step 3) ships dark the same way: one
// super-admin switch in the settings table, the key being absent reads as off. While off every
// pairing endpoint fails closed (409 skill_candidate_pairing_disabled) and the pairing engine is
// unreachable, so evaluation runs behave exactly as before. Like the candidate switch it surfaces
// only through the super-admin /api/auth/me payload; the /api/settings view keeps its exact shape.
export const EVAL_SKILL_VARIANTS_PAIRING_KEY = 'eval.skill_variants_pairing';
export function evalSkillVariantsPairingEnabled(store: Store): boolean {
  return store.get('SELECT value FROM settings WHERE key=?', EVAL_SKILL_VARIANTS_PAIRING_KEY)?.value === '1';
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
  return store.get('SELECT value FROM settings WHERE key=?', EVAL_SKILL_PROMOTION_KEY)?.value === '1';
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
  const view = async (computer?: Json) => ({ settings: { task_concurrency: defaultConcurrency(store), task_concurrency_bounds: [...concurrencyBounds],
    project_tools_quota_gb: projectToolsQuotaGb(store), project_tools_quota_bounds: [...projectToolsQuotaBounds],
    eval_task_bank_ui: evalTaskBankUiEnabled(store),
    computer_defaults: computer ?? await manager?.call('GET', '/v1/defaults').catch(() => null) ?? null,
    assistant_computers: await assistants?.settingsView().catch(() => null) ?? null }, version: runningVersion(imageTag) });
  if (method === 'GET') return view();
  if (method !== 'PATCH') return undefined;
  fields(input, ['task_concurrency', 'project_tools_quota_gb', 'eval_task_bank_ui', 'eval_skill_candidates_ui', 'eval_skill_variants_pairing', 'eval_skill_promotion', 'computer_defaults', 'assistant_computers']);
  if (input.task_concurrency === undefined && input.project_tools_quota_gb === undefined && input.eval_task_bank_ui === undefined && input.eval_skill_candidates_ui === undefined && input.eval_skill_variants_pairing === undefined && input.eval_skill_promotion === undefined && input.computer_defaults === undefined && input.assistant_computers === undefined) fail(400, 'invalid_settings');
  const value = input.task_concurrency === undefined ? undefined : concurrencyValue(input.task_concurrency);
  const toolsQuota = input.project_tools_quota_gb === undefined ? undefined : validateProjectToolsQuotaGb(input.project_tools_quota_gb);
  if (input.eval_task_bank_ui !== undefined && typeof input.eval_task_bank_ui !== 'boolean') fail(400, 'invalid_settings');
  if (input.eval_skill_candidates_ui !== undefined && typeof input.eval_skill_candidates_ui !== 'boolean') fail(400, 'invalid_settings');
  if (input.eval_skill_variants_pairing !== undefined && typeof input.eval_skill_variants_pairing !== 'boolean') fail(400, 'invalid_settings');
  if (input.eval_skill_promotion !== undefined && typeof input.eval_skill_promotion !== 'boolean') fail(400, 'invalid_settings');
  const defaults = input.computer_defaults as Json | undefined;
  if (defaults !== undefined && (!defaults || typeof defaults !== 'object' || Array.isArray(defaults))) fail(400, 'invalid_defaults');
  if (defaults !== undefined && !manager) fail(503, 'manager_not_configured');
  if (input.assistant_computers !== undefined && !assistants) fail(503, 'assistant_computers_unavailable');
  // The manager checks the values against its bounds and the host's CPUs.
  const computer = defaults === undefined ? undefined : await manager!.call('PUT', '/v1/defaults', defaults);
  if (input.assistant_computers !== undefined) { await assistants!.saveSettings(input.assistant_computers as Json); store.audit(user.id, 'settings.updated', 'assistant_computers'); }
  store.transaction(() => {
    if (value !== undefined) {
      store.run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', concurrencyKey, String(value));
      store.audit(user.id, 'settings.updated', concurrencyKey);
    }
    if (toolsQuota !== undefined) {
      store.run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', PROJECT_TOOLS_QUOTA_KEY, String(toolsQuota));
      store.audit(user.id, 'settings.updated', PROJECT_TOOLS_QUOTA_KEY);
    }
    if (input.eval_task_bank_ui !== undefined) {
      store.run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', EVAL_TASK_BANK_UI_KEY, input.eval_task_bank_ui ? '1' : '0');
      store.audit(user.id, 'settings.updated', EVAL_TASK_BANK_UI_KEY);
    }
    if (input.eval_skill_candidates_ui !== undefined) {
      store.run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', EVAL_SKILL_CANDIDATES_UI_KEY, input.eval_skill_candidates_ui ? '1' : '0');
      store.audit(user.id, 'settings.updated', EVAL_SKILL_CANDIDATES_UI_KEY);
    }
    if (input.eval_skill_variants_pairing !== undefined) {
      store.run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', EVAL_SKILL_VARIANTS_PAIRING_KEY, input.eval_skill_variants_pairing ? '1' : '0');
      store.audit(user.id, 'settings.updated', EVAL_SKILL_VARIANTS_PAIRING_KEY);
    }
    if (input.eval_skill_promotion !== undefined) {
      store.run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', EVAL_SKILL_PROMOTION_KEY, input.eval_skill_promotion ? '1' : '0');
      store.audit(user.id, 'settings.updated', EVAL_SKILL_PROMOTION_KEY);
    }
    if (computer) store.audit(user.id, 'settings.updated', 'computer.defaults');
  });
  return view(computer);
}
