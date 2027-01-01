import { repository, type Actor } from '../app/auth.js';
import { fail, fields, type Json } from '../core/security.js';
import { authorize } from '../identity/authorization.js';
import { resolvePersonalIdentityByPrincipal } from '../identity/personal-identity.js';
import { requireProjectConfigWrite } from '../projects/service.js';
import type { Row, Store } from '../storage/database.js';
import {
  STEWARD_CAPABILITIES,
  STEWARD_UNAUTHORIZED,
  type StewardCapability,
  listStewardAuthorizations,
  resumeStewardPullRequest,
  revokeStewardAuthorization,
  saveStewardAuthorization,
} from './authorizations.js';
import { readStewardBudgets, STEWARD_BREAKER_PAUSED_BY } from './limits.js';

const COLLECTION = '/api/me/steward-authorizations';
const MEMBER = /^\/api\/me\/steward-authorizations\/([^/]+)$/;
const PROJECT = /^\/api\/repositories\/([1-9]\d{0,19})\/steward$/;
const PROJECT_PULL_REQUEST = /^\/api\/repositories\/([1-9]\d{0,19})\/steward\/pull-requests\/([1-9]\d{0,9})$/;
const PROJECT_RESUME = /^\/api\/repositories\/([1-9]\d{0,19})\/steward\/pull-requests\/([1-9]\d{0,9})\/resume$/;
/** How many ledger rows a panel lists. */
const RECENT_ACTIONS = 20;

/**
 * A person's own consent to the steward, on `/api/me/steward-authorizations`:
 * - `GET` lists the consents of the signed-in person.
 * - `POST { repository_id, capabilities }` consents to exactly those capabilities on that repository. The capabilities
 *   it does not name are withdrawn there.
 * - `DELETE /{repository_id}` withdraws every consent on that repository. It takes effect before the steward's next write.
 *
 * A consent belongs to the person's GitHub identity, because that is what the author of a pull request is known by. Only
 * an active GitHub identity can give a consent. A consent already given stays in force while the identity is bound, so
 * the person can still see it and withdraw it while the identity is `pending_verification`; unbinding the identity ends
 * the consent with it (`revokeIdentityRows`). A consent lets a person do nothing in a repository: it only lets the steward
 * help with the person's own pull requests, and only where the project switched it on.
 */
export async function stewardAuthorizationApi(
  store: Store,
  actor: Actor,
  method: string,
  url: URL,
  input: Json,
): Promise<{ status: number; body: Json } | null> {
  const path = url.pathname;
  if (path !== COLLECTION && !MEMBER.test(path)) return null;
  const principalId = actor.context?.principal_id || actor.id;
  const github = resolvePersonalIdentityByPrincipal(store, principalId)?.github;
  // A consent is in force as long as its identity is bound, so it must stay visible and withdrawable while the identity
  // is `pending_verification`. Only giving a consent takes an identity that is `active`.
  const boundGithubUserId = github && (github.status === 'active' || github.status === 'pending_verification') ? github.github_user_id : null;

  if (path === COLLECTION && method === 'GET') {
    const authorizations = boundGithubUserId ? await listStewardAuthorizations(store.pg.sql, boundGithubUserId) : [];
    return { status: 200, body: { authorizations } };
  }

  if (path === COLLECTION && method === 'POST') {
    fields(input, ['repository_id', 'capabilities']);
    if (github?.status !== 'active') return fail(409, 'github_identity_required');
    const githubUserId = github.github_user_id;
    const repositoryId = typeof input.repository_id === 'string' ? input.repository_id.trim() : '';
    if (!repositoryId) return fail(400, 'invalid_repository_id');
    const capabilities = input.capabilities;
    if (!Array.isArray(capabilities) || !capabilities.length
      || capabilities.some(capability => !STEWARD_CAPABILITIES.includes(capability as StewardCapability))) return fail(400, 'invalid_capabilities');
    const [repository] = await store.pg.sql`SELECT id FROM repositories WHERE id = ${repositoryId}`;
    if (!repository) return fail(404, 'repository_not_found');
    const authorization = await saveStewardAuthorization(store.pg.sql, {
      github_user_id: githubUserId, repository_id: repositoryId, capabilities: capabilities as StewardCapability[], updated_by: principalId,
    });
    store.audit(principalId, 'steward_authorization.save', repositoryId, repositoryId);
    return { status: 200, body: { authorization } };
  }

  const member = MEMBER.exec(path);
  if (member && method === 'DELETE') {
    // A repository id that is not a valid path segment is a bad request, like on the other routes, and never reaches the database.
    let repositoryId: string;
    try { repositoryId = decodeURIComponent(member[1]!); } catch { return fail(400, 'invalid_repository_id'); }
    if (repositoryId.includes('\0')) return fail(400, 'invalid_repository_id');
    const revoked = boundGithubUserId ? await revokeStewardAuthorization(store.pg.sql, boundGithubUserId, repositoryId) : false;
    if (revoked) store.audit(principalId, 'steward_authorization.revoke', repositoryId, repositoryId);
    return { status: 200, body: { repository_id: repositoryId, revoked } };
  }

  return fail(405, 'method_not_allowed');
}

/** Whether the actor configures the project (`config.write`); a platform administrator configures every project. */
function configuresProject(actor: Actor, projectId: string): boolean {
  if (actor.role === 'super_admin') return true;
  if (!actor.context) return false;
  try { authorize(actor.context, 'config.write', { project_id: projectId }); return true; } catch { return false; }
}

/** The GitHub identity a consent, a pause or a resume is read by: the numeric id of the signed-in person's bound identity. */
function boundGithubUserId(store: Store, actor: Actor): string | null {
  const principalId = actor.context?.principal_id || actor.id;
  const github = resolvePersonalIdentityByPrincipal(store, principalId)?.github;
  return github && (github.status === 'active' || github.status === 'pending_verification') ? github.github_user_id : null;
}

/** How a pause reads on a panel: the steward's own limit, or a person. */
function pauseKind(pausedBy: string): 'failure_breaker' | 'manual' {
  return pausedBy === STEWARD_BREAKER_PAUSED_BY ? 'failure_breaker' : 'manual';
}

function pauseView(row: Row): Json {
  const pausedBy = String(row.paused_by);
  return {
    ...(row.pr_number === undefined ? {} : { pr_number: Number(row.pr_number) }),
    paused_by: pausedBy, paused_at: row.paused_at, kind: pauseKind(pausedBy),
  } as Json;
}

/**
 * Who reads and resumes the steward's state of one pull request, in this order: a project administrator, then the author
 * of the pull request. The author is the person whose bound GitHub identity has the numeric id the ledger names as the
 * author of the pull request's actions (`steward_actions.github_user_id`). The decision reads who the author is and
 * nothing else, so it is the same whether the pull request is paused or not: a person who is refused learns nothing about
 * the pull request. A pull request the ledger has no row for has no author to match, so only administrators reach it.
 */
async function stewardPullRequestViewer(
  store: Store, actor: Actor, repositoryId: string, prNumber: number, githubUserId: string | null,
): Promise<void> {
  repository(store, actor, repositoryId);
  if (configuresProject(actor, repositoryId)) return;
  if (githubUserId) {
    const [row] = await store.pg.sql`SELECT 1 FROM steward_actions
      WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} AND github_user_id = ${githubUserId} LIMIT 1`;
    if (row) return;
  }
  return fail(403, 'steward_pull_request_forbidden');
}

/**
 * The steward's state of one pull request, or of a whole project, for the console panels of #47:
 * - `GET /api/repositories/:id/steward/pull-requests/:n` is the steward panel of one pull request: whether it is paused and
 *   by whom, its action budget, its recent actions and the reasons they were refused, and whether the reader may resume it.
 *   The author of the pull request and the project's administrators read it (see `stewardPullRequestViewer`). An author
 *   is told that the steward is not authorized, never which of the two gates is missing, as on the pull request, and is not
 *   shown the project's hour; administrators read both.
 * - `POST /api/repositories/:id/steward/pull-requests/:n/resume` ends a pause, whoever made it, through the one function
 *   that ends pauses. The body is empty. It answers `resumed: false` when the pull request is not paused, so a repeated
 *   request is harmless. The pause row itself keeps no record of who ended it; the resume is written to the audit log.
 * - `GET /api/repositories/:id/steward` is the project's steward section for its administrators: the switch, the pushes of
 *   the hour, the pull requests that are paused and the recent actions of the project.
 */
export async function stewardConsoleApi(
  store: Store,
  actor: Actor,
  method: string,
  url: URL,
  input: Json,
): Promise<Json | undefined> {
  const path = url.pathname;
  const pullRequest = PROJECT_PULL_REQUEST.exec(path);
  const resume = PROJECT_RESUME.exec(path);
  const project = PROJECT.exec(path);
  if (!pullRequest && !resume && !project) return undefined;

  if (project) {
    const repositoryId = project[1]!;
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    repository(store, actor, repositoryId);
    requireProjectConfigWrite(actor, repositoryId);
    const sql = store.pg.sql;
    const [policy, budgets, paused, actions] = await Promise.all([
      sql`SELECT steward_enabled FROM policies WHERE repository_id = ${repositoryId}`,
      // The budget reader takes a pull request; the hour is the repository's alone, so no pull request is named.
      readStewardBudgets(sql, { repository_id: repositoryId, pr_number: 0 }),
      sql`SELECT pr_number, paused_by, paused_at FROM steward_pr_pauses WHERE repository_id = ${repositoryId} ORDER BY paused_at DESC, pr_number DESC LIMIT 50`,
      sql`SELECT id, pr_number, kind, result, reason, write_kind, write_replayed, created_at FROM steward_actions
        WHERE repository_id = ${repositoryId} ORDER BY created_at DESC, id DESC LIMIT ${RECENT_ACTIONS}`,
    ]);
    return {
      repository_id: repositoryId,
      steward_enabled: Boolean(Number(policy[0]?.steward_enabled ?? 0)),
      budgets: { repository_pushes: budgets.repository_pushes },
      paused: paused.map(pauseView),
      actions,
    } as Json;
  }

  const match = pullRequest ?? resume!;
  const repositoryId = match[1]!, prNumber = Number(match[2]);
  if (pullRequest && method !== 'GET') return fail(405, 'method_not_allowed');
  if (resume && method !== 'POST') return fail(405, 'method_not_allowed');
  await stewardPullRequestViewer(store, actor, repositoryId, prNumber, boundGithubUserId(store, actor));

  if (resume) {
    fields(input, []);
    const resumed = await resumeStewardPullRequest(store.pg.sql, { repository_id: repositoryId, pr_number: prNumber });
    if (resumed) store.audit(actor.context?.principal_id || actor.id, 'steward_pause.resume', `${repositoryId}#${prNumber}`, repositoryId);
    return { repository_id: repositoryId, pr_number: prNumber, resumed };
  }

  const sql = store.pg.sql;
  const administrator = configuresProject(actor, repositoryId);
  const [pause, budgets, actions] = await Promise.all([
    sql`SELECT paused_by, paused_at FROM steward_pr_pauses WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber}`,
    readStewardBudgets(sql, { repository_id: repositoryId, pr_number: prNumber }),
    sql`SELECT id, pr_number, kind, result, reason, write_kind, write_replayed, created_at FROM steward_actions
      WHERE repository_id = ${repositoryId} AND pr_number = ${prNumber} ORDER BY created_at DESC, id DESC LIMIT ${RECENT_ACTIONS}`,
  ]);
  return {
    repository_id: repositoryId,
    pr_number: prNumber,
    pause: pause[0] ? pauseView(pause[0]) : null,
    can_resume: !!pause[0],
    budgets: {
      pull_request_actions: budgets.pull_request_actions,
      consecutive_failures: budgets.consecutive_failures,
      ...(administrator ? { repository_pushes: budgets.repository_pushes } : {}),
    },
    actions: actions.map(action => administrator ? action : {
      ...action, reason: action.reason === 'steward_disabled' || action.reason === 'no_authorization' ? STEWARD_UNAUTHORIZED : action.reason,
    }),
  } as Json;
}
