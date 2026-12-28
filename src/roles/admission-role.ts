import type { Json } from '../core/security.js';
import type { Row, Store } from '../storage/database.js';
import { concurrencyBounds } from '../app/settings.js';
import { parseWritesColumn } from '../tasks/classification.js';
import { entryEnabled, type RoleConfiguration } from './definition.js';
import { resolveFlatSingleRoleRoute } from './flat-routing.js';

function parseJsonObject(raw: unknown): Record<string, any> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, any> : null;
  } catch {
    return null;
  }
}

/** Parses per-role concurrency limits from a project policy row against the live role configuration. */
export function roleConcurrency(_store: Store, _repositoryId: string, policy: Row | Json | undefined, config: RoleConfiguration): Record<string, number | null> {
  const raw = (policy as Row | undefined)?.role_concurrency;
  let value: unknown;
  try { value = JSON.parse(String(raw ?? '{}')); } catch { return {}; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const defined = new Set(config.roles.map(role => role.role_id));
  const limits: Record<string, number | null> = Object.create(null) as Record<string, number | null>;
  for (const [role, limit] of Object.entries(value as Record<string, unknown>)) {
    if (!defined.has(role)) continue;
    if (limit === null) { limits[role] = null; continue; }
    if (Number.isSafeInteger(limit) && (limit as number) >= concurrencyBounds[0] && (limit as number) <= concurrencyBounds[1]) limits[role] = limit as number;
  }
  return limits;
}

/** Attributes a due `queued` task under controller or direct executor-role dispatch. */
export function attributeControllerQueuedRole(task: Row, config: RoleConfiguration, origin?: Row | null): string | null {
  const enabled = new Set(config.roles.filter(r => r.enabled).map(r => r.role_id));
  if (task.phase === 'acceptance') return enabled.has('qa') ? 'qa' : null;
  const explicitRole = typeof origin?.executor_role === 'string' && origin.executor_role
    ? origin.executor_role
    : (() => { const r = parseJsonObject(task.input)?.executor_role; return typeof r === 'string' && r ? r : null; })();
  if (explicitRole) {
    return enabled.has(explicitRole) ? explicitRole : null;
  }
  const kind = String(task.kind ?? '');
  let target: string | null = null;
  if (kind === 'development.issue' || kind === 'development.pr' || kind === 'task.development') {
    target = entryEnabled(config, 'development') ? config.controller.role : 'dev';
  } else if (kind === 'task.request') {
    target = entryEnabled(config, 'request') ? config.controller.role : 'dev';
  } else if (kind === 'review.issue' || kind === 'review.pr') {
    target = enabled.has('reviewer') ? 'reviewer' : entryEnabled(config, 'review') ? config.controller.role : 'dev';
  } else if (kind === 'actions.failures') {
    target = entryEnabled(config, 'actions') ? config.controller.role : 'dev';
  } else if (kind.startsWith('workflow.') || kind === 'release.observe' || kind === 'release.notes') {
    target = 'dev';
  }
  return target && enabled.has(target) ? target : null;
}

/** Resolves the exact role whose concurrency limit blocked a `status='retry_wait' & error_code='role_capacity'` task (#283). */
export async function attributeCapacityWaitingRole(store: Store, taskId: string, config: RoleConfiguration): Promise<string | null> {
  const enabled = new Set(config.roles.filter(r => r.enabled).map(r => r.role_id));
  const sql = store.pg.sql;
  const [stoppedRun] = await sql`SELECT role FROM task_runs WHERE task_id=${taskId} AND stop_reason='role_capacity' AND role IS NOT NULL ORDER BY seq DESC LIMIT 1`;
  if (stoppedRun?.role && enabled.has(String(stoppedRun.role))) return String(stoppedRun.role);
  const [admission] = await sql`SELECT task_history_field(data,'role') AS role FROM task_history WHERE task_id=${taskId} AND type='role_run_admission' ORDER BY id DESC LIMIT 1`;
  if (admission?.role && enabled.has(String(admission.role))) return String(admission.role);
  // task_history_json reads a log that is not JSON as NULL, where a cast would fail the query.
  const [fault] = await sql`SELECT task_history_json(content)->>'detail' AS detail FROM task_logs WHERE task_id=${taskId} AND length(content)<=4096
    AND task_history_json(content)->>'type'='fault' AND task_history_json(content)->>'code'='role_capacity' ORDER BY seq DESC LIMIT 1`;
  const prefix = typeof fault?.detail === 'string' ? /^([^：:\s]+)[：:]/.exec(fault.detail)?.[1] : null;
  return prefix && enabled.has(prefix) ? prefix : null;
}

export interface AdmissionRoleMeta {
  origin?: Row | null;
  writes?: unknown;
  contractEndpoint?: string | null;
  hasChildren?: boolean;
}

/**
 * Resolves the synchronous entry role that a queued or freshly claimed task will start on, taking flat single-role
 * routing (`resolveFlatSingleRoleRoute`) into account so e.g. a PR review flat-routed to `reviewer` (an observer) is
 * not falsely attributed to `manager` during pre-admission role-concurrency checks.
 */
export function attributeQueuedEntryRole(task: Row, config: RoleConfiguration, meta: AdmissionRoleMeta = {}): string | null {
  const enabled = new Set(config.roles.filter(r => r.enabled).map(r => r.role_id));
  if (task.phase === 'acceptance') return enabled.has('qa') ? 'qa' : null;
  const parsedInput = parseJsonObject(task.input);
  const explicitRole = typeof meta.origin?.executor_role === 'string' && meta.origin.executor_role
    ? meta.origin.executor_role
    : typeof parsedInput?.executor_role === 'string' && parsedInput.executor_role
      ? parsedInput.executor_role
      : null;
  if (explicitRole) return enabled.has(explicitRole) ? explicitRole : null;

  if (String(task.kind ?? '') === 'task.request' && parsedInput) {
    const writes = parseWritesColumn(meta.writes);
    const contract = meta.contractEndpoint
      ? { ...(parsedInput.contract && typeof parsedInput.contract === 'object' ? parsedInput.contract : {}), endpoint: meta.contractEndpoint }
      : parsedInput.contract ?? null;
    const route = resolveFlatSingleRoleRoute({
      task,
      input: parsedInput,
      contract,
      config,
      effectiveWrites: writes,
      hasChildren: Boolean(meta.hasChildren),
    });
    if (route.flat && enabled.has(route.role)) return route.role;
  }

  return attributeControllerQueuedRole(task, config, meta.origin);
}

/**
 * Resolves the role to check against `role_concurrency` before claiming a candidate task:
 * - For `retry_wait / role_capacity`, uses `attributeCapacityWaitingRole` first (exact role that hit capacity).
 * - Otherwise uses `attributeQueuedEntryRole` (respecting flat routing, explicit `executor_role`, acceptance QA, and controller entry).
 */
export async function attributeAdmissionRole(
  store: Store,
  task: Row,
  config: RoleConfiguration,
  meta: AdmissionRoleMeta = {},
): Promise<string | null> {
  if (task.status === 'retry_wait' && task.error_code === 'role_capacity') {
    const waiting = await attributeCapacityWaitingRole(store, String(task.id), config);
    if (waiting) return waiting;
  }
  return attributeQueuedEntryRole(task, config, meta);
}
