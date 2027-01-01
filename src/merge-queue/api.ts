import { repository, type Actor } from '../app/auth.js';
import { fail, fields, type Json } from '../core/security.js';
import { Redactor } from '../agent/common.js';
import { GitHub, revokeInstallationToken } from '../github/client.js';
import { baseMergeQueueState } from '../github/merge-enqueue.js';
import {
  enqueuePlatformMergeQueue,
  resolveMergeRoute,
  verifyPullRequestNoWorkflowChanges,
} from '../github/merge-dispatch.js';
import { approvalGateMergeDecision } from '../approval/gate/enqueue.js';
import { githubMaintainer } from '../github/merge-policy.js';
import { resolvePersonalIdentityByPrincipal } from '../identity/personal-identity.js';
import { requireProjectConfigWrite } from '../projects/service.js';
import { covers, projectCeiling } from '../projects/ceiling.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { readAccount, readRepository } from '../tasks/repo/reads.js';
import type { Store, Row } from '../storage/database.js';
import {
  isMergeQueueMethod,
  isValidationMode,
  normalizeBaseBranch,
  normalizeRequiredCheckInput,
  type MergeQueueConfigRow,
  type MergeQueueMethod,
  type MergeQueueValidationMode,
  type RequiredCheckInput,
} from './types.js';
import {
  cancelNonMergingBranchEntries,
  listMergeQueueConfigs,
  listQueueEntries,
  listRecentCommitCheckCandidates,
  listRequiredChecks,
  pauseMergeQueue,
  readMergeQueueConfig,
  readQueueEntryById,
  removeActiveQueueEntry,
  reorderQueueEntry,
  resumeMergeQueue,
  saveRequiredChecks,
  upsertMergeQueueConfig,
  type ReorderDirection,
} from './storage.js';
import {
  allowedMergeMethods,
  readRepositoryMergeCapabilities,
  scanLaunchpadQueueWorkflows,
  validateMergeQueueEnablement,
} from './validation.js';
import { getPlatformMergeQueue } from './worker.js';

export interface MergeQueueApiOptions {
  githubUrl?: string;
}

async function withRepoGithub<T>(
  store: Store,
  repo: Row,
  githubUrl: string,
  permissions: Record<string, string>,
  fn: (github: GitHub) => Promise<T>,
): Promise<T> {
  const account = await readAccount(store, String(repo.account_id));
  const isApp = account?.type === 'github_app';
  const github = new GitHub(store, repo, new Redactor(), async () => {}, githubUrl);
  github.purpose = 'merge_queue_api';
  await github.connect(false, isApp ? permissions : undefined, undefined, false);
  try {
    return await fn(github);
  } finally {
    if (isApp && github.token) {
      await revokeInstallationToken(githubUrl, github.token).catch(() => false);
    }
  }
}

function defaultConfigView(repositoryId: string, baseBranch: string): MergeQueueConfigRow {
  return {
    repository_id: repositoryId,
    base_branch: baseBranch,
    enabled: false,
    validation_mode: 'temp_branch',
    merge_method: 'squash',
    timeout_minutes: 60,
    reverify_workflow: null,
    reverify_workflow_inputs: {},
    paused: false,
    paused_reason: null,
    paused_at: null,
    updated_by: null,
    created_at: '',
    updated_at: '',
  };
}

function parseWorkflowInputs(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(400, 'merge_queue_invalid_input', 'reverify_workflow_inputs');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 20) {
    return fail(400, 'merge_queue_invalid_input', 'reverify_workflow_inputs');
  }
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    const key = k.trim();
    if (!key || key.length > 80 || key.includes('\0') || typeof v !== 'string' || v.length > 200 || v.includes('\0')) {
      return fail(400, 'merge_queue_invalid_input', `reverify_workflow_inputs.${k}`);
    }
    out[key] = v;
  }
  return out;
}

function parseReverifyWorkflow(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') return fail(400, 'merge_queue_invalid_input', 'reverify_workflow');
  const trimmed = raw.trim().replace(/^\.github\/workflows\//, '');
  if (!trimmed) return null;
  if (trimmed.length > 200 || trimmed.includes('..') || trimmed.includes('\0') || /[\\?&#]/.test(trimmed)) {
    return fail(400, 'merge_queue_invalid_input', 'reverify_workflow');
  }
  return trimmed;
}

function parseRequiredChecks(raw: unknown): RequiredCheckInput[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 50) {
    return fail(400, 'merge_queue_invalid_input', 'required_checks');
  }
  const out: RequiredCheckInput[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const normalized = normalizeRequiredCheckInput(item);
    if (!normalized) return fail(400, 'merge_queue_invalid_input', 'required_checks');
    if (seen.has(normalized.check_key)) continue;
    seen.add(normalized.check_key);
    out.push(normalized);
  }
  return out;
}

async function buildMergeQueueOverview(
  store: Store,
  repositoryId: string,
  baseBranch: string,
  extra: Record<string, unknown> = {},
): Promise<Json> {
  const [configs, savedConfig, requiredChecks, candidates, entries] = await Promise.all([
    listMergeQueueConfigs(store, repositoryId),
    readMergeQueueConfig(store, repositoryId, baseBranch),
    listRequiredChecks(store, repositoryId, baseBranch),
    listRecentCommitCheckCandidates(store, repositoryId, 100),
    listQueueEntries(store, repositoryId, baseBranch, { recentLimit: 25 }),
  ]);
  return {
    repository_id: repositoryId,
    base_branch: baseBranch,
    configs,
    config: savedConfig ?? defaultConfigView(repositoryId, baseBranch),
    required_checks: requiredChecks,
    check_candidates: candidates,
    active_entries: entries.active,
    recent_entries: entries.recent,
    ...extra,
  };
}

/**
 * Control-plane REST API for LaunchPad's private-repository platform merge queue (#609):
 * - GET    /api/repositories/:id/merge-queue
 * - PUT    /api/repositories/:id/merge-queue/config
 * - POST   /api/repositories/:id/merge-queue/pause
 * - POST   /api/repositories/:id/merge-queue/resume
 * - POST   /api/repositories/:id/merge-queue/entries
 * - POST   /api/repositories/:id/merge-queue/entries/:entryId/reorder
 * - DELETE /api/repositories/:id/merge-queue/entries/:entryId
 */
export async function mergeQueueApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
  options: MergeQueueApiOptions = {},
): Promise<Json | undefined> {
  const match = /^\/api\/repositories\/([^/]+)\/merge-queue(\/(?:config|pause|resume|entries(?:\/[^/]+(?:\/reorder)?)?))?$/.exec(url.pathname);
  if (!match) return undefined;
  const repoId = match[1]!;
  const tail = match[2] || '';
  repository(store, user, repoId);
  const githubUrl = options.githubUrl || 'https://api.github.com';
  const actorId = user.context?.principal_id ?? user.id;

  const repoRow = await readRepository(store, repoId);
  if (!repoRow) return fail(404, 'repository_not_found');
  const policy = await readPolicy(store, repoId);
  const defaultBase = normalizeBaseBranch(policy?.base_branch) || 'main';

  if (!tail && method === 'GET') {
    const queryBranch = url.searchParams.get('base_branch');
    const baseBranch = queryBranch ? normalizeBaseBranch(queryBranch) : defaultBase;
    if (!baseBranch) return fail(400, 'merge_queue_invalid_input', 'base_branch');

    let probe: Json | undefined;
    if (url.searchParams.get('probe') === '1') {
      try {
        probe = await withRepoGithub(store, repoRow, githubUrl, { contents: 'read', metadata: 'read' }, async github => {
          const caps = await readRepositoryMergeCapabilities(github);
          const nativeQueue = await baseMergeQueueState(github, baseBranch);
          let explicitWorkflows: string[] = [];
          let unrestrictedPushWorkflows: string[] = [];
          try {
            const wfScan = await scanLaunchpadQueueWorkflows(github, baseBranch);
            explicitWorkflows = wfScan.explicitWorkflows;
            unrestrictedPushWorkflows = wfScan.unrestrictedPushWorkflows;
          } catch {
            // Best-effort workflow scan during probe; enablement still enforces strict scan.
          }
          return {
            ok: true,
            default_branch: caps.default_branch,
            allow_merge_commit: caps.allow_merge_commit,
            allow_squash_merge: caps.allow_squash_merge,
            allow_rebase_merge: caps.allow_rebase_merge,
            allowed_methods: allowedMergeMethods(caps),
            native_queue_state: nativeQueue.state,
            native_queue_evidence: nativeQueue.evidence,
            explicit_queue_workflows: explicitWorkflows,
            unrestricted_push_workflows: unrestrictedPushWorkflows,
          };
        });
      } catch (error) {
        probe = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    return buildMergeQueueOverview(store, repoId, baseBranch, probe ? { probe } : {});
  }

  if (tail === '/config' && method === 'PUT') {
    requireProjectConfigWrite(user, repoId);
    fields(input, [
      'base_branch',
      'enabled',
      'validation_mode',
      'merge_method',
      'timeout_minutes',
      'reverify_workflow',
      'reverify_workflow_inputs',
      'required_checks',
    ]);
    const baseBranch = normalizeBaseBranch(input.base_branch ?? defaultBase);
    if (!baseBranch) return fail(400, 'merge_queue_invalid_input', 'base_branch');
    if (typeof input.enabled !== 'boolean') return fail(400, 'merge_queue_invalid_input', 'enabled');
    const validationMode: MergeQueueValidationMode = input.validation_mode === undefined
      ? 'temp_branch'
      : isValidationMode(input.validation_mode)
        ? input.validation_mode
        : fail(400, 'merge_queue_invalid_input', 'validation_mode');
    const mergeMethod: MergeQueueMethod = input.merge_method === undefined
      ? 'squash'
      : isMergeQueueMethod(input.merge_method)
        ? input.merge_method
        : fail(400, 'merge_queue_invalid_input', 'merge_method');
    const timeoutMinutes = input.timeout_minutes === undefined ? 60 : Number(input.timeout_minutes);
    if (!Number.isSafeInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 480) {
      return fail(400, 'merge_queue_invalid_input', 'timeout_minutes');
    }
    const reverifyWorkflow = parseReverifyWorkflow(input.reverify_workflow);
    const reverifyWorkflowInputs = parseWorkflowInputs(input.reverify_workflow_inputs);
    const existingChecks = await listRequiredChecks(store, repoId, baseBranch);
    const parsedManualChecks = input.required_checks !== undefined
      ? parseRequiredChecks(input.required_checks).map(item => ({ ...item, source: 'manual' as const }))
      : null;
    const effectiveRequiredChecks = parsedManualChecks !== null
      ? (() => {
          const synced = existingChecks.filter(c => c.source !== 'manual');
          const seen = new Set(synced.map(c => c.check_key));
          return [
            ...synced.map(c => ({ check_key: c.check_key, display_name: c.display_name || c.check_key })),
            ...parsedManualChecks
              .filter(c => !seen.has(c.check_key))
              .map(c => ({ check_key: c.check_key, display_name: c.display_name || c.check_key })),
          ];
        })()
      : existingChecks.map(c => ({ check_key: c.check_key, display_name: c.display_name || c.check_key }));

    let validationMeta: Json | null = null;
    if (input.enabled) {
      const check = await withRepoGithub(store, repoRow, githubUrl, { contents: 'read', metadata: 'read' }, github =>
        validateMergeQueueEnablement(github, {
          baseBranch,
          validationMode,
          mergeMethod,
          requiredChecks: effectiveRequiredChecks,
          reverifyWorkflow,
        }),
      );
      if (!check.ok) {
        return fail(422, check.code, check.detail, check.allowed_methods ? { allowed_methods: check.allowed_methods } : undefined);
      }
      validationMeta = {
        matching_workflows: check.matchingWorkflows,
        explicit_queue_workflows: check.explicitWorkflows,
        unrestricted_push_workflows: check.unrestrictedPushWorkflows,
        allowed_methods: allowedMergeMethods(check.capabilities),
      };
    }

    await store.pg.transaction(async sql => {
      await upsertMergeQueueConfig(store, {
        repositoryId: repoId,
        baseBranch,
        enabled: input.enabled as boolean,
        validationMode,
        mergeMethod,
        timeoutMinutes,
        reverifyWorkflow,
        reverifyWorkflowInputs,
        updatedBy: actorId,
      }, sql);
      if (parsedManualChecks !== null) {
        await saveRequiredChecks(store, repoId, baseBranch, parsedManualChecks, actorId, sql);
      }
    });

    store.audit(user.id, 'repository.merge_queue.updated', `${repoId}:${baseBranch}:enabled=${input.enabled}:mode=${validationMode}`, repoId);
    const mqSvc = getPlatformMergeQueue(store);
    if (input.enabled) {
      mqSvc?.wake(repoId, baseBranch);
    } else {
      // Disabling stops non-merging active entries cleanly and cleans up their temporary branches.
      const cancelled = await cancelNonMergingBranchEntries(
        store,
        repoId,
        baseBranch,
        'queue_disabled',
        `目标分支 ${baseBranch} 的平台合并队列已停用，已移出队列并清理临时分支。`,
      );
      for (const entry of cancelled) {
        await store.pg.sql`
          UPDATE task_merge_requests
          SET state = 'cancelled', error = NULL, updated_at = now()
          WHERE task_id IN (SELECT id FROM tasks WHERE repository_id = ${repoId})
            AND expected_sha = ${entry.locked_head_sha}
            AND state IN ('waiting', 'queued')
        `.catch(() => {});
        if (entry.temp_branch) {
          if (mqSvc) {
            await mqSvc.cleanupTempBranchSafe(repoId, entry.temp_branch);
          } else {
            const encoded = entry.temp_branch.split('/').map(encodeURIComponent).join('/');
            await withRepoGithub(store, repoRow, githubUrl, { contents: 'write', metadata: 'read' }, gh =>
              gh.request('DELETE', gh.path(`/git/refs/heads/${encoded}`), undefined, true),
            ).catch(() => {});
          }
        }
      }
    }
    return buildMergeQueueOverview(store, repoId, baseBranch, validationMeta ? { validation: validationMeta } : {});
  }

  if (tail === '/pause' && method === 'POST') {
    requireProjectConfigWrite(user, repoId);
    fields(input, ['base_branch', 'reason']);
    const baseBranch = normalizeBaseBranch(input.base_branch ?? defaultBase);
    if (!baseBranch) return fail(400, 'merge_queue_invalid_input', 'base_branch');
    const reason = typeof input.reason === 'string' && input.reason.trim()
      ? input.reason.trim().slice(0, 500)
      : '已由项目管理员手动暂停。';
    const paused = await pauseMergeQueue(store, repoId, baseBranch, reason, actorId);
    if (!paused) return fail(404, 'merge_queue_not_configured');
    store.audit(user.id, 'repository.merge_queue.paused', `${repoId}:${baseBranch}`, repoId);
    return buildMergeQueueOverview(store, repoId, baseBranch);
  }

  if (tail === '/resume' && method === 'POST') {
    requireProjectConfigWrite(user, repoId);
    fields(input, ['base_branch']);
    const baseBranch = normalizeBaseBranch(input.base_branch ?? defaultBase);
    if (!baseBranch) return fail(400, 'merge_queue_invalid_input', 'base_branch');
    const resumed = await resumeMergeQueue(store, repoId, baseBranch, actorId);
    if (!resumed) return fail(404, 'merge_queue_not_configured');
    store.audit(user.id, 'repository.merge_queue.resumed', `${repoId}:${baseBranch}`, repoId);
    getPlatformMergeQueue(store)?.wake(repoId, baseBranch);
    return buildMergeQueueOverview(store, repoId, baseBranch);
  }

  if (tail === '/entries' && method === 'POST') {
    requireProjectConfigWrite(user, repoId);
    fields(input, ['pr_number', 'expected_head_sha']);
    const prNumber = Number(input.pr_number);
    if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
      return fail(400, 'merge_queue_invalid_input', 'pr_number');
    }
    if (!policy?.enabled || !covers(projectCeiling(store, repoId, policy), 'merge')) {
      return fail(
        409,
        'capability_ceiling_insufficient',
        '当前项目权限上限低于「可合并」（或项目未启用），请先在「能力与交付权限」将权限上限调整为「可合并」后再入队。',
      );
    }
    const expectedHead = typeof input.expected_head_sha === 'string' && input.expected_head_sha.trim()
      ? input.expected_head_sha.trim().toLowerCase()
      : null;
    if (expectedHead && !/^[a-f0-9]{40}$/.test(expectedHead)) {
      return fail(400, 'merge_queue_invalid_input', 'expected_head_sha');
    }

    return withRepoGithub(store, repoRow, githubUrl, { pull_requests: 'read', contents: 'read', metadata: 'read' }, async github => {
      const pr = await github.request('GET', github.path(`/pulls/${prNumber}`), undefined, true);
      if (!pr) return fail(404, 'pull_request_not_found');
      const headSha = String(pr.head?.sha || '').toLowerCase();
      if (!/^[a-f0-9]{40}$/.test(headSha)) return fail(409, 'pull_request_head_missing');
      if (expectedHead && headSha !== expectedHead) {
        return fail(409, 'head_sha_mismatch', `PR #${prNumber} 最新提交为 ${headSha.slice(0, 12)}，与预期 ${expectedHead.slice(0, 12)} 不一致。`);
      }

      const wfCheck = await verifyPullRequestNoWorkflowChanges(github, prNumber);
      if (!wfCheck.ok) return fail(409, wfCheck.code, wfCheck.detail);

      const baseBranch = String(pr.base?.ref || defaultBase);
      const routeResult = await resolveMergeRoute(store, github, repoId, baseBranch);
      if (!routeResult.ok) return fail(409, 'merge_queue_unknown', routeResult.detail);
      if (routeResult.route === 'github_native_queue') {
        return fail(409, 'native_merge_queue_enabled', `目标分支 ${baseBranch} 已启用 GitHub 原生合并队列，请走原生合并队列。`);
      }
      if (routeResult.route !== 'platform_queue') {
        return fail(409, 'merge_queue_disabled', `目标分支 ${baseBranch} 尚未开启 LaunchPad 平台合并队列。`);
      }

      const gate = await approvalGateMergeDecision({
        store,
        repositoryId: repoId,
        prNumber,
        headSha,
        initiator: 'console',
        via: 'enqueue',
      });
      if (!gate.allowed) {
        return fail(409, 'approval_gate_blocked', gate.detail, { reason: gate.reason, ...(gate.detail_code ? { detail: gate.detail_code } : {}) });
      }

      // Fork PR explicit maintainer override requires verified GitHub repository write/maintain/admin authority,
      // never console config.write alone.
      const ghIdent = resolvePersonalIdentityByPrincipal(store, actorId)?.github;
      const isGhMaintainer = Boolean(
        ghIdent && ghIdent.status === 'active' && await githubMaintainer(store, repoId, ghIdent.github_user_id),
      );
      const enqueued = await enqueuePlatformMergeQueue({
        store,
        reader: github,
        repositoryId: repoId,
        pr,
        headSha,
        baseBranch,
        enqueuedBy: `user:${actorId}`,
        enqueuedSource: 'api',
        explicitMaintainerApprover: isGhMaintainer ? `explicit:console:${ghIdent!.github_user_id}:${ghIdent!.login}` : null,
      });
      if (!enqueued.ok) return fail(409, enqueued.code, enqueued.detail);
      return {
        enqueued: true,
        already_queued: enqueued.alreadyQueued,
        position: enqueued.queueRank,
        entry: enqueued.entry,
      };
    });
  }

  const reorderMatch = /^\/entries\/([^/]+)\/reorder$/.exec(tail);
  if (reorderMatch && method === 'POST') {
    requireProjectConfigWrite(user, repoId);
    fields(input, ['direction']);
    const dir = String(input.direction ?? '').trim();
    if (dir !== 'up' && dir !== 'down' && dir !== 'top') {
      return fail(400, 'merge_queue_invalid_input', 'direction');
    }
    const entryId = decodeURIComponent(reorderMatch[1]!);
    const res = await reorderQueueEntry(store, repoId, entryId, dir as ReorderDirection);
    if (!res.ok) {
      if (res.code === 'merge_queue_entry_not_found') return fail(404, res.code);
      return fail(409, res.code, '进行中或已结束的条目不可调整排队顺序，仅支持调整等待中（queued）的 PR。');
    }
    store.audit(user.id, 'repository.merge_queue.reordered', `${repoId}:${res.baseBranch}:${entryId}:${dir}->#${res.newRank}`, repoId);
    return buildMergeQueueOverview(store, repoId, res.baseBranch, { moved: res.moved, new_rank: res.newRank });
  }

  const deleteMatch = /^\/entries\/([^/]+)$/.exec(tail);
  if (deleteMatch && method === 'DELETE') {
    requireProjectConfigWrite(user, repoId);
    const entryId = decodeURIComponent(deleteMatch[1]!);
    const existing = await readQueueEntryById(store, repoId, entryId);
    if (!existing) return fail(404, 'merge_queue_entry_not_found');
    if (existing.state === 'merging') {
      return fail(409, 'merge_queue_entry_merging', `PR #${existing.pr_number} 正在执行合入，暂不可取消或移出队列。`);
    }
    const svc = getPlatformMergeQueue(store);
    const removed = svc
      ? await svc.evictEntry(existing, 'cancelled_by_user', `已由管理员（${user.username || actorId}）从队列移出。`, 'cancelled')
      : await removeActiveQueueEntry(store, repoId, { entryId }, 'cancelled', 'cancelled_by_user', `已由管理员（${user.username || actorId}）从队列移出。`);
    if (!removed) return fail(409, 'merge_queue_entry_already_finished');
    return { removed: true, entry: removed };
  }

  return fail(405, 'method_not_allowed');
}
