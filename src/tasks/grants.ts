import { lockProjectConfiguration, readPolicy, writePolicy } from '../projects/repo/configuration.js';
import type { Store, Row } from '../storage/database.js';
import { fail } from '../core/security.js';
import { stop } from '../agent/common.js';
import { insertTaskLog } from '../storage/payloads.js';
import { covers, lowestTier, projectCeiling, ceilingMessage, ceilingTitles, writeLevel, type Ceiling, type WriteTier } from '../projects/ceiling.js';
import {
  grantTierToCeiling,
  isGithubWriteGrantTier,
  permissionGrantFromWrites,
  permissionGrantToWrites,
  type GithubPermissionGrant,
  type GithubWriteGrantTier,
} from '../projects/permission-grant.js';
import { githubWriteTier, type RolePermissions } from '../roles/permissions.js';
import { sourceTiers, taskWriteTier } from './management.js';
import { pullRequestRefusal } from './pull-request.js';
import { appendHistory } from './repo/history.js';
import { readTask, updateTask } from './repo/tasks.js';
import { oldRows } from './repo/shape.js';

/**
 * Granted writes (#814, #1122). Every task created by the Manager, Feishu, or the console is one generic task
 * (`kind = 'task.request'`) whose GitHub deliveries are platform tools gated by `capability_ceiling`, `task_write_grants`,
 * and the GitHub write tiers of the task's sources (#1540): each write needs its tier from the project and from every
 * source, the roles that created or delegated the task and the group that created it.
 */
export interface GrantDefinition { id: string; title: string; tool: string; level: Ceiling; detail: string; roleGrantable?: boolean }
export const grantCatalog: GrantDefinition[] = [
  { id: 'pull_request', title: '开或更新 bot PR', tool: 'push_bot_branch', level: 'develop',
    detail: '通过控制面安全扫描与独立 QA 门禁（开启时）后执行真实 git push 推送 bot 分支，并通过受窄 github_write 开或更新 bot PR；也可按请求或规则改本任务 Issue/PR 及其 bot PR 的负责人。' },
  { id: 'review', title: '发布正式检视', tool: 'post_review', level: 'comment',
    detail: '在本项目的 PR 或 Issue 上发布正式检视（支持 diff 锚点校验、汇总评论原地更新与已修复线程自动 resolve；Issue 检视还可在项目能力上限及来源档位 ≥ issue 时一并移除冲突旧标签并按规则指派尚无负责人的 Issue，绝不覆盖已有负责人）；从不批准或要求修改。也可以按请求或规则改这个 Issue/PR 的负责人。' },
  { id: 'github', title: '评论、标签和 Issue', tool: 'github_write', level: 'comment',
    detail: '按 GitHub REST 写评论、标签、Issue 等；每次调用按这条写入所需的档位，核对项目上限和来源的 GitHub 写入档位。' },
  { id: 'actions_rerun', title: '重跑失败的 Actions 运行', tool: 'rerun_failed_run', level: 'issue',
    detail: '当所有失败 job 均由外部/瞬时原因引起时，在单次预算内请求控制面重跑该 Actions 运行。' },
  { id: 'workflow_dispatch', title: '受控触发指定 Workflow', tool: 'dispatch_workflow', level: 'issue', roleGrantable: false,
    detail: '在管理员预设的 allowed_workflows 白名单与单任务次数上限内发起 workflow_dispatch，并自动登记防自递归与返回 run_id/dispatched_at 供 subscribe_event 异步等待。' },
  { id: 'board_data', title: '受窄写入公开看板数据', tool: 'write_board_data', level: 'read', roleGrantable: false,
    detail: '按项目管理员预设的 Task Board Data Rule（path_prefix、数据扩展名、大小上限与凭据 fail-closed 扫描）写入 $BOARD_DATA_DIR 并自动触发关联自定义看板页签重建。' },
];
export const grantIds = grantCatalog.map(grant => grant.id);
const isRoleGrantable = (write: string) => grantCatalog.find(grant => grant.id === write)?.roleGrantable !== false;
/** The write a delivery tool needs, or undefined for tools that grants do not govern. */
export const toolGrant = (tool: string) => grantCatalog.find(grant => grant.tool === tool)?.id;


export interface StoredTaskGrant {
  writes: string[];
  github_write_tier: GithubWriteGrantTier | null;
  permissions: GithubPermissionGrant;
  revision: number;
}

/** The unified permission grant stored on a task, or null for a task created before grants. */
export async function grantedPermission(store: Store, taskId: string): Promise<StoredTaskGrant | null> {
  const [row] = taskId
    ? await store.pg.sql`SELECT writes, github_write_tier, revision FROM task_write_grants WHERE task_id=${taskId}`
    : [];
  if (!row) return null;
  const writes = grantList(row.writes);
  const rawTier = typeof row.github_write_tier === 'string' && isGithubWriteGrantTier(row.github_write_tier)
    ? row.github_write_tier
    : null;
  return {
    writes,
    github_write_tier: rawTier,
    permissions: permissionGrantFromWrites(writes, rawTier, 'issue'),
    revision: Number(row.revision ?? 0),
  };
}

/** The writes granted to a task, or null for a task created before grants (it keeps its old path). */
export async function grantedWrites(store: Store, taskId: string): Promise<string[] | null> {
  const [row] = taskId ? await store.pg.sql`SELECT writes FROM task_write_grants WHERE task_id=${taskId}` : [];
  return row ? grantList(row.writes) : null;
}
const grantList = (writes: unknown): string[] => Array.isArray(writes) ? grantIds.filter(id => writes.includes(id)) : [];

/**
 * Effective GitHub write tier for a task's `github_write` execution (#423):
 * - When `task_write_grants.github_write_tier` is explicitly set (event triggers, deterministic script fallbacks,
 *   `task_type`-mapped dispatches, or explicit unified grants), caps at `min(grant.github_write_tier, ...sourceTiers)`
 *   so a rule with `comment`/`issue` tier never inherits the Manager role's `merge` tier, and a direct `dev` script
 *   fallback inherits the rule's granted tier without expanding it. Live project `capability_ceiling` is also enforced
 *   inside `githubWrite()`.
 * - When `github_write_tier` is NULL (legacy tasks), preserves `taskWriteTier(store, task)`.
 */
export async function effectiveTaskGithubWriteTier(store: Store, task: Row): Promise<WriteTier> {
  const stored = await grantedPermission(store, String(task.id));
  if (stored && stored.github_write_tier !== null) {
    const grantTier = grantTierToCeiling(stored.github_write_tier);
    const sources = await sourceTiers(store, task);
    return lowestTier([grantTier, ...sources]);
  }
  return taskWriteTier(store, task);
}

/** Why the project refuses a write now (null when it allows it): project disabled or below `capability_ceiling`. */
export function projectRefusal(store: Store, repositoryId: string, write: string, policy: Row | undefined): { code: string; message: string; needed?: Ceiling; ceiling?: Ceiling } | null {
  const grant = grantCatalog.find(entry => entry.id === write);
  if (!grant) return { code: 'invalid_task_writes', message: `未知的写入 ${write}；可用：${grantIds.join('、')}。` };
  if (!policy?.enabled) return { code: 'task_software_disabled', message: '项目已停用。' };
  const ceiling = projectCeiling(store, repositoryId, policy);
  if (!covers(ceiling, grant.level)) return { code: 'capability_ceiling', message: ceilingMessage(grant.level, ceiling), needed: grant.level, ceiling };
  return null;
}

/** The writes a policy row lets a generic task hold. */
export const projectGrantLimit = (store: Store, repositoryId: string, policy: Row | undefined) =>
  grantIds.filter(write => !projectRefusal(store, repositoryId, write, policy));
/** Why the project refuses a write now, from the policy PostgreSQL has. */
export async function currentProjectRefusal(store: Store, repositoryId: string, write: string) {
  return projectRefusal(store, repositoryId, write, await readPolicy(store, repositoryId));
}
/** The writes the project lets a generic task hold now, from the policy PostgreSQL has. */
export async function currentGrantLimit(store: Store, repositoryId: string): Promise<string[]> {
  return projectGrantLimit(store, repositoryId, await readPolicy(store, repositoryId));
}

/**
 * Why the sources' tiers do not cover a write (null when they do): review needs comment, actions_rerun issue, pull_request
 * develop (#1540; it used to need only the project's ceiling, #381), and github comment to be granted at all.
 */
export function sourceRefusal(tiers: WriteTier[], write: string): { code: string; message: string; needed?: Ceiling; tier?: Ceiling } | null {
  const needed = writeLevel(write), short = tiers.find(tier => !covers(tier, needed));
  if (!short) return null;
  const what = write === 'review'
    ? '在 PR/Issue 上发检视'
    : write === 'actions_rerun'
      ? '重跑 Actions'
      : write === 'workflow_dispatch'
        ? '受控触发指定 Workflow'
        : write === 'board_data'
          ? '写入公开看板数据'
          : write === 'pull_request'
            ? '改代码并开 PR'
            : '写 GitHub';
  return { code: 'task_external_write_forbidden', needed, tier: short,
    message: `创建或委派这个任务的角色（或群）的 GitHub 写入档位是「${ceilingTitles[short]}」(${short})，${what}需要「${ceilingTitles[needed]}」(${needed})，不能把这项写入交给任务。` };
}

/**
 * Why a task does not hold a write now (null when it does), one rule for every delivery tool of the write: never granted,
 * above the project's ceiling, or above a source's tier (cause). Each is delivery_not_granted to the tool's caller.
 */
export async function heldWriteRefusal(store: Store, task: Row, write: string): Promise<{ code: 'delivery_not_granted'; cause: string; message: string; missing: string } | null> {
  if (!((await grantedWrites(store, String(task.id))) ?? []).includes(write))
    return { code: 'delivery_not_granted', cause: 'not_granted', missing: 'grant:' + write, message: `This task does not hold the ${write} write now. Ask the Manager to grant it (grant_writes), or report what is missing.` };
  const project = projectRefusal(store, String(task.repository_id), write, await readPolicy(store, String(task.repository_id)) ?? {});
  if (project) return { code: 'delivery_not_granted', cause: project.code, missing: project.needed ? 'capability_ceiling:' + project.needed : 'project', message: project.message };
  const source = sourceRefusal(await sourceTiers(store, task), write);
  return source ? { code: 'delivery_not_granted', cause: source.code, missing: 'source:' + write, message: source.message } : null;
}

/**
 * Whether a refusal of a write the task was granted is one it waits out (#1540): the project's ceiling or a source's tier is
 * below the write now. A write never granted (not_granted) or refused for another reason does not wait.
 */
export const waitsForPermission = (cause: string) => cause === 'capability_ceiling' || cause === 'task_external_write_forbidden';
// The stop code of such a wait: the card says the task goes on by itself, unlike delivery_not_granted, which needs a grant.
export const permissionWaitCode = 'granted_write_lowered';
const history = (store: Store, task: Row, type: string, data: unknown) =>
  appendHistory(store, String(task.id), type, JSON.stringify(data), { actor: 'framework', repositoryId: task.repository_id == null ? null : String(task.repository_id) });
/**
 * Stops a delivery the task was granted but may not make now (its ceiling or a source's tier is lower, #1540): the task waits
 * in waiting_permission instead of ending as a report, and resumePermissionWaits queues it again once the write is held.
 * One small row per task: the engine checks these rows every tick, so it never scans tasks (whose rows carry the input) or
 * task_history, and only tasks that waited under this rule go on by themselves, never older ones.
 * target: what a review was written for (its object and head), kept in the task history.
 */
export async function waitForPermission(store: Store, task: Row, write: string, why: { cause: string; missing: string; message: string }, target?: { number: number; head_sha: string | null }): Promise<never> {
  await store.pg.transaction(async sql => {
    await sql`INSERT INTO task_permission_waits (task_id, write, missing, created_at, resumed_at) VALUES (${String(task.id)}, ${write}, ${why.missing}, now(), NULL)
      ON CONFLICT (task_id) DO UPDATE SET write = excluded.write, missing = excluded.missing, created_at = excluded.created_at, resumed_at = NULL`;
    await history(store, task, 'permission_wait', { write, cause: why.cause, missing: why.missing, ...(target ? { target } : {}) });
  });
  return stop(permissionWaitCode, 'waiting_permission', why.message + '任务停在这里，什么都没写；这项写入重新够到后自动继续，不用点「重试」。');
}
/**
 * Ends the wait of a saved review that waited for its permission (#1540), and says whether there was one. The review path
 * asks this when the reviewed head moved before publication: a review that waited may be long out of date, so it is
 * reviewed again on the new head instead of being published. A finished task's wait is removed with the task's change of state.
 */
export async function endReviewWait(store: Store, task: Row): Promise<boolean> {
  return (await store.pg.sql`DELETE FROM task_permission_waits WHERE task_id = ${String(task.id)} AND write = 'review'`).count > 0;
}
// Tasks whose wait could not be checked, logged once per process instead of on every tick.
// Bounded per-store map with TTL and automatic reconciliation against current waiting task ids.
const DEFAULT_MAX_FAULTED_WAITS = 1024;
const FAULTED_WAITS_TTL_MS = 24 * 60 * 60_000;
let maxFaultedWaits = DEFAULT_MAX_FAULTED_WAITS;
const faultedWaitsByStore = new WeakMap<Store, Map<string, number>>();

function faultedWaitsOf(store: Store): Map<string, number> {
  let map = faultedWaitsByStore.get(store);
  if (!map) {
    map = new Map();
    faultedWaitsByStore.set(store, map);
  }
  return map;
}

function pruneFaultedWaits(map: Map<string, number>, now = Date.now(), activeIds?: ReadonlySet<string>): void {
  for (const [id, at] of map) {
    if (now - at >= FAULTED_WAITS_TTL_MS || (activeIds && !activeIds.has(id))) {
      map.delete(id);
    }
  }
  while (map.size > maxFaultedWaits) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Diagnostic and test helpers for bounded faulted permission-wait logging cache. */
export function getFaultedPermissionWaitsCountForTest(store: Store): number {
  const map = faultedWaitsByStore.get(store);
  if (!map) return 0;
  pruneFaultedWaits(map);
  return map.size;
}

export function setMaxFaultedPermissionWaitsForTest(limit: number | null): void {
  maxFaultedWaits = limit === null ? DEFAULT_MAX_FAULTED_WAITS : Math.max(1, Math.floor(limit));
}

/**
 * Queues again the tasks waiting for a write they hold now (#1540): a raised ceiling or a source's tier. Each engine tick
 * checks them, so no person has to press retry; a task that still lacks the write keeps waiting.
 */
export async function resumePermissionWaits(store: Store, active: (id: string) => boolean): Promise<void> {
  const waits = await store.pg.sql`SELECT w.task_id AS id, w.write, t.repository_id FROM task_permission_waits w JOIN tasks t ON t.id = w.task_id
    WHERE w.resumed_at IS NULL AND t.status = 'waiting_permission' AND t.error_code = ${permissionWaitCode}`;
  const faulted = faultedWaitsOf(store);
  const waitingIds = new Set(waits.map(wait => String(wait.id)));
  const nowMs = Date.now();
  pruneFaultedWaits(faulted, nowMs, waitingIds);
  for (const wait of waits) {
    const id = String(wait.id), task = { id, repository_id: wait.repository_id }, write = String(wait.write);
    if (active(id)) continue;
    try {
      if (await heldWriteRefusal(store, task, write)) {
        faulted.delete(id);
        continue;
      }
      await store.pg.transaction(async sql => {
        const now = new Date().toISOString();
        if (!await updateTask(store, id, { status: 'queued', error_code: null, next_run_at: 0, updated_at: now }, sql => sql`status = 'waiting_permission'`)) return;
        // A review keeps its row until it is published (see endReviewWait); any other write needs nothing more from the wait.
        if (write === 'review') await sql`UPDATE task_permission_waits SET resumed_at = ${now} WHERE task_id = ${id}`;
        else await sql`DELETE FROM task_permission_waits WHERE task_id = ${id}`;
        await history(store, task, 'permission_resumed', { write, code: permissionWaitCode });
        await insertTaskLog(store, task, JSON.stringify({ type: 'queued', code: permissionWaitCode, detail: `「${write}」写入的权限已经补上，任务自动续上。` }), now);
      });
      faulted.delete(id);
    } catch (error) {
      // One task whose sources cannot be read (a damaged origin chain) keeps waiting; it never stops the others' resumption.
      const prev = faulted.get(id);
      if (prev === undefined || nowMs - prev >= FAULTED_WAITS_TTL_MS) {
        faulted.delete(id);
        faulted.set(id, nowMs);
        pruneFaultedWaits(faulted, nowMs);
        console.error(`[engine] permission wait of task ${id}: ${(error as Error)?.message}`);
      }
    }
  }
}

/** The granted writes that both ceilings allow now; a narrowed project or source takes effect at once. */
export async function effectiveWrites(store: Store, task: Row, sources?: WriteTier[]): Promise<string[]> {
  sources ??= await sourceTiers(store, task);
  const limit = projectGrantLimit(store, String(task.repository_id), await readPolicy(store, String(task.repository_id)) ?? {});
  return ((await grantedWrites(store, String(task.id))) ?? []).filter(write => limit.includes(write) && !sourceRefusal(sources, write));
}

/** The writes a create call asks for: its explicit list, plus defaults from `intent` or `endpoint`. */
export function requestedWrites(input: { writes?: unknown; intent?: unknown; endpoint?: unknown }): string[] {
  if (input.writes !== undefined && (!Array.isArray(input.writes) || input.writes.some(write => typeof write !== 'string' || !grantIds.includes(write))))
    fail(400, 'invalid_task_writes', 'writes', { allowed: grantIds });
  const development = input.intent === 'development' || (input.intent === undefined && input.endpoint === 'reviewable_pull_request');
  const review = input.intent === 'review';
  const writes = new Set<string>([
    ...((input.writes as string[] | undefined) ?? []),
    ...(development ? ['pull_request'] : []),
    ...(review ? ['review'] : []),
  ]);
  if ((input.intent === 'report' || input.intent === 'test') && writes.has('pull_request')) fail(400, 'invalid_task_intent', 'intent');
  return grantIds.filter(write => writes.has(write));
}

/** Refuses (403, nothing written) a write either ceiling does not allow. */
export async function assertGrantable(store: Store, repositoryId: string, writes: string[], sources: WriteTier[]) {
  if (!writes.length) return;
  const policy = await readPolicy(store, repositoryId) ?? {};
  for (const write of writes) {
    const refusal = projectRefusal(store, repositoryId, write, policy) ?? sourceRefusal(sources, write);
    if (refusal) fail(refusal.code === 'invalid_task_writes' ? 400 : 403, refusal.code, 'writes', { write, ...refusal });
  }
}

/** Records a task's grant (the first one, or a change) with its history entry and audit. */
export async function setGrant(
  store: Store,
  task: Row,
  writes: string[],
  actor: string,
  reason: string | null,
  options?: { githubWriteTier?: GithubWriteGrantTier | null },
) {
  const id = String(task.id);
  const explicitTier = options?.githubWriteTier !== undefined
    ? (options.githubWriteTier !== null && isGithubWriteGrantTier(options.githubWriteTier) ? options.githubWriteTier : null)
    : undefined;
  let normalizedWrites = grantIds.filter(grant => writes.includes(grant));
  if (explicitTier !== undefined && explicitTier !== null) {
    const withoutGithub = normalizedWrites.filter(w => w !== 'github');
    normalizedWrites = grantIds.filter(w => withoutGithub.includes(w) || (w === 'github' && explicitTier !== 'none'));
  }
  const ordered = normalizedWrites;
  return store.pg.transaction(async sql => {
    // The grant row is locked while the next revision is decided, so two grants of one task never share a revision.
    const [current] = await sql`SELECT writes, github_write_tier, revision FROM task_write_grants WHERE task_id = ${id} FOR UPDATE`;
    const before = current ? grantList(current.writes) : null;
    const beforeTier = current && typeof current.github_write_tier === 'string' && isGithubWriteGrantTier(current.github_write_tier)
      ? current.github_write_tier
      : null;
    const nextTier: GithubWriteGrantTier | null = explicitTier !== undefined
      ? explicitTier
      : ordered.includes('github')
        ? beforeTier
        : (beforeTier !== null ? 'none' : null);
    const now = new Date().toISOString();
    if (before && JSON.stringify(before) === JSON.stringify(ordered) && beforeTier === nextTier) {
      return { writes: ordered, github_write_tier: nextTier, changed: false };
    }
    const revision = Number(current?.revision ?? 0) + 1;
    await sql`INSERT INTO task_write_grants (task_id, writes, github_write_tier, revision, updated_at)
      VALUES (${id}, ${JSON.stringify(ordered)}::text::jsonb, ${nextTier}, ${revision}, ${now})
      ON CONFLICT (task_id) DO UPDATE SET writes = excluded.writes, github_write_tier = excluded.github_write_tier, revision = excluded.revision, updated_at = excluded.updated_at`;
    const added = ordered.filter(write => !before?.includes(write)), removed = (before ?? []).filter(write => !ordered.includes(write));
    await appendHistory(store, id, before ? 'writes_granted' : 'writes_initial', JSON.stringify({ writes: ordered, ...(nextTier !== null ? { github_write_tier: nextTier } : {}), added, removed, revision, actor, reason }),
      { actor, createdAt: now, repositoryId: task.repository_id == null ? null : String(task.repository_id) });
    // The audit names the task in its text (the grant's change), not as the resource: it stays an audit row only.
    if (before) store.audit(actor, 'task.grant_writes', `${id}: ${(before).join(',') || '-'} -> ${ordered.join(',') || '-'}${nextTier ? ` [tier:${nextTier}]` : ''}${reason ? ' (' + reason.slice(0, 200) + ')' : ''}`, String(task.repository_id));
    return { writes: ordered, github_write_tier: nextTier, changed: true, revision, added, removed };
  });
}

export async function grantTaskWrites(
  store: Store,
  task: Row,
  input: { writes?: unknown; github_write_tier?: unknown; reason?: unknown },
  actor: string,
  granter: RolePermissions[],
) {
  const granterTiers = granter.map(permissions => githubWriteTier(permissions));
  const currentGrant = await grantedPermission(store, String(task.id));
  if (!currentGrant) return fail(409, 'task_writes_not_grantable', 'task_id', { message: '这个任务创建于交付工具之前，按原来的流程完成，不能再授予写入。' });
  if (['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded'].includes(String(task.status))) return fail(409, 'task_already_delivered');
  if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 2000) return fail(400, 'invalid_grant_reason', 'reason');
  let requestedTier: GithubWriteGrantTier | undefined = undefined;
  if (input.github_write_tier !== undefined && input.github_write_tier !== null) {
    if (!isGithubWriteGrantTier(input.github_write_tier)) {
      return fail(400, 'invalid_task_writes', 'github_write_tier');
    }
    requestedTier = input.github_write_tier;
  }
  const baseWrites = input.writes !== undefined
    ? requestedWrites({ writes: input.writes ?? null, intent: null })
    : requestedTier !== undefined
      ? permissionGrantToWrites({ github_write_tier: requestedTier, capabilities: currentGrant.permissions.capabilities })
      : requestedWrites({ writes: null, intent: null });
  const writes = requestedTier !== undefined
    ? grantIds.filter(w => (w === 'github' ? requestedTier !== 'none' : baseWrites.includes(w)))
    : baseWrites;
  const before = currentGrant.writes, added = writes.filter(write => !before.includes(write));
  if (granter.length > 0) {
    const blocked = added.find(write => !isRoleGrantable(write));
    if (blocked) {
      fail(403, 'task_external_write_forbidden', 'writes', {
        write: blocked,
        message: `写入权限「${blocked}」仅允许由人类项目管理员或事件触发规则在创建任务时预先绑定，任务角色不可动态授予。`,
      });
    }
  }
  return store.pg.transaction(async () => {
    const allSources = [...await sourceTiers(store, task), ...granterTiers];
    await assertGrantable(store, String(task.repository_id), added, allSources);
    if (requestedTier && requestedTier !== 'none') {
      const needed = grantTierToCeiling(requestedTier);
      const policy = await readPolicy(store, String(task.repository_id)) ?? {};
      if (!policy.enabled) fail(403, 'task_software_disabled', 'github_write_tier', { message: '项目已停用。' });
      const ceiling = projectCeiling(store, String(task.repository_id), policy);
      if (!covers(ceiling, needed)) fail(403, 'capability_ceiling', 'github_write_tier', { needed, ceiling, message: ceilingMessage(needed, ceiling) });
      const shortSource = allSources.find(t => !covers(t, needed));
      if (shortSource) {
        fail(403, 'task_external_write_forbidden', 'github_write_tier', {
          needed,
          tier: shortSource,
          message: `来源或授权方的 GitHub 写入档位是「${ceilingTitles[shortSource]}」(${shortSource})，授予「${ceilingTitles[needed]}」(${needed}) 档位被拒绝。`,
        });
      }
    }
    const result = await setGrant(store, task, writes, actor, String(input.reason).trim(), requestedTier !== undefined ? { githubWriteTier: requestedTier } : undefined);
    if (added.includes('pull_request')) {
      // The grant above is not committed yet: the refusal reads the task and its grant in this transaction.
      const refusal = await pullRequestRefusal(store, (await readTask(store, String(task.id)))!);
      if (refusal) fail(403, refusal.code, 'writes', { write: 'pull_request', ...refusal });
    }
    return { task_id: String(task.id), ...result, effective: await effectiveWrites(store, task) };
  });
}

export type ReviewCheckBlockingConclusion = 'failure' | 'action_required';

export interface ReviewCheckGates {
  blocking_conclusion: ReviewCheckBlockingConclusion;
  fail_closed: boolean;
  request_changes_on_veto: boolean;
}

export function reviewCheckGates(policy: Row | undefined): ReviewCheckGates {
  let saved: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(policy?.delivery_gates ?? '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) saved = parsed as Record<string, unknown>;
  } catch { /* defaults */ }
  const blockingConclusion: ReviewCheckBlockingConclusion = saved.review_check_blocking_conclusion === 'failure'
    ? 'failure'
    : 'action_required';
  return {
    blocking_conclusion: blockingConclusion,
    fail_closed: saved.review_check_fail_closed !== false,
    request_changes_on_veto: saved.review_request_changes_on_veto === true,
  };
}

export function pullRequestQaGate(_store: Store, _repositoryId: string, policy: Row | undefined): boolean {
  try { return JSON.parse(String(policy?.delivery_gates ?? '{}'))?.pull_request_qa !== false; } catch { return true; }
}

/** Whether a bot PR of the project needs independent QA now, from the policy PostgreSQL has. */
export async function pullRequestQaRequired(store: Store, repositoryId: string): Promise<boolean> {
  return pullRequestQaGate(store, repositoryId, await readPolicy(store, repositoryId));
}

const DELIVERY_GATE_KEYS = [
  'pull_request_qa',
  'review_check_blocking_conclusion',
  'review_check_fail_closed',
  'review_request_changes_on_veto',
] as const;

export async function setDeliveryGates(store: Store, repositoryId: string, value: unknown, actor: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !(DELIVERY_GATE_KEYS as readonly string[]).includes(key)))
    fail(400, 'invalid_delivery_gates', 'delivery_gates');
  const raw = value as Record<string, unknown>;
  if (!DELIVERY_GATE_KEYS.some(key => key in raw)) fail(400, 'invalid_delivery_gates', 'delivery_gates');
  if ('pull_request_qa' in raw && typeof raw.pull_request_qa !== 'boolean') fail(400, 'invalid_delivery_gates', 'delivery_gates');
  if ('review_check_blocking_conclusion' in raw && !['failure', 'action_required'].includes(String(raw.review_check_blocking_conclusion)))
    fail(400, 'invalid_delivery_gates', 'delivery_gates');
  if ('review_check_fail_closed' in raw && typeof raw.review_check_fail_closed !== 'boolean') fail(400, 'invalid_delivery_gates', 'delivery_gates');
  if ('review_request_changes_on_veto' in raw && typeof raw.review_request_changes_on_veto !== 'boolean') fail(400, 'invalid_delivery_gates', 'delivery_gates');
  await store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const policy = await readPolicy(store, repositoryId);
    let saved: Record<string, unknown> = {};
    try { const parsed = JSON.parse(String(policy?.delivery_gates ?? '{}')); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) saved = parsed; } catch { saved = {}; }
    const beforeQa = pullRequestQaGate(store, repositoryId, policy);
    const afterQa = typeof raw.pull_request_qa === 'boolean' ? raw.pull_request_qa : beforeQa;
    const beforeReview = reviewCheckGates(policy);
    const afterBlocking: ReviewCheckBlockingConclusion = typeof raw.review_check_blocking_conclusion === 'string'
      ? (raw.review_check_blocking_conclusion as ReviewCheckBlockingConclusion)
      : beforeReview.blocking_conclusion;
    const afterFailClosed = typeof raw.review_check_fail_closed === 'boolean' ? raw.review_check_fail_closed : beforeReview.fail_closed;
    const afterReqChanges = typeof raw.review_request_changes_on_veto === 'boolean' ? raw.review_request_changes_on_veto : beforeReview.request_changes_on_veto;

    const { plan_first_mode: _retiredPlanFirst, ...keptSaved } = saved;
    const gates: Record<string, unknown> = { ...keptSaved, pull_request_qa: afterQa };
    if ('review_check_blocking_conclusion' in raw || keptSaved.review_check_blocking_conclusion !== undefined) gates.review_check_blocking_conclusion = afterBlocking;
    if ('review_check_fail_closed' in raw || keptSaved.review_check_fail_closed !== undefined) gates.review_check_fail_closed = afterFailClosed;
    if ('review_request_changes_on_veto' in raw || keptSaved.review_request_changes_on_veto !== undefined) gates.review_request_changes_on_veto = afterReqChanges;
    await writePolicy(store, sql, repositoryId, { delivery_gates: JSON.stringify(gates) });
    if (beforeQa !== afterQa) store.audit(actor, 'policy.delivery_gates', `pull_request_qa: ${beforeQa} -> ${afterQa}`, repositoryId);
    if (beforeReview.blocking_conclusion !== afterBlocking) store.audit(actor, 'policy.delivery_gates', `review_check_blocking_conclusion: ${beforeReview.blocking_conclusion} -> ${afterBlocking}`, repositoryId);
    if (beforeReview.fail_closed !== afterFailClosed) store.audit(actor, 'policy.delivery_gates', `review_check_fail_closed: ${beforeReview.fail_closed} -> ${afterFailClosed}`, repositoryId);
    if (beforeReview.request_changes_on_veto !== afterReqChanges) store.audit(actor, 'policy.delivery_gates', `review_request_changes_on_veto: ${beforeReview.request_changes_on_veto} -> ${afterReqChanges}`, repositoryId);
  });
}

/** What a task holds and could be granted; granter: the permissions of the role that would grant more (the Manager). */
export async function grantView(store: Store, task: Row, granter: RolePermissions[] = []) {
  const stored = await grantedPermission(store, String(task.id));
  if (!stored) return null;
  const granted = stored.writes;
  const sources = await sourceTiers(store, task), granterTiers = granter.map(permissions => githubWriteTier(permissions));
  const effective = await effectiveWrites(store, task, sources);
  const limit = (await currentGrantLimit(store, String(task.repository_id))).filter(write =>
    (granter.length === 0 || isRoleGrantable(write)) && !sourceRefusal([...sources, ...granterTiers], write));
  return {
    granted,
    effective,
    grantable: limit,
    github_write_tier: stored.github_write_tier,
    permissions: stored.permissions,
    revision: stored.revision,
    tools: ['submit_report', ...grantCatalog.filter(grant => effective.includes(grant.id)).map(grant => grant.tool)],
    pull_request_qa: await pullRequestQaRequired(store, String(task.repository_id)),
  };
}

export async function taskWritesDetail(store: Store, task: Row) {
  const view = await grantView(store, task);
  if (!view) return null;
  const rows = async (type: string) => oldRows(await store.pg.sql`SELECT data, created_at FROM task_history WHERE task_id = ${String(task.id)} AND type = ${type} ORDER BY id DESC LIMIT 20`)
    .map(row => ({ ...JSON.parse(String(row.data)), at: row.created_at }));
  return { ...view, changes: [...await rows('writes_granted'), ...(await rows('writes_initial')).map(change => ({ ...change, initial: true }))], runs: await rows('delivery_tools') };
}
