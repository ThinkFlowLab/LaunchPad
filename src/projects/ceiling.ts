import { lockProjectConfiguration, readPolicy, writePolicy } from './repo/configuration.js';
import { oldRow } from '../tasks/repo/shape.js';
import type { Store, Row } from '../storage/database.js';
import { fail } from '../core/security.js';
import { stop } from '../agent/common.js';

/**
 * The GitHub write ladder (#1540): one set of tiers for the project's capability ceiling, Feishu group bindings, the
 * management assistant and project roles. Each tier includes the one below it.
 *
 * - read: nothing is written on GitHub.
 * - comment: comments on Issues and pull requests, reviews and review comments.
 * - issue: new Issues; titles, bodies and states of Issues and pull requests; labels, assignees, milestones, locks and
 *   requested reviewers; Actions reruns.
 * - develop: code changes through the control plane's bot branches, opening pull requests, changing a pull request's base,
 *   updating its branch, dismissing reviews, starting and cancelling workflows. For assistants and groups (which never
 *   open pull requests or write branches themselves) it means the tasks they dispatch may change code and open PRs.
 * - merge: merging pull requests under the project's auto-merge policy, and, where the project allows direct branch writes,
 *   writing files, Git objects and refs directly (project roles only).
 *
 * The capability ceiling (#850, #1122) is the single project-wide gate: every write the bot makes sits under it (generic task
 * deliveries, and github_write of project roles, Feishu groups and the management assistant). A role's, group's or person's
 * tier only narrows it; event switches only decide which GitHub events reach the Manager. The former review and development
 * switches stay in the policy (review_enabled: comment or more, development_enabled: develop or more) for older readers;
 * only setCeiling writes them.
 */
export const ceilingLevels = ['read', 'comment', 'issue', 'develop', 'merge'] as const;
export type Ceiling = typeof ceilingLevels[number];
/** A tier of the ladder, wherever it is not the project's ceiling (a role, a group, a route). */
export type WriteTier = Ceiling;
export const writeTiers = ceilingLevels;
export const isCeiling = (value: unknown): value is Ceiling => (ceilingLevels as readonly unknown[]).includes(value);
const rank = (level: Ceiling) => ceilingLevels.indexOf(level);
/** Does a ceiling allow what needs `needed`? */
export const covers = (ceiling: Ceiling, needed: Ceiling) => rank(ceiling) >= rank(needed);
/** The narrowest of some tiers; read when there is none to narrow. */
export const lowestTier = (tiers: readonly Ceiling[], none: Ceiling = 'read'): Ceiling =>
  tiers.length ? tiers.reduce((low, tier) => rank(tier) < rank(low) ? tier : low) : none;
export const ceilingTitles: Record<Ceiling, string> = { read: '只读', comment: '可评论', issue: '可提 Issue', develop: '可开 PR', merge: '可合并' };
/** What each tier allows, said with its title wherever a tier is named to people or models. */
export const ceilingScopes: Record<Ceiling, string> = {
  read: '不在 GitHub 上写任何内容',
  comment: '可以在 Issue 和 PR 上评论、发检视和行内评论',
  issue: '另外可以新建 Issue，改 Issue 和 PR 的标题、正文和开关状态，加删标签、指派负责人（assignees）、里程碑、锁定、请求检视人，重跑 Actions',
  develop: '另外可以改代码（经控制面推 bot 分支）、开 PR、改 PR 目标分支、更新 PR 分支、撤销检视，触发和取消 Actions 工作流；助手和群自己不开 PR，派出的任务可以',
  merge: '另外可以按项目的自动合并策略合并 PR；项目允许直接写分支时，项目角色还可以直接写文件和分支',
};

/**
 * The level historical switches stood for, used for a policy row nothing has set the ceiling on yet: merge with the
 * development switch on (developing then included merging), issue while review or Actions failure handling was on (every
 * Issue and pull request write then), else read.
 */
export function derivedCeiling(policy: Row | undefined): Ceiling {
  if (!policy) return 'read';
  if (policy.development_enabled) return 'merge';
  let reply = false;
  try { reply = JSON.parse(String(policy.work_settings ?? '{}'))?.reply?.enabled === true; } catch { reply = false; }
  return policy.review_enabled || policy.actions_failures_enabled || reply ? 'issue' : 'read';
}
/**
 * The ceiling a policy row holds. Permission decisions pass the row PostgreSQL has now (readPolicy, or currentCeiling
 * below) or a task's frozen configuration; listings read many at once (projectCeilings).
 */
export function projectCeiling(_store: Store, _repositoryId: string, policy: Row | undefined): Ceiling {
  return isCeiling(policy?.capability_ceiling) ? policy!.capability_ceiling : derivedCeiling(policy);
}
/** The project's ceiling now, from PostgreSQL. */
export async function currentCeiling(store: Store, repositoryId: string): Promise<Ceiling> {
  return projectCeiling(store, repositoryId, await readPolicy(store, repositoryId));
}
/** The ceilings of some projects now, from PostgreSQL in one query (listings); a project without a policy row reads 'read'. */
export async function projectCeilings(store: Store, repositoryIds: readonly string[]): Promise<Map<string, Ceiling>> {
  const ids = [...new Set(repositoryIds)];
  if (!ids.length) return new Map();
  const rows = await store.pg.sql`SELECT repository_id, capability_ceiling, development_enabled, review_enabled, actions_failures_enabled,
    work_settings FROM policies WHERE repository_id = ANY(${ids}::text[])`;
  const found = new Map(rows.map(row => [String(row.repository_id), projectCeiling(store, String(row.repository_id), oldRow(row))]));
  return new Map(ids.map(id => [id, found.get(id) ?? derivedCeiling(undefined)]));
}

// The tier each task write needs (#1540). github (github_write) is then checked per route at every call.
const writeLevels: Record<string, Ceiling> = {
  reply: 'comment',
  review: 'comment',
  github: 'comment',
  labels: 'issue',
  issue: 'issue',
  actions_rerun: 'issue',
  workflow_dispatch: 'issue',
  board_data: 'read',
  code: 'develop',
  pull_request: 'develop',
  release_notes: 'read',
};
export const writeLevel = (write: string): Ceiling => writeLevels[write] ?? 'develop';
/** The writes of a list the ceiling allows. */
export const withinCeiling = (ceiling: Ceiling, writes: string[]) => writes.filter(write => covers(ceiling, writeLevel(write)));

/**
 * The minimum ceiling level a task needs to continue running at all. Generic tasks (`task.request`) check their
 * granted writes per delivery tool call rather than stopping read-only execution; legacy in-flight rows follow their kind.
 */
export function taskRequiredCeiling(task: { kind?: unknown }): Ceiling {
  const kind = String(task.kind ?? 'task.request');
  if (kind === 'development.issue' || kind === 'development.pr' || kind === 'task.development') return 'develop';
  if (kind.startsWith('review.') || kind.startsWith('workflow.') || kind === 'actions.failures') return 'comment';
  return 'read';
}

/**
 * Why something above the ceiling was refused: the project's level and the level needed, each with what it allows. People
 * read it on refused tasks and API calls; the Manager reads it when a write is unavailable.
 */
export const ceilingMessage = (needed: Ceiling, ceiling: Ceiling) =>
  `项目能力上限为「${ceilingTitles[ceiling]}」(${ceiling}，${ceilingScopes[ceiling]})，这项操作需要「${ceilingTitles[needed]}」(${needed}，${ceilingScopes[needed]})；项目管理员可以在「项目设置 → 监听与触发」调整。`;
/** For a running task: stops with `code` (capability_ceiling, or capability_ceiling_lowered from the guard) until a person
 * raises the ceiling and retries it. */
export async function stopAboveCeiling(store: Store, repositoryId: string, needed: Ceiling, code = 'capability_ceiling', policy?: Row): Promise<void> {
  const ceiling = projectCeiling(store, repositoryId, policy ?? await readPolicy(store, repositoryId));
  if (!covers(ceiling, needed)) stop(code, 'waiting_permission', ceilingMessage(needed, ceiling));
}
/** For an API call: refuses with 403 capability_ceiling, naming the level needed and the project's level. */
export async function assertCeiling(store: Store, repositoryId: string, needed: Ceiling): Promise<void> {
  const ceiling = await currentCeiling(store, repositoryId);
  if (!covers(ceiling, needed)) fail(403, 'capability_ceiling', 'capability_ceiling', { needed, ceiling, message: ceilingMessage(needed, ceiling) });
}

/** Sets the ceiling and keeps the former switches equal to it. Lowering it stops affected tasks at their next tool call
 * (capability_ceiling_lowered, see the engine's guard); raising it lets them be retried. */
export async function setCeiling(store: Store, repositoryId: string, level: Ceiling, actor: string): Promise<void> {
  await store.pg.transaction(async sql => {
    await lockProjectConfiguration(sql, repositoryId);
    const before = projectCeiling(store, repositoryId, await readPolicy(store, repositoryId));
    await writePolicy(store, sql, repositoryId, { capability_ceiling: level, review_enabled: Number(covers(level, 'comment')), development_enabled: Number(covers(level, 'develop')) });
    if (before !== level) store.audit(actor, 'policy.capability_ceiling', `${before} -> ${level}`, repositoryId);
  });
}
/**
 * What the policy API's former switches ask for, as a ceiling, in what they meant before the ladder (#1540): review on means
 * at least issue (every Issue and pull request write), off means read; development on means merge (developing included
 * merging), off at most issue. Asking for development without review is refused, since developing includes reviews.
 */
export function legacySwitchCeiling(current: Ceiling, review: unknown, development: unknown): Ceiling {
  let level = current;
  if (review === false) level = 'read'; else if (review === true && !covers(level, 'issue')) level = 'issue';
  if (development === true) { if (review === false) fail(400, 'invalid_capability_ceiling', 'development_enabled'); level = 'merge'; }
  else if (development === false && covers(level, 'develop')) level = 'issue';
  return level;
}
