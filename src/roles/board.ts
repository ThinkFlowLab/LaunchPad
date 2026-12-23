import { readPolicy } from '../projects/repo/configuration.js';
import { projectLabels, trustedCachedRuleFiles } from '../rules/service.js';
import { roleKind } from './catalog.js';
import { projectCeiling } from '../projects/ceiling.js';
import { createHash } from 'node:crypto';
import { pullRequestQaGate, reviewCheckGates } from '../tasks/grants.js';
import type { Store, Row } from '../storage/database.js';
import { fail, type Json } from '../core/security.js';
import { liveRoleConfiguration, type RoleConfiguration } from './definition.js';
import { builtinSkillEntry } from './skill-library.js';
import { harnesses } from './harness.js';
import { concurrencyBounds, defaultConcurrency } from '../app/settings.js';
import { reviewWaitSatisfied } from '../tasks/priority.js';
import { historyStatuses } from '../app/task-states.js';
import { statusIn, taskGroups } from '../app/project-activity.js';
import { attributeCapacityWaitingRole, attributeControllerQueuedRole } from './flow.js';
import { parseTaskTargetMeta, taskTargetSelectPg } from '../tasks/external-links.js';
import { modelCatalog } from '../models/catalog.js';
import { oldRows } from '../tasks/repo/shape.js';

// #228 / #952: read-only projection of per-role occupancy, configured capacity limits, and genuinely attributable queues
// (default Manager controller entries, uniquely attributable stage-policy queues, and #283 role_capacity waits).
const maxRoles = 32;
const maxReady = 100;
const defaultReadyLimit = 50;
const queueScanLimit = 500;
const roleKeys = new Set(['__proto__']);

export function roleConcurrency(store: Store, repositoryId: string, policy: Row | Json | undefined, config: RoleConfiguration): Record<string, number | null> {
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

/**
 * The role's concurrency limit in the project and how many of its runs are running. With `admittedOnly`, a role run whose
 * row exists but that has not passed the capacity recount yet (no `admission`) is left out: it may still be refused.
 */
export async function roleCapacity(store: Store, repositoryId: string, role: string, kind: string, exclude?: string, admittedOnly = false): Promise<{ limit: number; running: number } | null> {
  if (kind === 'observer') return null;
  const limit = roleConcurrency(store, repositoryId, await readPolicy(store, repositoryId) ?? {}, await liveRoleConfiguration(store, repositoryId))[role] ?? null;
  if (limit === null) return null;
  // Counted in PostgreSQL, where a run another process just began is visible as soon as it committed.
  const sql = store.pg.sql;
  const [row] = await sql`SELECT count(*)::int AS n FROM task_runs r JOIN tasks t ON t.id=r.task_id
    WHERE r.status='running' AND r.role=${role} AND r.id<>${exclude ?? ''} AND t.repository_id=${repositoryId}
    ${admittedOnly ? sql`AND NOT (r.role_instance_id IS NOT NULL AND r.admission IS NULL)` : sql``}`;
  return { limit, running: Number(row?.n ?? 0) };
}

export function roleConcurrencyValue(store: Store, repositoryId: string, value: unknown, config: RoleConfiguration): Record<string, number | null> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'invalid_role_concurrency');
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > maxRoles) fail(400, 'invalid_role_concurrency');
  const defined = new Set(config.roles.map(role => role.role_id));
  const limits: Record<string, number | null> = Object.create(null) as Record<string, number | null>;
  for (const [role, limit] of entries) {
    if (roleKeys.has(role) || !defined.has(role)) fail(400, 'invalid_role_concurrency');
    if (limit === null) { limits[role] = null; continue; }
    if (!Number.isSafeInteger(limit) || (limit as number) < concurrencyBounds[0] || (limit as number) > concurrencyBounds[1]) fail(400, 'invalid_role_concurrency');
    limits[role] = limit as number;
  }
  return limits;
}

export async function policyView(store: Store, policy: Json | undefined, repositoryId: string): Promise<Json | undefined> {
  if (!policy) return policy;
  const config = await liveRoleConfiguration(store, repositoryId);
  // Retired policy columns (#935, #1104, #1122): max_revisions, work_settings, task_models, automation, test_command.
  const { max_revisions: _retired, work_settings: _work, task_models: _models, automation: _auto, test_command: _testCommand, ...kept } = policy as any;
  const reviewGates = reviewCheckGates(policy as any);
  return { ...kept, ...await projectLabels(store, repositoryId), capability_ceiling: projectCeiling(store, repositoryId, policy), role_concurrency: roleConcurrency(store, repositoryId, policy, config),
    delivery_gates: {
      pull_request_qa: pullRequestQaGate(store, repositoryId, policy as any),
      review_check_blocking_conclusion: reviewGates.blocking_conclusion,
      review_check_fail_closed: reviewGates.fail_closed,
      review_request_changes_on_veto: reviewGates.request_changes_on_veto,
    } };
}

function resolveModelNames(store: Store, repositoryId: string, policy: Row | undefined): { byId: Map<string, string>; fallback: string | null } {
  const catalog = modelCatalog(store);
  const rows = catalog.models().filter(m => m.api_key !== null && catalog.serves(m, repositoryId));
  const byId = new Map<string, string>(rows.map(r => [String(r.id), String(r.model_name)]));
  const defaultModelId = typeof policy?.model_id === 'string' ? policy.model_id : null;
  return { byId, fallback: defaultModelId ? (byId.get(defaultModelId) ?? null) : null };
}

export async function roleBoard(store: Store, repositoryId: string, url?: URL): Promise<Json> {
  const limit = (() => {
    const raw = url?.searchParams.get('ready_limit');
    if (raw === null || raw === undefined) return defaultReadyLimit;
    if (!/^\d+$/.test(raw)) fail(400, 'invalid_ready_limit');
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1 || value > maxReady) fail(400, 'invalid_ready_limit');
    return value;
  })();

  const [config, policy] = await Promise.all([liveRoleConfiguration(store, repositoryId), readPolicy(store, repositoryId)]);
  const pool = url?.searchParams.get('recent') === '1';
  const recent = new Map<string, { id: string; summary: string; status: string }[]>();
  const skillMetaById = new Map<string, { id: string; slug: string; name: string; origin: string; latest_version: number }>();
  let repositorySkills: string[] = [];
  if (pool) {
    const sql = store.pg.sql;
    const referencedSkillIds = [...new Set(config.roles.flatMap(r => (r.skill_refs ?? []).map(ref => ref.skill_id)))];
    // Rank distinct tasks across the project once, even for roles with no runs. Fetch summaries only for the winners.
    const [rows, skillRows, trustedRules] = await Promise.all([
      sql`WITH ranked AS (
        SELECT r.role, t.id, t.created_at,
          row_number() OVER (PARTITION BY r.role ORDER BY t.created_at DESC, t.id DESC) AS position
        FROM tasks t JOIN task_runs r ON r.task_id=t.id
        WHERE t.repository_id=${repositoryId} AND ${statusIn(sql, 't.status', historyStatuses)}
          AND r.role=ANY(${config.roles.map(r => r.role_id)}::text[])
        GROUP BY r.role, t.created_at, t.id
      )
      SELECT ranked.role, ranked.id, detail.summary, detail.status
      FROM ranked
      -- Keep the final lookup bounded to one primary key per selected task, even with skewed role counts.
      CROSS JOIN LATERAL (
        SELECT summary, status FROM tasks WHERE id=ranked.id LIMIT 1
      ) detail
      WHERE ranked.position <= 2
      ORDER BY ranked.role, ranked.created_at DESC, ranked.id DESC`,
      referencedSkillIds.length
        ? sql`SELECT id, slug, name, origin, latest_version FROM skills
            WHERE id = ANY(${referencedSkillIds}::text[])
              AND (scope_kind = 'builtin' OR (scope_kind = 'project' AND repository_id = ${repositoryId}))`
        : Promise.resolve([]),
      trustedCachedRuleFiles(store, repositoryId),
    ]);
    for (const row of rows) {
      const items = recent.get(row.role) ?? [];
      items.push({ id: row.id, summary: row.summary, status: row.status });
      recent.set(row.role, items);
    }
    for (const row of skillRows) {
      skillMetaById.set(String(row.id), {
        id: String(row.id),
        slug: String(row.slug),
        name: String(row.name || row.slug),
        origin: String(row.origin),
        latest_version: Number(row.latest_version) || 1,
      });
    }
    repositorySkills = trustedRules
      ? [...new Set(
        Object.keys(trustedRules.files)
          .map(path => /^\.agents\/skills\/([^/]+)\/SKILL\.md$/.exec(path)?.[1])
          .filter((slug): slug is string => Boolean(slug)),
      )].sort()
      : [];
  }
  const limits = roleConcurrency(store, repositoryId, policy, config);
  const now = Date.now();

  // Read together: the due queue (with whether each waits for an unfinished review, and its origin), the role_capacity
  // waits, the live role runs and the project's counts. Only the input's executor_role is read, never the whole input.
  const sql = store.pg.sql;
  const [queuedRows, capacityRows, runningRows, [counts]] = await Promise.all([
    sql`SELECT t.id,t.kind,t.phase,t.summary,t.priority,t.object_number,t.created_at,t.updated_at,
        jsonb_build_object('executor_role',t.input->'executor_role')::text AS input,${taskTargetSelectPg(sql)} AS target_meta,
        ${reviewWaitSatisfied(sql)} AS eligible,o.task_id AS origin_task_id,o.source_kind,o.executor_role
      FROM tasks t LEFT JOIN task_origins o ON o.task_id=t.id
      WHERE t.repository_id=${repositoryId} AND t.status='queued' AND t.next_run_at<=${new Date(now)} ORDER BY t.created_at,t.id LIMIT ${queueScanLimit + 1}`,
    // #283: tasks waiting in retry_wait explicitly due to `role_capacity` belong to that role's slot wait queue.
    sql`SELECT t.id,t.kind,t.phase,t.summary,t.priority,t.object_number,t.created_at,t.updated_at,${taskTargetSelectPg(sql)} AS target_meta FROM tasks t
      WHERE t.repository_id=${repositoryId} AND t.status='retry_wait' AND t.error_code='role_capacity' ORDER BY t.updated_at,t.created_at,t.id LIMIT ${queueScanLimit + 1}`,
    // Active child worker runs per task so Role View knows when Manager has handed the active baton to a worker; the
    // partial index task_runs_running holds only live rows, already in started_at, id order.
    sql`SELECT r.id AS run_id,r.task_id,r.role,r.role_instance_id,r.started_at,t.object_number,t.kind,t.summary,t.priority,t.phase,${taskTargetSelectPg(sql)} AS target_meta
      FROM task_runs r JOIN tasks t ON t.id=r.task_id
      WHERE r.status='running' AND r.role IS NOT NULL AND t.repository_id=${repositoryId} ORDER BY r.started_at,r.id`,
    // Each count from its partial index (tasks_activity, tasks_queue) rather than a scan of the project's history.
    sql`SELECT (SELECT count(*) FROM tasks WHERE repository_id=${repositoryId} AND ${statusIn(sql, 'status', [...taskGroups.active])})::int AS running_tasks,
      (SELECT count(*) FROM tasks WHERE repository_id=${repositoryId} AND status='queued')::int AS queued_tasks,
      (SELECT count(*) FROM tasks WHERE repository_id=${repositoryId} AND status='retry_wait' AND error_code='role_capacity')::int AS capacity_waiting_tasks`,
  ]);
  const queued = oldRows(queuedRows) as Row[];
  let truncated = queued.length > queueScanLimit;
  if (truncated) queued.length = queueScanLimit;
  const eligible = queued.filter(task => task.eligible);

  const origins = new Map<string, Row>();
  for (const task of eligible) {
    if (task.origin_task_id !== null) origins.set(String(task.id), { task_id: task.id, source_kind: task.source_kind, executor_role: task.executor_role });
  }

  const attribution = new Map<string, string>();
  let unsupported: string[] = [];
  let unattributedQueued = 0;
  if (!config.enabled) {
    unsupported = ['role_queue'];
  } else {
    for (const task of eligible) {
      const target = attributeControllerQueuedRole(task, config, origins.get(String(task.id)) ?? null);
      if (target) attribution.set(String(task.id), target);
      else unattributedQueued++;
    }
  }

  const capacityWaiting = oldRows(capacityRows) as Row[];
  if (capacityWaiting.length > queueScanLimit) {
    truncated = true;
    capacityWaiting.length = queueScanLimit;
  }
  const capacityByRole = new Map<string, Row[]>();
  for (const task of capacityWaiting) {
    const target = await attributeCapacityWaitingRole(store, String(task.id), config);
    if (!target) continue;
    const list = capacityByRole.get(target) ?? [];
    list.push(task);
    capacityByRole.set(target, list);
  }

  const ready = eligible.map((task, index) => ({
    task,
    position: index + 1,
    role: unsupported.length ? null : attribution.get(task.id) ?? null,
    queue_reason: 'queued' as const,
  }));

  const allRunning = oldRows(runningRows) as Row[];
  const workerRunningTasks = new Set(
    allRunning.filter(r => String(r.role) !== config.controller.role).map(r => String(r.task_id)),
  );
  const runningByRole = new Map<string, Row[]>();
  for (const r of allRunning) {
    const roleId = String(r.role);
    const list = runningByRole.get(roleId) ?? [];
    list.push(r);
    runningByRole.set(roleId, list);
  }

  const models = resolveModelNames(store, repositoryId, policy);

  const roles = config.roles.map(role => {
    const harnessDef = harnesses.find(h => h.id === role.harness_ref.id);
    const resolvedModel = harnessDef?.externalModel
      ? null
      : role.model_profile_ref?.model_id
        ? (models.byId.get(role.model_profile_ref.model_id) ?? role.model_profile_ref.name ?? null)
        : models.fallback;

    const running = (runningByRole.get(role.role_id) ?? []).map(run => ({
      run_id: run.run_id,
      task_id: run.task_id,
      object_number: run.object_number,
      target: parseTaskTargetMeta(run.target_meta),
      kind: run.kind,
      summary: run.summary ?? '',
      priority: run.priority ?? 'P2',
      phase: run.phase ?? null,
      role_instance_id: run.role_instance_id,
      started_at: run.started_at,
      delegated_active: role.role_id === config.controller.role && workerRunningTasks.has(String(run.task_id)),
    }));

    const capTasks = role.enabled ? (capacityByRole.get(role.role_id) ?? []) : [];
    const queuedMine = ready.filter(entry => entry.role === role.role_id && role.enabled);
    const combined = [
      ...capTasks.map((task, idx) => ({
        task_id: task.id,
        object_number: task.object_number,
        target: parseTaskTargetMeta(task.target_meta),
        kind: task.kind,
        summary: task.summary ?? '',
        priority: task.priority ?? 'P2',
        queued_at: task.updated_at || task.created_at,
        position: idx + 1,
        queue_reason: 'role_capacity',
      })),
      ...queuedMine.map(entry => ({
        task_id: entry.task.id,
        object_number: entry.task.object_number,
        target: parseTaskTargetMeta(entry.task.target_meta),
        kind: entry.task.kind,
        summary: entry.task.summary ?? '',
        priority: entry.task.priority ?? 'P2',
        queued_at: entry.task.created_at,
        position: entry.position,
        queue_reason: entry.queue_reason,
      })),
    ];
    if (combined.length > limit) truncated = true;
    const limitValue = limits[role.role_id] ?? null;

    const poolSkills = pool
      ? (role.skill_refs ?? []).map(ref => {
        const meta = skillMetaById.get(ref.skill_id);
        const builtin = !meta ? builtinSkillEntry(store, ref.skill_id) : undefined;
        const slug = meta?.slug ?? builtin?.skill.slug ?? ref.slug ?? ref.skill_id.split(':').at(-1) ?? ref.skill_id;
        const origin = meta?.origin ?? (ref.skill_id.startsWith('builtin:') ? 'builtin' : ref.skill_id.startsWith('repository:') ? 'repository' : 'console');
        const name = meta?.name ?? builtin?.skill.name ?? slug;
        const version = Number(ref.version) || 1;
        const latestVersion = Number(meta?.latest_version ?? builtin?.version.version ?? builtin?.skill.latest_version ?? version);
        return {
          skill_id: ref.skill_id,
          slug,
          name,
          origin,
          version,
          latest_version: latestVersion,
          has_upgrade: !config.follows_default && origin === 'builtin' && latestVersion > version,
        };
      })
      : undefined;

    return {
      role: role.role_id,
      ...(pool ? { recent: recent.get(role.role_id) ?? [], skill_count: role.skill_refs?.length ?? 0, skills: poolSkills } : {}),
      name: role.name,
      responsibility: role.responsibility,
      kind: role.kind,
      enabled: !!role.enabled,
      harness: role.harness_ref.id,
      model: resolvedModel,
      limit: limitValue,
      limit_source: limitValue === null ? 'unset' : 'policy',
      running,
      ready: combined.slice(0, limit),
    };
  });

  const version = createHash('sha256')
    .update(JSON.stringify({ revision: config.revision, updated_at: config.updated_at ?? null, limits }))
    .digest('hex')
    .slice(0, 16);
  const enforced = config.roles.some(role => roleKind(role.role_id) !== 'observer' && (limits[role.role_id] ?? null) !== null);

  return {
    version,
    updated_at: config.updated_at ?? null,
    enforced,
    ...(pool ? { config_revision: config.revision, follows_default: !!config.follows_default, repository_skills: repositorySkills } : {}),
    project: {
      task_concurrency: policy?.task_concurrency == null ? defaultConcurrency(store) : Number(policy.task_concurrency),
      task_concurrency_default: defaultConcurrency(store),
      running_tasks: Number(counts?.running_tasks ?? 0),
      queued_tasks: Number(counts?.queued_tasks ?? 0),
      capacity_waiting_tasks: Number(counts?.capacity_waiting_tasks ?? 0),
      ...(unattributedQueued > 0 ? { unattributed_queued: unattributedQueued } : {}),
    },
    unsupported,
    roles,
    ready_more: truncated,
  };
}
