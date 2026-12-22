import type { Store } from '../storage/database.js';
import type { Actor } from '../app/auth.js';
import { fail, fields, type Json } from '../core/security.js';
import {
  createPersonalSkill,
  deletePersonalSkill,
  getPersonalSkill,
  listPersonalSkills,
  listPersonalSkillVersions,
  updatePersonalSkill,
} from '../roles/skill-library.js';
import {
  listGitHubNativeRepoAccesses,
  resolvePersonalIdentityByPrincipal,
} from '../identity/personal-identity.js';
import {
  listPersonalGitHubPermissions,
  savePersonalGitHubPermissions,
} from './permissions.js';
import {
  enableLoginAppDelegation,
  getDelegationCoverageForRepositories,
  revokePersonalGitHubDelegation,
} from './auth.js';
import {
  createManualShadowTestRun,
  createPersonalDelegate,
  deletePersonalDelegate,
  getPersonalDelegate,
  listAvailableModelsForPersonalDelegate,
  listPersonalDelegateRuns,
  listPersonalDelegates,
  previewPersonalDelegateFilterScript,
  updatePersonalDelegate,
} from './service.js';

function principalIdOf(actor: Actor): string {
  const pid = actor.context?.principal_id || actor.id;
  if (!pid) fail(401, 'authentication_required');
  return String(pid);
}

/**
 * Handles owner-only `/api/me/*` routes:
 * - Personal Skill Library (`/api/me/skills*`): strictly isolated to `actor.principal_id`.
 * - Personal Identity (`/api/me/identity`): unified GitHub + Feishu + verbatim GitHub native repository roles.
 * - Working-App Personal GitHub Delegations (`/api/me/github-delegations*`).
 * - Channel-agnostic Source Personal Permission Table (`/api/me/github-permissions`).
 */
export async function personalMeApi(
  store: Store,
  actor: Actor,
  method: string,
  url: URL,
  input: Json,
  options: { consoleOrigin?: string; onPersonalDelegateRunQueued?: () => void } = {},
): Promise<{ status: number; body: Json } | null> {
  const path = url.pathname;
  if (!path.startsWith('/api/me/')) return null;
  const principalId = principalIdOf(actor);

  // --- Personal Identity & Native GitHub Roles ---
  if (path === '/api/me/identity' && method === 'GET') {
    const profile = resolvePersonalIdentityByPrincipal(store, principalId);
    const repositories = profile?.github
      ? await listGitHubNativeRepoAccesses(store, profile.github.github_user_id)
      : [];
    return {
      status: 200,
      body: {
        identity: profile,
        repositories,
      } as unknown as Json,
    };
  }

  // --- Personal Skill Library (`scope_kind = 'personal'`) ---
  if (path === '/api/me/skills') {
    if (method === 'GET') {
      const query = url.searchParams.get('q') ?? undefined;
      const offset = url.searchParams.get('offset') ? Number(url.searchParams.get('offset')) : undefined;
      const limit = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined;
      const listed = await listPersonalSkills(store, principalId, { query, offset, limit });
      return { status: 200, body: listed as unknown as Json };
    }
    if (method === 'POST') {
      fields(input, ['slug', 'files']);
      const created = await createPersonalSkill(store, principalId, { slug: input.slug, files: input.files }, principalId);
      return { status: 201, body: created as unknown as Json };
    }
    return fail(405, 'method_not_allowed');
  }

  const skillVersionsMatch = /^\/api\/me\/skills\/([^/]+)\/versions$/.exec(path);
  if (skillVersionsMatch) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    const slug = decodeURIComponent(skillVersionsMatch[1]!);
    const offset = url.searchParams.get('offset') ? Number(url.searchParams.get('offset')) : undefined;
    const limit = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined;
    const listed = await listPersonalSkillVersions(store, principalId, slug, { offset, limit });
    return { status: 200, body: listed as unknown as Json };
  }

  const skillOneMatch = /^\/api\/me\/skills\/([^/]+)$/.exec(path);
  if (skillOneMatch) {
    const slug = decodeURIComponent(skillOneMatch[1]!);
    if (method === 'GET') {
      const version = url.searchParams.get('version') ? Number(url.searchParams.get('version')) : undefined;
      const includeContent = url.searchParams.get('include_content') !== 'false';
      const detail = await getPersonalSkill(store, principalId, slug, { version, include_content: includeContent });
      return { status: 200, body: detail as unknown as Json };
    }
    if (method === 'PUT') {
      fields(input, ['expected_version', 'files']);
      const updated = await updatePersonalSkill(store, principalId, slug, {
        expected_version: input.expected_version,
        files: input.files,
      }, principalId);
      return { status: 200, body: updated as unknown as Json };
    }
    if (method === 'DELETE') {
      const expectedVersion = url.searchParams.get('expected_version') !== null
        ? Number(url.searchParams.get('expected_version'))
        : input.expected_version;
      const deleted = await deletePersonalSkill(store, principalId, slug, expectedVersion, principalId);
      return { status: 200, body: deleted as unknown as Json };
    }
    return fail(405, 'method_not_allowed');
  }

  // --- Working-App Personal GitHub Delegations ---
  if (path === '/api/me/github-delegations' && method === 'GET') {
    const returnTo = url.searchParams.get('return_to') ?? undefined;
    const coverage = await getDelegationCoverageForRepositories(store, principalId, {
      consoleOrigin: options.consoleOrigin,
      returnTo,
    });
    return { status: 200, body: coverage as unknown as Json };
  }

  if (path === '/api/me/github-delegations/coverage' && method === 'GET') {
    const rawIds = url.searchParams.get('repository_ids') ?? '';
    const repositoryIds = rawIds.split(',').map(s => s.trim()).filter(Boolean);
    const returnTo = url.searchParams.get('return_to') ?? undefined;
    const coverage = await getDelegationCoverageForRepositories(store, principalId, {
      repositoryIds,
      consoleOrigin: options.consoleOrigin,
      returnTo,
    });
    return { status: 200, body: coverage as unknown as Json };
  }

  if (path === '/api/me/github-delegations/enable-login-app' && method === 'POST') {
    fields(input, ['account_id']);
    const accountId = input.account_id === undefined || input.account_id === null ? null : String(input.account_id).trim();
    const delegation = await enableLoginAppDelegation(store, principalId, accountId);
    return { status: 201, body: { delegation } as unknown as Json };
  }

  const delegationOneMatch = /^\/api\/me\/github-delegations\/([^/]+)$/.exec(path);
  if (delegationOneMatch && method === 'DELETE') {
    const delegationId = decodeURIComponent(delegationOneMatch[1]!);
    const revoked = await revokePersonalGitHubDelegation(store, principalId, delegationId);
    return { status: 200, body: revoked as unknown as Json };
  }

  // --- Channel-Agnostic Source Personal Permission Table ---
  if (path === '/api/me/github-permissions') {
    if (method === 'GET') {
      const accountId = url.searchParams.get('account_id') ?? undefined;
      const repoParam = url.searchParams.get('repository_id');
      const repositoryId = repoParam === null ? undefined : repoParam === '' ? null : repoParam;
      const permissions = await listPersonalGitHubPermissions(store, principalId, { accountId, repositoryId });
      return { status: 200, body: { permissions } as unknown as Json };
    }
    if (method === 'PUT') {
      // Each entry sets an explicit mode, or `grant_mode: "inherit"` on a repository override to delete it.
      fields(input, ['permissions']);
      const saved = await savePersonalGitHubPermissions(store, principalId, input.permissions, principalId);
      return { status: 200, body: saved as unknown as Json };
    }
    return fail(405, 'method_not_allowed');
  }

  // --- Available Models for Personal Delegates (Sanitized, No Secrets) ---
  if (path === '/api/me/models' && method === 'GET') {
    const rawIds = url.searchParams.get('repository_ids') ?? '';
    const repositoryIds = rawIds.split(',').map(s => s.trim()).filter(Boolean);
    const models = await listAvailableModelsForPersonalDelegate(store, principalId, repositoryIds);
    return { status: 200, body: { models } as unknown as Json };
  }

  // --- Personal Delegates CRUD & Shadow Test Runs ---
  if (path === '/api/me/delegates') {
    if (method === 'GET') {
      const delegates = await listPersonalDelegates(store, principalId);
      return { status: 200, body: { delegates } as unknown as Json };
    }
    if (method === 'POST') {
      fields(input, [
        'name',
        'enabled',
        'mode',
        'repository_ids',
        'skill_ids',
        'instruction',
        'model_override',
        'trigger_events',
        'trigger_conditions',
        'filter_script',
        'max_script_error_escalations_per_day',
        'allowed_actions',
        'human_only_paths',
        'max_changed_lines',
        'allow_comment_rebuttal_override',
        'notify_mode',
        'max_runs_per_day',
      ]);
      const delegate = await createPersonalDelegate(store, principalId, input);
      return { status: 201, body: { delegate } as unknown as Json };
    }
    return fail(405, 'method_not_allowed');
  }

  if (path === '/api/me/delegates/preview-script') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    fields(input, ['repository_ids', 'trigger_events', 'filter_script', 'window_days', 'limit']);
    const preview = await previewPersonalDelegateFilterScript(store, principalId, input);
    return { status: 200, body: preview as unknown as Json };
  }

  const delegateRunsMatch = /^\/api\/me\/delegates\/([^/]+)\/runs$/.exec(path);
  if (delegateRunsMatch) {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    const delegateId = decodeURIComponent(delegateRunsMatch[1]!);
    const limit = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined;
    const offset = url.searchParams.get('offset') ? Number(url.searchParams.get('offset')) : undefined;
    const state = url.searchParams.get('state') ?? undefined;
    const listed = await listPersonalDelegateRuns(store, principalId, delegateId, { limit, offset, state });
    return { status: 200, body: listed as unknown as Json };
  }

  const delegateTestRunMatch = /^\/api\/me\/delegates\/([^/]+)\/test-run$/.exec(path);
  if (delegateTestRunMatch) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    const delegateId = decodeURIComponent(delegateTestRunMatch[1]!);
    fields(input, ['repository_id', 'pr_number', 'head_sha']);
    const run = await createManualShadowTestRun(store, principalId, delegateId, {
      repository_id: String(input.repository_id ?? ''),
      pr_number: Number(input.pr_number),
      ...(input.head_sha ? { head_sha: String(input.head_sha) } : {}),
    });
    options.onPersonalDelegateRunQueued?.();
    return { status: 201, body: { run } as unknown as Json };
  }

  const delegateOneMatch = /^\/api\/me\/delegates\/([^/]+)$/.exec(path);
  if (delegateOneMatch) {
    const delegateId = decodeURIComponent(delegateOneMatch[1]!);
    if (method === 'GET') {
      const delegate = await getPersonalDelegate(store, principalId, delegateId);
      return { status: 200, body: { delegate } as unknown as Json };
    }
    if (method === 'PATCH') {
      fields(input, [
        'expected_revision',
        'name',
        'enabled',
        'mode',
        'repository_ids',
        'skill_ids',
        'instruction',
        'model_override',
        'trigger_events',
        'trigger_conditions',
        'filter_script',
        'max_script_error_escalations_per_day',
        'allowed_actions',
        'human_only_paths',
        'max_changed_lines',
        'allow_comment_rebuttal_override',
        'notify_mode',
        'max_runs_per_day',
      ]);
      const delegate = await updatePersonalDelegate(store, principalId, delegateId, input);
      return { status: 200, body: { delegate } as unknown as Json };
    }
    if (method === 'DELETE') {
      const deleted = await deletePersonalDelegate(store, principalId, delegateId);
      return { status: 200, body: deleted as unknown as Json };
    }
    return fail(405, 'method_not_allowed');
  }

  return null;
}
