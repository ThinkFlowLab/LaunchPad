import type { Row, Store } from '../storage/database.js';
import type { Queryable } from '../db/database.js';
import { type Actor, repository, superAdmin } from './auth.js';
import { fail, fields, HttpError, text, type Json } from '../core/security.js';
import { authorize } from '../identity/authorization.js';
import { executionDenials } from '../installations/archive.js';
import { oldShape } from '../db/old-sql.js';
import { oldRows } from '../tasks/repo/shape.js';
import { markRepositoryMemberCacheDirty } from '../identity/storage.js';
import { activityOf, projectActivity, taskGroupSQL } from './project-activity.js';
import { accountActorSummaries, accountActorSummary, resolveMentionNames, type ActorSummary } from '../github/mentions.js';
import type { RunningBoards, RunningTasks, RunningWebhooks } from '../projects/removal.js';
import { accountMatchesOwner, ownerNames, requireTrustedOrgAppAccess, resolveScopeOwnerLogin, type OwnerName } from './account-scope.js';
import { lockAccount, type AccountRecord } from './accounts.js';
import { lockRepositories, removalMark, setRepositoryAccount, type RepositoryRecord } from '../projects/registry.js';

export interface AccountSwitchRuntime {
  engine?: RunningTasks;
  webhooks?: RunningWebhooks;
  boards?: RunningBoards;
  onSwitched?: (repositoryIds: string[]) => void;
}

export interface RepositoryAccountCandidate extends Json {
  account_id: string;
  account_name: string;
  account_type: string;
  app_id: string | null;
  actor_login: string | null;
  app_slug: string | null;
  scope_owner_id: string | null;
  scope_owner_login: string | null;
  installation_id: string | null;
  installed: boolean;
  credentials_configured: boolean;
  execution_denied: boolean;
  ready: boolean;
  not_ready_reason: string | null;
  synced_at: string | null;
}

function conflict(code: string, detail?: string): never {
  throw Object.assign(new HttpError(409, code), detail ? { detail } : {});
}

/** Whether an account currently has its sealed primary credential (RSA private key for GitHub App, token for bot account). */
export function accountHasCredentials(store: Store, account: Row): boolean {
  try {
    const secrets = store.secrets.open(account.credentials, `account:${account.id}`);
    return account.type === 'github_app' ? Boolean(secrets.private_key) : Boolean(secrets.token);
  } catch {
    return false;
  }
}

function buildCandidate(store: Store, row: Row, denied: Set<string>, names: Map<string, OwnerName>, actors: Map<string, ActorSummary>): RepositoryAccountCandidate {
  const accountId = String(row.account_id), repositoryId = String(row.repository_id);
  const installed = Boolean(row.installed);
  const credentialsConfigured = accountHasCredentials(store, { id: accountId, type: row.account_type, credentials: row.account_credentials });
  const executionDenied = installed && denied.has(`${accountId}\n${repositoryId}`);
  const ready = installed && credentialsConfigured && !executionDenied;
  const notReadyReason = !installed
    ? 'repository_not_installed'
    : !credentialsConfigured
      ? 'github_credentials_missing'
      : executionDenied
        ? 'installation_not_ready'
        : null;
  const actor = actors.get(accountId)!;
  const scopeOwnerId = row.account_scope_owner_id ? String(row.account_scope_owner_id) : null;
  return {
    account_id: accountId,
    account_name: String(row.account_name || ''),
    account_type: String(row.account_type || ''),
    app_id: row.account_app_id ? String(row.account_app_id) : null,
    actor_login: actor.actor_login,
    app_slug: actor.app_slug,
    scope_owner_id: scopeOwnerId,
    scope_owner_login: scopeOwnerId === null ? null : names.get(scopeOwnerId)?.login ?? scopeOwnerId,
    installation_id: row.installation_id ? String(row.installation_id) : null,
    installed,
    credentials_configured: credentialsConfigured,
    execution_denied: executionDenied,
    ready,
    not_ready_reason: notReadyReason,
    synced_at: row.synced_at ? String(row.synced_at) : null,
  };
}

function sortCandidates(candidates: RepositoryAccountCandidate[], currentAccountId?: string | null): RepositoryAccountCandidate[] {
  return candidates.sort((a, b) =>
    Number(b.ready) - Number(a.ready)
    || Number(b.account_id === currentAccountId) - Number(a.account_id === currentAccountId)
    || Number(b.account_type === 'github_app') - Number(a.account_type === 'github_app')
    || a.account_name.localeCompare(b.account_name)
    || a.account_id.localeCompare(b.account_id),
  );
}

/**
 * The accounts that list each wanted repository as installed (`installed=1`), filtered by scope_owner_id and, when a
 * repository's owner is given, by that owner; without `wanted`, every installed repository's. Three reads for any number
 * of repositories: the listings, then their execution denials and owner names (pipelined).
 */
async function candidateLists(store: Store, wanted: readonly { repository_id: string; owner_id?: string | null }[] | null,
  current: (repositoryId: string) => string | null | undefined): Promise<Map<string, RepositoryAccountCandidate[]>> {
  const byRepo = new Map<string, RepositoryAccountCandidate[]>();
  const want = wanted ? [...new Map(wanted.map(item => [item.repository_id, item])).values()] : null;
  if (want && !want.length) return byRepo;
  const sql = store.pg.sql;
  const rows = oldShape(await sql`SELECT i.account_id, i.repository_id, i.installation_id, i.installed, i.synced_at,
      a.name AS account_name, a.type AS account_type, a.app_id AS account_app_id,
      a.credentials AS account_credentials, a.scope_owner_id AS account_scope_owner_id
    FROM installed_repositories i
    JOIN accounts a ON a.id = i.account_id
    ${want ? sql`JOIN unnest(${want.map(item => item.repository_id)}::text[], ${want.map(item => item.owner_id ?? '')}::text[]) AS w(repository_id, owner_id)
      ON i.repository_id = w.repository_id AND (w.owner_id = '' OR i.owner_id = w.owner_id)` : sql``}
    WHERE i.installed AND (a.scope_owner_id IS NULL OR a.scope_owner_id = i.owner_id)`) as Row[];
  const [denied, names, actors] = await Promise.all([
    executionDenials(store, rows.filter(row => Number(row.installed)).map(row => ({ account_id: String(row.account_id), repository_id: String(row.repository_id) }))),
    ownerNames(store, rows.map(row => row.account_scope_owner_id)),
    accountActorSummaries(store, rows.map(row => ({ id: row.account_id, type: row.account_type }))),
  ]);
  for (const row of rows) {
    const repoId = String(row.repository_id), list = byRepo.get(repoId) ?? [];
    list.push(buildCandidate(store, row, denied, names, actors));
    byRepo.set(repoId, list);
  }
  for (const [repoId, list] of byRepo) sortCandidates(list, current(repoId) ?? null);
  return byRepo;
}

/** Candidate accounts that currently list `repositoryId` as installed (`installed=1`), filtered by scope_owner_id. */
export async function repositoryAccountCandidates(
  store: Store,
  repositoryId: string,
  currentAccountId?: string | null,
  expectedOwnerId?: string | null,
): Promise<RepositoryAccountCandidate[]> {
  return (await candidateLists(store, [{ repository_id: repositoryId, owner_id: expectedOwnerId || null }], () => currentAccountId)).get(repositoryId) ?? [];
}

/** Candidate accounts of the given repositories, each of the owner given with it ('' for any). */
export const repositoryCandidates = (store: Store, wanted: readonly { repository_id: string; owner_id?: string | null }[]) =>
  candidateLists(store, wanted.map(item => ({ repository_id: item.repository_id, owner_id: item.owner_id || null })), () => null);

/** Candidate accounts of every repository with at least one scope-valid `installed=1` row, or of the given ones. */
export function allRepositoryAccountCandidates(store: Store, registeredAccountByRepo?: Map<string, string>, repositoryIds?: readonly string[]): Promise<Map<string, RepositoryAccountCandidate[]>> {
  return candidateLists(store, repositoryIds ? repositoryIds.map(id => ({ repository_id: id })) : null, id => registeredAccountByRepo?.get(id));
}

/** Full list of registered projects currently bound to `accountId`, including per-project candidate accounts and active task counts. */
export async function accountRegisteredProjects(store: Store, accountId: string): Promise<Json[]> {
  const sql = store.pg.sql;
  const rows = oldRows(await sql`SELECT r.id, r.full_name, r.owner_id, r.account_id, p.enabled FROM repositories r
    JOIN policies p ON p.repository_id = r.id WHERE r.account_id = ${accountId} ORDER BY lower(r.full_name COLLATE "C"), r.id`);
  if (!rows.length) return [];
  const ids = rows.map(row => String(row.id)), registeredMap = new Map(rows.map(row => [String(row.id), String(row.account_id)]));
  const [activity, candidatesByRepo] = await Promise.all([projectActivity(sql, ids), allRepositoryAccountCandidates(store, registeredMap, ids)]);
  return rows.map(row => ({
    id: String(row.id),
    full_name: String(row.full_name),
    owner_id: String(row.owner_id),
    account_id: String(row.account_id),
    enabled: Boolean(row.enabled),
    ...activityOf(activity, String(row.id)),
    available_accounts: candidatesByRepo.get(String(row.id)) ?? [],
  }));
}

/** Accounts in their old SQLite shape, sealed credentials included, ordered as `order` says. */
async function otherAccounts(store: Store, where: (sql: Queryable) => ReturnType<Queryable>, ownFirst = false): Promise<Row[]> {
  const sql = store.pg.sql;
  return oldShape(await sql`SELECT id, name, type, app_id, credentials, created_at, scope_owner_id, created_by FROM accounts WHERE ${where(sql)}
    ORDER BY ${ownFirst ? sql`(scope_owner_id IS NOT NULL) DESC,` : sql``} created_at, id COLLATE "C"`) as Row[];
}

/** Other accounts in the system with readiness summary against all registered projects currently on `sourceAccountId`. */
export async function accountMigrationTargets(store: Store, sourceAccountId: string, scopeOwnerId?: string | null): Promise<Json[]> {
  const [projects, others] = await Promise.all([
    accountRegisteredProjects(store, sourceAccountId),
    otherAccounts(store, sql => scopeOwnerId ? sql`id <> ${sourceAccountId} AND (scope_owner_id IS NULL OR scope_owner_id = ${scopeOwnerId})` : sql`id <> ${sourceAccountId}`),
  ]);
  const [names, actors] = await Promise.all([ownerNames(store, others.map(other => other.scope_owner_id)), accountActorSummaries(store, others)]);
  return others.map(other => {
    const id = String(other.id);
    const credentialsConfigured = accountHasCredentials(store, other);
    const actor = actors.get(id)!;
    const otherScope = other.scope_owner_id ? String(other.scope_owner_id) : null;
    let readyCount = 0;
    for (const project of projects) {
      if (!accountMatchesOwner(other, String(project.owner_id))) continue;
      const candidates = (project.available_accounts as RepositoryAccountCandidate[]) || [];
      if (credentialsConfigured && candidates.some(c => c.account_id === id && c.ready)) readyCount++;
    }
    return {
      id,
      name: String(other.name),
      type: String(other.type),
      app_id: other.app_id ? String(other.app_id) : null,
      actor_login: actor.actor_login,
      app_slug: actor.app_slug,
      scope_owner_id: otherScope,
      scope_owner_login: otherScope === null ? null : names.get(otherScope)?.login ?? otherScope,
      credentials_configured: credentialsConfigured,
      ready_count: readyCount,
      total_projects: projects.length,
    };
  }).sort((a, b) =>
    Number(b.ready_count) - Number(a.ready_count)
    || Number(b.credentials_configured) - Number(a.credentials_configured)
    || a.name.localeCompare(b.name),
  );
}

/** Summarized view of a project's current account for project and super-admin settings (never contains credentials). */
export async function projectAccountSummary(store: Store, accountId: string): Promise<Json | null> {
  const [row] = oldShape(await store.pg.sql`SELECT id,name,type,app_id,credentials,scope_owner_id FROM accounts WHERE id=${accountId}`) as Row[];
  if (!row) return null;
  const actor = await accountActorSummary(store, String(row.id), String(row.type || ''));
  const scopeOwnerId = row.scope_owner_id ? String(row.scope_owner_id) : null;
  return {
    id: String(row.id),
    name: String(row.name),
    type: String(row.type),
    app_id: row.app_id ? String(row.app_id) : null,
    scope_owner_id: scopeOwnerId,
    scope_owner_login: await resolveScopeOwnerLogin(store, scopeOwnerId),
    credentials_configured: accountHasCredentials(store, row),
    actor_login: actor.actor_login,
    app_slug: actor.app_slug,
  };
}

const projectCount = async (store: Store, accountId: string): Promise<number> =>
  Number((await store.pg.sql`SELECT count(*)::int AS n FROM repositories WHERE account_id=${accountId}`)[0]!.n);

async function hasActiveTasks(store: Store, repositoryId: string, runtime?: AccountSwitchRuntime): Promise<boolean> {
  if ((runtime?.engine?.working(repositoryId)?.length ?? 0) > 0) return true;
  // PostgreSQL rather than the retired SQLite copy, which followed a claim only once it committed and was copied.
  const sql = store.pg.sql;
  return (await sql`SELECT 1 FROM task_claims WHERE repository_id=${repositoryId}
    UNION ALL SELECT 1 FROM tasks WHERE repository_id=${repositoryId} AND ${sql.unsafe(taskGroupSQL.active)} LIMIT 1`).length > 0;
}

async function hasBusyBackgroundWork(store: Store, repositoryId: string, runtime?: AccountSwitchRuntime): Promise<boolean> {
  if ((runtime?.webhooks?.workingForProject(repositoryId)?.length ?? 0) > 0) return true;
  if ((runtime?.boards?.workingForProject(repositoryId)?.length ?? 0) > 0) return true;
  return (await store.pg.sql`SELECT 1 FROM webhook_inbox WHERE repository_id=${repositoryId} AND state='processing' LIMIT 1`).length > 0;
}

async function validateRepoSwitchPreconditions(
  store: Store,
  repo: Row,
  targetAccount: Row,
  runtime?: AccountSwitchRuntime,
): Promise<void> {
  const repoId = String(repo.id);
  const fullName = String(repo.full_name || repoId);
  const targetId = String(targetAccount.id);

  if (!accountMatchesOwner(targetAccount, String(repo.owner_id))) {
    throw Object.assign(new HttpError(403, 'account_scope_mismatch'), {
      detail: `目标账号仅限所属组织使用，不能绑定到仓库 ${fullName}。`,
    });
  }
  // Read on the move's transaction, which holds the target account and the projects.
  const [installedRow] = await store.pg.sql`SELECT owner_id FROM installed_repositories WHERE account_id=${targetId} AND repository_id=${repoId} AND installed`;
  if (!installedRow) {
    conflict('target_account_not_installed', `目标账号尚未安装到仓库 ${fullName}。`);
  }
  if (String(installedRow.owner_id) !== String(repo.owner_id) || (await executionDenials(store, [{ account_id: targetId, repository_id: repoId }])).size) {
    conflict('target_installation_not_ready', `目标账号在仓库 ${fullName} 上的安装未就绪（已暂停、卸载或范围尚未同步）。`);
  }
  if (await hasActiveTasks(store, repoId, runtime)) {
    conflict('project_has_running_tasks', `项目 ${fullName} 仍有运行中的任务，请等待任务结束或停止后再切换账号。`);
  }
  if (await hasBusyBackgroundWork(store, repoId, runtime)) {
    conflict('project_busy', `项目 ${fullName} 正在处理 Webhook 或公开看板采集，请稍后重试。`);
  }
}

/** A project's public board consent and collection job follow it to its new account, in the move's transaction. */
async function migratePublicBoardRows(store: Store, sql: Queryable, repositoryId: string, fromAccountId: string, toAccountId: string): Promise<void> {
  await sql`INSERT INTO public_board_consents(account_id,repository_id)
    SELECT ${toAccountId}, repository_id FROM public_board_consents WHERE account_id=${fromAccountId} AND repository_id=${repositoryId}
    ON CONFLICT DO NOTHING`;
  await sql`DELETE FROM public_board_consents WHERE account_id=${fromAccountId} AND repository_id=${repositoryId}`;
  const jobs = await sql`SELECT * FROM public_board_jobs WHERE repository_id=${repositoryId}
    AND account_id IN (${fromAccountId}, ${toAccountId}) ORDER BY account_id FOR UPDATE`;
  const oldJob = jobs.find(job => job.account_id === fromAccountId), existingTarget = jobs.find(job => job.account_id === toAccountId);
  if (!oldJob) return;
  if (!existingTarget) {
    const nextGeneration = Number(oldJob.generation) <= Number(oldJob.collected_generation)
      ? Number(oldJob.collected_generation) + 1
      : Number(oldJob.generation);
    const nextScopes = typeof oldJob.dirty_scopes === 'string' && oldJob.dirty_scopes.trim() ? oldJob.dirty_scopes : 'all';
    await sql`UPDATE public_board_jobs
      SET account_id=${toAccountId}, generation=${nextGeneration}, attempts=0, next_attempt=0, last_error=NULL, dirty_scopes=${nextScopes}
      WHERE account_id=${fromAccountId} AND repository_id=${repositoryId}`;
  } else {
    const mergedActivePath = existingTarget.active_path || oldJob.active_path || null;
    const mergedCollected = Math.max(Number(existingTarget.collected_generation || 0), Number(oldJob.collected_generation || 0));
    const mergedGeneration = Math.max(Number(existingTarget.generation || 1), Number(oldJob.generation || 1), mergedCollected) + 1;
    const mergedLastCollected = Math.max(Number(existingTarget.last_collected_at || 0), Number(oldJob.last_collected_at || 0));
    const mergedFingerprint = existingTarget.redaction_fingerprint ?? oldJob.redaction_fingerprint ?? null;
    await sql`UPDATE public_board_jobs
      SET active_path=${mergedActivePath}, collected_generation=${mergedCollected}, generation=${mergedGeneration}, attempts=0, next_attempt=0,
        last_error=NULL, last_collected_at=${mergedLastCollected}, dirty_scopes='all', redaction_fingerprint=${mergedFingerprint}
      WHERE account_id=${toAccountId} AND repository_id=${repositoryId}`;
    await sql`DELETE FROM public_board_jobs WHERE account_id=${fromAccountId} AND repository_id=${repositoryId}`;
  }
}

/**
 * Moves projects to `toId` in one PostgreSQL transaction with their audit (each names both accounts) and `after`'s.
 * `choose` runs while the projects and the target account are locked, so a concurrent switch or account deletion cannot
 * slip in between the checks and the move; it reads the installation listing in PostgreSQL and running tasks as they
 * are at that moment. It returns the projects to move, or throws to move none.
 */
async function moveProjects(store: Store, userId: string, select: { ids: string[] } | { accountId: string }, toId: string,
  choose: (repositories: RepositoryRecord[], target: AccountRecord | undefined) => Promise<RepositoryRecord[]>, after: () => void = () => {}): Promise<RepositoryRecord[]> {
  return store.pg.transaction(async sql => {
    const target = await lockAccount(sql, toId);
    const chosen = await choose(await lockRepositories(sql, select), target);
    for (const repo of chosen) if (await removalMark(sql, repo.id)) fail(409, 'repository_deleting');
    await setRepositoryAccount(store, sql, chosen.map(repo => repo.id), toId);
    for (const repo of chosen) await migratePublicBoardRows(store, sql, repo.id, repo.account_id, toId);
    // The member caches are read again through the new account.
    for (const repo of chosen) await markRepositoryMemberCacheDirty(store, repo.id);
    for (const repo of chosen) store.audit(userId, 'repository.account_switched', `${repo.account_id} -> ${toId}`, repo.id);
    after();
    return chosen;
  });
}

/**
 * Losslessly switches a single registered repository from its current GitHub account to `targetAccountId`.
 * All project history, policies, roles, skills, secrets, notes, schedules, bot_pull_requests, and project computer
 * state remain intact.
 */
export async function switchRepositoryAccount(
  store: Store,
  user: Actor,
  repositoryId: string,
  targetAccountId: string,
  runtime?: AccountSwitchRuntime,
): Promise<Json> {
  repository(store, user, repositoryId);
  if (user.context) authorize(user.context, 'config.write', { project_id: repositoryId });
  const toId = text(targetAccountId);
  const [moved] = await moveProjects(store, user.id, { ids: [repositoryId] }, toId, async ([repo], targetAccount) => {
    if (!repo) return fail(404, 'repository_not_found');
    if (!targetAccount) return fail(404, 'account_not_found');
    if (repo.account_id === toId) conflict('account_unchanged', '项目当前已使用该处理账号。');
    if (!accountMatchesOwner(targetAccount, repo.owner_id)) {
      throw Object.assign(new HttpError(403, 'account_scope_mismatch'), {
        detail: `目标账号仅限所属组织使用，不能绑定到仓库 ${repo.full_name || repositoryId}。`,
      });
    }
    if (!accountHasCredentials(store, targetAccount)) conflict('github_credentials_missing', '目标账号未配置有效凭据。');
    await validateRepoSwitchPreconditions(store, repo, targetAccount, runtime);
    return [repo];
  });
  const [updated] = await store.pg.sql`SELECT id, full_name, owner_id, account_id FROM repositories WHERE id=${repositoryId}`;
  const result = {
    switched: true,
    repository_id: String(updated!.id),
    from_account_id: moved!.account_id,
    to_account_id: toId,
    repository: { ...updated! },
    account: await projectAccountSummary(store, toId),
    available_accounts: await repositoryAccountCandidates(store, repositoryId, toId, String(updated!.owner_id)),
    mention_names: await resolveMentionNames(store, repositoryId),
  };
  runtime?.onSwitched?.([repositoryId]);
  return result;
}

/** Registered projects within `ownerId` that `user` has `config.write` permission to manage. */
export async function organizationManagedProjects(store: Store, user: Actor, ownerId: string, filterAccountId?: string): Promise<Json[]> {
  const sql = store.pg.sql;
  const rows = oldRows(await sql`SELECT r.id, r.full_name, r.owner_id, r.account_id, a.name AS account_name, a.scope_owner_id AS account_scope_owner_id, p.enabled
    FROM repositories r
    JOIN accounts a ON a.id = r.account_id
    JOIN policies p ON p.repository_id = r.id
    WHERE r.owner_id = ${ownerId} ${filterAccountId ? sql`AND r.account_id = ${filterAccountId}` : sql``}
    ORDER BY lower(r.full_name COLLATE "C"), r.id`);
  const authorized = rows.filter(row => {
    if (user.role === 'super_admin') return true;
    const repoId = String(row.id);
    if (!user.repositories.includes(repoId)) return false;
    if (!user.context) return false;
    try { authorize(user.context, 'config.write', { project_id: repoId }); return true; } catch { return false; }
  });
  if (!authorized.length) return [];
  const ids = authorized.map(row => String(row.id)), accounts = new Map(authorized.map(row => [String(row.id), String(row.account_id)]));
  const [activity, candidates] = await Promise.all([projectActivity(sql, ids),
    candidateLists(store, ids.map(id => ({ repository_id: id, owner_id: ownerId })), id => accounts.get(id))]);
  return authorized.map(row => {
    const repoId = String(row.id);
    const scopeOwner = row.account_scope_owner_id ? String(row.account_scope_owner_id) : null;
    return {
      id: repoId,
      full_name: String(row.full_name),
      owner_id: String(row.owner_id),
      account_id: String(row.account_id),
      account_name: String(row.account_name || row.account_id),
      account_scope_owner_id: scopeOwner,
      enabled: Boolean(row.enabled),
      ...activityOf(activity, repoId),
      available_accounts: candidates.get(repoId) ?? [],
    };
  });
}

/** Platform-shared and same-organization exclusive accounts usable as migration targets within `ownerId`. */
export async function organizationMigrationTargets(store: Store, ownerId: string, projects: Json[], excludeAccountId?: string): Promise<Json[]> {
  const rows = await otherAccounts(store, sql => excludeAccountId
    ? sql`id <> ${excludeAccountId} AND (scope_owner_id IS NULL OR scope_owner_id = ${ownerId})`
    : sql`(scope_owner_id IS NULL OR scope_owner_id = ${ownerId})`, true);
  const [names, actors] = await Promise.all([ownerNames(store, rows.map(row => row.scope_owner_id)), accountActorSummaries(store, rows)]);
  return rows.map(other => {
    const id = String(other.id);
    const credentialsConfigured = accountHasCredentials(store, other);
    const actor = actors.get(id)!;
    const scopeOwner = other.scope_owner_id ? String(other.scope_owner_id) : null;
    let readyCount = 0;
    let movableCount = 0;
    for (const project of projects) {
      if (String(project.account_id) === id) continue;
      movableCount++;
      const candidates = (project.available_accounts as RepositoryAccountCandidate[]) || [];
      if (credentialsConfigured && candidates.some(c => c.account_id === id && c.ready)) readyCount++;
    }
    return {
      id,
      name: String(other.name),
      type: String(other.type),
      app_id: other.app_id ? String(other.app_id) : null,
      actor_login: actor.actor_login,
      app_slug: actor.app_slug,
      scope_owner_id: scopeOwner,
      scope_owner_login: scopeOwner === null ? null : names.get(scopeOwner)?.login ?? scopeOwner,
      credentials_configured: credentialsConfigured,
      ready_count: readyCount,
      movable_projects: movableCount,
      total_projects: projects.length,
    };
  }).sort((a, b) =>
    Number(b.ready_count) - Number(a.ready_count)
    || Number(b.credentials_configured) - Number(a.credentials_configured)
    || a.name.localeCompare(b.name),
  );
}

/**
 * Atomically migrates caller-managed projects within a trusted organization `ownerId` between platform-shared
 * accounts and `ownerId`'s own exclusive GitHub Apps. Enforces per-project `config.write` authorization and
 * strict `scope_owner_id` isolation; any validation failure rolls back the entire batch.
 */
export async function migrateOrganizationProjects(
  store: Store,
  user: Actor,
  ownerId: string,
  input: Json,
  runtime?: AccountSwitchRuntime,
  fixedSourceAccountId?: string,
): Promise<Json> {
  await requireTrustedOrgAppAccess(store, user, ownerId, { requireTrusted: true });
  fields(input, ['target_account_id', 'repository_ids']);
  const toId = text(input.target_account_id);
  if (fixedSourceAccountId && toId === fixedSourceAccountId) fail(400, 'same_target_account');

  let requestedIds: string[] | null = null;
  if (input.repository_ids !== undefined) {
    if (!Array.isArray(input.repository_ids) || !input.repository_ids.length || input.repository_ids.length > 1000) {
      return fail(400, 'invalid_repository_ids');
    }
    const rawIds: unknown[] = input.repository_ids;
    requestedIds = [...new Set(rawIds.map(item => text(item)))];
  } else if (!fixedSourceAccountId) {
    return fail(400, 'invalid_repository_ids');
  }

  const manageable = (repoId: string): boolean => {
    if (user.role === 'super_admin') return true;
    if (!user.repositories.includes(repoId) || !user.context) return false;
    try { authorize(user.context, 'config.write', { project_id: repoId }); return true; } catch { return false; }
  };
  let migratedIds: string[] = [];
  await moveProjects(store, user.id, requestedIds ? { ids: requestedIds } : { accountId: fixedSourceAccountId! }, toId, async (locked, targetAccount) => {
    if (!targetAccount) return fail(404, 'account_not_found');
    if (!accountMatchesOwner(targetAccount, ownerId)) {
      throw Object.assign(new HttpError(403, 'account_scope_mismatch'), {
        detail: '目标账号仅限其所属组织使用，不能接收其他组织的项目。',
      });
    }
    if (!accountHasCredentials(store, targetAccount)) conflict('github_credentials_missing', '目标账号未配置有效凭据。');

    let selected: RepositoryRecord[];
    if (requestedIds) {
      const byId = new Map(locked.map(repo => [repo.id, repo]));
      selected = [];
      for (const repoId of requestedIds) {
        const repo = byId.get(repoId);
        if (!repo) return fail(404, 'repository_not_found');
        if (repo.owner_id !== ownerId) fail(403, 'repository_forbidden');
        repository(store, user, repoId);
        if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
        if (fixedSourceAccountId && repo.account_id !== fixedSourceAccountId) {
          conflict('repository_not_on_source_account', `项目 ${repo.full_name || repoId} 当前未绑定在来源账号下。`);
        }
        if (repo.account_id === toId) conflict('account_unchanged', `项目 ${repo.full_name || repoId} 当前已使用该目标账号。`);
        selected.push(repo);
      }
    } else {
      selected = locked.filter(repo => repo.owner_id === ownerId && manageable(repo.id));
    }

    if (!selected.length) conflict('account_has_no_projects', '没有可迁移的已登记项目。');
    for (const repo of selected) await validateRepoSwitchPreconditions(store, repo, targetAccount, runtime);
    migratedIds = selected.map(repo => repo.id);
    return selected;
  }, () => store.audit(user.id, 'organization.projects_migrated', `${ownerId} -> ${toId} (${migratedIds.length})`));
  const remaining = fixedSourceAccountId ? await projectCount(store, fixedSourceAccountId) : undefined;
  runtime?.onSwitched?.(migratedIds);
  return {
    migrated: true,
    owner_id: ownerId,
    ...(fixedSourceAccountId ? { from_account_id: fixedSourceAccountId } : {}),
    to_account_id: toId,
    migrated_count: migratedIds.length,
    repository_ids: migratedIds,
    ...(remaining !== undefined ? { source_remaining_projects: remaining } : {}),
  };
}

/**
 * Atomically migrates all or a specified subset of registered projects from `sourceAccountId` to `target_account_id`.
 * If any project fails readiness or concurrency validation, the entire batch rolls back with no partial mutation.
 */
export async function migrateAccountProjects(
  store: Store,
  user: Actor,
  sourceAccountId: string,
  input: Json,
  runtime?: AccountSwitchRuntime,
): Promise<Json> {
  superAdmin(user);
  fields(input, ['target_account_id', 'repository_ids']);
  const toId = text(input.target_account_id);
  if (toId === sourceAccountId) fail(400, 'same_target_account');

  let requestedIds: string[] | null = null;
  if (input.repository_ids !== undefined) {
    if (!Array.isArray(input.repository_ids) || !input.repository_ids.length || input.repository_ids.length > 1000) {
      return fail(400, 'invalid_repository_ids');
    }
    const rawIds: unknown[] = input.repository_ids;
    requestedIds = [...new Set(rawIds.map(item => text(item)))];
  }

  // An account with projects cannot be deleted, so a source found here stays while it still has any to move.
  if (!(await store.pg.sql`SELECT 1 FROM accounts WHERE id=${sourceAccountId}`).length) return fail(404, 'account_not_found');
  let migratedIds: string[] = [];
  await moveProjects(store, user.id, { accountId: sourceAccountId }, toId, async (sourceRepos, targetAccount) => {
    if (!targetAccount) return fail(404, 'account_not_found');
    if (!accountHasCredentials(store, targetAccount)) conflict('github_credentials_missing', '目标账号未配置有效凭据。');
    const byId = new Map(sourceRepos.map(row => [row.id, row]));
    let selected: RepositoryRecord[];
    if (requestedIds) {
      selected = [];
      for (const id of requestedIds) {
        const row = byId.get(id);
        if (!row) {
          if (!(await store.pg.sql`SELECT 1 FROM repositories WHERE id=${id}`).length) return fail(404, 'repository_not_found');
          conflict('repository_not_on_source_account', `项目 ${id} 当前未绑定在来源账号下。`);
        }
        selected.push(row);
      }
    } else {
      selected = sourceRepos;
    }

    if (!selected.length) conflict('account_has_no_projects', '来源账号下没有可迁移的已登记项目。');

    // Pre-validate every project in the batch before performing any mutation.
    for (const repo of selected) await validateRepoSwitchPreconditions(store, repo, targetAccount, runtime);
    migratedIds = selected.map(repo => repo.id);
    return selected;
  }, () => store.audit(user.id, 'account.projects_migrated', `${sourceAccountId} -> ${toId} (${migratedIds.length})`));
  const remaining = await projectCount(store, sourceAccountId);
  const result = {
    migrated: true,
    from_account_id: sourceAccountId,
    to_account_id: toId,
    migrated_count: migratedIds.length,
    repository_ids: migratedIds,
    source_remaining_projects: remaining,
  };
  runtime?.onSwitched?.(migratedIds);
  return result;
}

/** HTTP API handler for project account switching (project admin / super admin) and super-admin per-account batch migration. */
export async function accountSwitchApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
  runtime?: AccountSwitchRuntime,
): Promise<Json | undefined> {
  const repoSwitch = /^\/api\/repositories\/([^/]+)\/account$/.exec(url.pathname);
  if (repoSwitch) {
    if (method !== 'PATCH') return fail(405, 'method_not_allowed');
    fields(input, ['account_id']);
    return switchRepositoryAccount(store, user, repoSwitch[1]!, text(input.account_id), runtime);
  }
  const migrate = /^\/api\/accounts\/([^/]+)\/migrate-projects$/.exec(url.pathname);
  if (migrate) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    superAdmin(user);
    return migrateAccountProjects(store, user, migrate[1]!, input, runtime);
  }
  return undefined;
}
