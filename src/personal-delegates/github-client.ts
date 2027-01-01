import type { Store } from '../storage/database.js';
import { fail, HttpError, type Json } from '../core/security.js';
import { HEX40 } from '../github/git-push.js';
import { userBucket } from '../github/rate-limits.js';
import { GithubGatewayNetworkError, storeGithubGateway } from '../github/gateway.js';
import { GithubPacerBlockedError, GithubPacerDeferredError } from '../github/pacer.js';
import { approvalGateMergeDecision } from '../approval/gate/enqueue.js';
import {
  enqueuePlatformMergeQueue,
  resolveMergeRoute,
  verifyPullRequestNoWorkflowChanges,
} from '../github/merge-dispatch.js';
import { githubMaintainer, principalMaintainer } from '../github/merge-policy.js';
import { upsertPrMergeQueueState } from '../merge-queue/storage.js';
import {
  evaluatePersonalGitHubPermission,
  type PersonalGitHubCapability,
  type PersonalTriggerMode,
} from './permissions.js';
import { resolvePersonalDelegationToken, type DelegationOAuthOptions } from './auth.js';

export type PersonalReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';

export interface PersonalReviewResult {
  id: number;
  state: string;
  html_url: string | null;
  commit_id: string;
  github_login: string;
}

export interface PersonalLabelsResult {
  labels: string[];
  github_login: string;
}

export interface PersonalMergeResult {
  merged: boolean;
  enqueued: boolean;
  sha: string | null;
  message: string;
  github_login: string;
}

const REVIEW_EVENT_TO_CAPABILITY: Record<PersonalReviewEvent, PersonalGitHubCapability> = {
  COMMENT: 'pr.review.comment',
  APPROVE: 'pr.review.approve',
  REQUEST_CHANGES: 'pr.review.request_changes',
};

/**
 * Hard-isolated control-plane client for personal GitHub writes using a user's working-App `ghu_` token.
 *
 * Security invariants:
 * - Exposes ZERO generic `request()` write method and NEVER shares `github_write` or project Bot tokens.
 * - Every write method first enforces the channel-agnostic source permission table (`personal_github_permissions`)
 *   against the caller's exact `triggerMode` (`interactive` vs `autonomous`).
 * - `mergePullRequest` is compile-time AND runtime restricted to `triggerMode: 'interactive'` (never autonomous),
 *   and is independent of project Bot `capability_ceiling` — GitHub enforces the user's native repo permissions & branch rules.
 * - Tokens live strictly inside control-plane memory and are never logged, serialized, or passed into containers.
 */
export class PersonalDelegateGitHubClient {
  constructor(
    private readonly store: Store,
    private readonly options: DelegationOAuthOptions = {},
  ) {}

  private async authorizeAndResolve(params: {
    principalId: string;
    repositoryId: string;
    capability: PersonalGitHubCapability;
    triggerMode: PersonalTriggerMode;
    labels?: readonly string[];
  }) {
    const resolved = await resolvePersonalDelegationToken(
      this.store,
      params.principalId,
      params.repositoryId,
      this.options,
    );
    const decision = await evaluatePersonalGitHubPermission(this.store, {
      principalId: params.principalId,
      accountId: resolved.account_id,
      repositoryId: params.repositoryId,
      capability: params.capability,
      triggerMode: params.triggerMode,
      labels: params.labels,
    });
    if (!decision.allowed) {
      fail(403, decision.reason || 'personal_capability_disabled', params.capability);
    }
    return resolved;
  }

  private async sendScopedRequest(
    token: string,
    githubUserId: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: Json,
    allow404 = false,
  ): Promise<{ status: number; data: Json | null }> {
    const apiUrl = this.options.apiUrl || 'https://api.github.com';
    try {
      const { response, rateLimited } = await storeGithubGateway(this.store).request({
        apiUrl,
        method,
        path,
        token,
        ...(body !== undefined ? { body } : {}),
        bucket: userBucket(`personal:${githubUserId}`),
        timeoutMs: 20_000,
        fetcher: this.options.fetcher,
      });
      if (rateLimited) fail(429, 'github_rate_limited');
      if (response.status === 404 && allow404) {
        await response.body?.cancel().catch(() => {});
        return { status: 404, data: null };
      }
      const raw = await response.text();
      let data: Json = {};
      if (raw) {
        try { data = JSON.parse(raw) as Json; } catch { data = { message: raw.slice(0, 300) }; }
      }
      if (!response.ok) {
        const msg = typeof data.message === 'string' ? data.message : `GitHub HTTP ${response.status}`;
        if (response.status === 401) fail(401, 'personal_delegation_reauth_required', msg);
        if (response.status === 403) fail(403, 'github_personal_permission_denied', msg);
        if (response.status === 409) fail(409, 'github_pull_request_conflict', msg);
        if (response.status === 422) fail(422, 'github_personal_write_rejected', msg);
        fail(502, 'github_personal_write_failed', msg);
      }
      return { status: response.status, data };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error instanceof GithubPacerBlockedError || error instanceof GithubPacerDeferredError) {
        return fail(429, 'github_rate_limited');
      }
      if (error instanceof GithubGatewayNetworkError) return fail(502, 'github_personal_write_failed');
      return fail(502, 'github_personal_write_failed');
    }
  }

  /** Lightweight read-only GitHub adapter backed by the user's scoped personal token for unified merge preflight. */
  private personalMergeReader(token: string, githubUserId: string, fullName: string) {
    const repoPrefix = `/repos/${fullName.split('/').map(encodeURIComponent).join('/')}`;
    const request = async (method: string, path: string, body?: unknown, allow404 = false): Promise<any> => {
      const m = method.toUpperCase() as 'GET' | 'POST' | 'PUT' | 'DELETE';
      const { data } = await this.sendScopedRequest(token, githubUserId, m, path, body as Json | undefined, allow404);
      return data;
    };
    const graphql = async (query: string, variables: Record<string, unknown> = {}): Promise<any> => {
      const { data } = await this.sendScopedRequest(token, githubUserId, 'POST', '/graphql', { query, variables });
      if (Array.isArray((data as any)?.errors) && (data as any).errors.length) {
        fail(422, 'github_graphql_failed', String((data as any).errors[0]?.message || 'GraphQL failed'));
      }
      return (data as any)?.data ?? null;
    };
    const pages = async (path: string, maxPages = 30): Promise<any[]> => {
      const out: any[] = [];
      for (let page = 1; page <= maxPages; page++) {
        const sep = path.includes('?') ? '&' : '?';
        const batch = await request('GET', `${path}${sep}per_page=100&page=${page}`);
        if (!Array.isArray(batch)) break;
        out.push(...batch);
        if (batch.length < 100) break;
      }
      return out;
    };
    return {
      fullName,
      path: (suffix = '') => repoPrefix + suffix,
      request,
      graphql,
      pages,
    };
  }

  /** Submits a Pull Request Review (`COMMENT` / `APPROVE` / `REQUEST_CHANGES`) pinned to `commitId`. */
  async submitPullRequestReview(params: {
    principalId: string;
    repositoryId: string;
    pullNumber: number;
    commitId: string;
    event: PersonalReviewEvent;
    body: string;
    triggerMode: PersonalTriggerMode;
  }): Promise<PersonalReviewResult> {
    if (!Number.isSafeInteger(params.pullNumber) || params.pullNumber < 1) fail(400, 'invalid_pull_number');
    const commitId = String(params.commitId || '').trim().toLowerCase();
    if (!HEX40.test(commitId)) fail(400, 'invalid_commit_sha');
    const capability = REVIEW_EVENT_TO_CAPABILITY[params.event];
    if (!capability) fail(400, 'invalid_review_event');
    const reviewBody = String(params.body || '').trim();
    if (params.event !== 'APPROVE' && !reviewBody) fail(400, 'review_body_required');

    const resolved = await this.authorizeAndResolve({
      principalId: params.principalId,
      repositoryId: params.repositoryId,
      capability,
      triggerMode: params.triggerMode,
    });

    const { data } = await this.sendScopedRequest(
      resolved.token,
      resolved.github_user_id,
      'POST',
      `/repos/${resolved.full_name}/pulls/${params.pullNumber}/reviews`,
      {
        commit_id: commitId,
        event: params.event,
        ...(reviewBody ? { body: reviewBody } : {}),
      },
    );
    const reviewData = (data ?? {}) as Json;

    this.store.audit(
      params.principalId,
      'personal_github.review_submitted',
      `${resolved.full_name}#${params.pullNumber}:${params.event}:${params.triggerMode}`,
      params.repositoryId,
    );
    return {
      id: Number(reviewData.id ?? 0),
      state: String(reviewData.state || params.event),
      html_url: typeof reviewData.html_url === 'string' ? reviewData.html_url : null,
      commit_id: commitId,
      github_login: resolved.github_login,
    };
  }

  /** Adds user-configured custom labels to a Pull Request (subject to `pr.label.write` and optional `label_allowlist`). */
  async addPullRequestLabels(params: {
    principalId: string;
    repositoryId: string;
    pullNumber: number;
    labels: readonly string[];
    triggerMode: PersonalTriggerMode;
  }): Promise<PersonalLabelsResult> {
    if (!Number.isSafeInteger(params.pullNumber) || params.pullNumber < 1) fail(400, 'invalid_pull_number');
    const labels = [...new Set(params.labels.map(l => String(l || '').trim()).filter(Boolean))];
    if (!labels.length) fail(400, 'labels_required');

    const resolved = await this.authorizeAndResolve({
      principalId: params.principalId,
      repositoryId: params.repositoryId,
      capability: 'pr.label.write',
      triggerMode: params.triggerMode,
      labels,
    });

    const { data } = await this.sendScopedRequest(
      resolved.token,
      resolved.github_user_id,
      'POST',
      `/repos/${resolved.full_name}/issues/${params.pullNumber}/labels`,
      { labels },
    );

    const applied = Array.isArray(data) ? data.map((item: any) => String(item?.name || '')).filter(Boolean) : labels;
    this.store.audit(
      params.principalId,
      'personal_github.labels_added',
      `${resolved.full_name}#${params.pullNumber}:${labels.join(',')}:${params.triggerMode}`,
      params.repositoryId,
    );
    return { labels: applied, github_login: resolved.github_login };
  }

  /** Removes a single user-configured label from a Pull Request (subject to `pr.label.write` and optional `label_allowlist`). */
  async removePullRequestLabel(params: {
    principalId: string;
    repositoryId: string;
    pullNumber: number;
    label: string;
    triggerMode: PersonalTriggerMode;
  }): Promise<PersonalLabelsResult> {
    if (!Number.isSafeInteger(params.pullNumber) || params.pullNumber < 1) fail(400, 'invalid_pull_number');
    const label = String(params.label || '').trim();
    if (!label) fail(400, 'label_required');

    const resolved = await this.authorizeAndResolve({
      principalId: params.principalId,
      repositoryId: params.repositoryId,
      capability: 'pr.label.write',
      triggerMode: params.triggerMode,
      labels: [label],
    });

    await this.sendScopedRequest(
      resolved.token,
      resolved.github_user_id,
      'DELETE',
      `/repos/${resolved.full_name}/issues/${params.pullNumber}/labels/${encodeURIComponent(label)}`,
    );

    this.store.audit(
      params.principalId,
      'personal_github.label_removed',
      `${resolved.full_name}#${params.pullNumber}:${label}:${params.triggerMode}`,
      params.repositoryId,
    );
    return { labels: [label], github_login: resolved.github_login };
  }

  /**
   * Merges or enqueues a Pull Request using the user's personal working-App token pinned to `expectedHeadSha`.
   * Strictly restricted to real-time `interactive` mode (e.g. Feishu card click/confirmation or Web console),
   * never allowed for unattended autonomous delegates, and independent of project Bot `capability_ceiling`.
   */
  async mergePullRequest(params: {
    principalId: string;
    repositoryId: string;
    pullNumber: number;
    expectedHeadSha: string;
    mergeMethod?: 'merge' | 'squash' | 'rebase';
    pullRequestNodeId?: string | null;
    useMergeQueue?: boolean;
    triggerMode: 'interactive';
  }): Promise<PersonalMergeResult> {
    if (params.triggerMode !== 'interactive') fail(403, 'personal_merge_autonomous_forbidden');
    if (!Number.isSafeInteger(params.pullNumber) || params.pullNumber < 1) fail(400, 'invalid_pull_number');
    const sha = String(params.expectedHeadSha || '').trim().toLowerCase();
    if (!HEX40.test(sha)) fail(400, 'invalid_commit_sha');

    const resolved = await this.authorizeAndResolve({
      principalId: params.principalId,
      repositoryId: params.repositoryId,
      capability: 'pr.merge',
      triggerMode: 'interactive',
    });

    // Unified merge preflight & routing (#609): workflow-file hard gate, fail-closed on unknown native queue,
    // routing native queue -> LaunchPad platform merge queue -> direct merge.
    const reader = this.personalMergeReader(resolved.token, resolved.github_user_id, resolved.full_name);
    const livePr = await reader.request('GET', reader.path(`/pulls/${params.pullNumber}`), undefined, true);
    if (!livePr) fail(404, 'github_pull_request_not_found', `Pull request #${params.pullNumber} was not found.`);
    if (livePr.state !== 'open' || livePr.merged === true) fail(409, 'pr_not_open', `Pull request #${params.pullNumber} is not open.`);
    if (livePr.draft === true) fail(409, 'pr_is_draft', `Pull request #${params.pullNumber} is a draft.`);
    if (livePr.mergeable === false) fail(409, 'pr_has_conflicts', `Pull request #${params.pullNumber} has merge conflicts.`);
    const liveHead = typeof livePr.head?.sha === 'string' ? livePr.head.sha.toLowerCase() : '';
    if (liveHead && liveHead !== sha) fail(409, 'head_sha_mismatch', `Pull request #${params.pullNumber} head moved to ${liveHead.slice(0, 12)}.`);

    const wfCheck = await verifyPullRequestNoWorkflowChanges(reader, params.pullNumber);
    if (!wfCheck.ok) return fail(409, wfCheck.code, wfCheck.detail);

    const baseBranch = String(livePr.base?.ref || 'main');
    const routeResult = await resolveMergeRoute(this.store, reader, params.repositoryId, baseBranch);
    if (!routeResult.ok) return fail(409, 'merge_queue_unknown', routeResult.detail);

    // The approval gate (#46) holds back a head that the repository's enforced approval policy does not allow; a merge
    // or enqueue asked for through the platform is refused like every other one.
    const willQueue = routeResult.route !== 'direct_merge' || Boolean(params.useMergeQueue && (params.pullRequestNodeId || livePr.node_id));
    const gate = await approvalGateMergeDecision({
      store: this.store,
      repositoryId: params.repositoryId,
      prNumber: params.pullNumber,
      headSha: sha,
      initiator: 'personal_delegate',
      via: willQueue ? 'enqueue' : 'merge',
    });
    if (!gate.allowed) fail(409, 'approval_gate_blocked', undefined, { reason: gate.reason, ...(gate.detail_code ? { detail: gate.detail_code } : {}) });

    if (routeResult.route === 'github_native_queue' || (routeResult.route === 'direct_merge' && params.useMergeQueue)) {
      const nodeId = params.pullRequestNodeId || (typeof livePr.node_id === 'string' ? livePr.node_id : null);
      if (!nodeId) fail(422, 'github_merge_queue_rejected', 'Pull request node_id is required to enqueue into Merge Queue.');
      const { data } = await this.sendScopedRequest(
        resolved.token,
        resolved.github_user_id,
        'POST',
        '/graphql',
        {
          query: 'mutation($id:ID!,$oid:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$oid}){mergeQueueEntry{state position}}}',
          variables: { id: nodeId, oid: sha },
        },
      );
      if (Array.isArray((data as any)?.errors) && (data as any).errors.length) {
        fail(422, 'github_merge_queue_rejected', String((data as any).errors[0]?.message || 'enqueuePullRequest failed'));
      }
      const pos = (data as any)?.data?.enqueuePullRequest?.mergeQueueEntry?.position ?? null;
      await upsertPrMergeQueueState(this.store.pg.sql, {
        repositoryId: params.repositoryId,
        prNumber: params.pullNumber,
        source: 'github_native',
        state: 'queued',
        baseBranch,
        position: typeof pos === 'number' ? pos : null,
        lockedHeadSha: sha,
      }).catch(() => {});
      this.store.audit(
        params.principalId,
        'personal_github.pr_enqueued',
        `${resolved.full_name}#${params.pullNumber}@${sha.slice(0, 12)}`,
        params.repositoryId,
      );
      return {
        merged: false,
        enqueued: true,
        sha,
        message: '已以个人身份加入 Merge Queue。',
        github_login: resolved.github_login,
      };
    }

    if (routeResult.route === 'platform_queue') {
      const isMaintainer = (await githubMaintainer(this.store, params.repositoryId, resolved.github_user_id))
        || principalMaintainer(this.store, params.principalId, params.repositoryId);
      const enqueued = await enqueuePlatformMergeQueue({
        store: this.store,
        reader,
        repositoryId: params.repositoryId,
        pr: livePr,
        headSha: sha,
        baseBranch,
        enqueuedBy: `personal:${resolved.github_login}`,
        enqueuedSource: 'personal_delegate',
        explicitMaintainerApprover: isMaintainer ? `explicit:personal:${resolved.github_user_id}:${resolved.github_login}` : null,
      });
      if (!enqueued.ok) return fail(409, enqueued.code, enqueued.detail);
      this.store.audit(
        params.principalId,
        'personal_github.pr_enqueued_platform',
        `${resolved.full_name}#${params.pullNumber}@${sha.slice(0, 12)}`,
        params.repositoryId,
      );
      return {
        merged: false,
        enqueued: true,
        sha,
        message: `已加入 LaunchPad 平台合并队列（第 ${enqueued.queueRank} 位）。`,
        github_login: resolved.github_login,
      };
    }

    const method = params.mergeMethod ?? 'merge';
    const { data } = await this.sendScopedRequest(
      resolved.token,
      resolved.github_user_id,
      'PUT',
      `/repos/${resolved.full_name}/pulls/${params.pullNumber}/merge`,
      { sha, merge_method: method },
    );
    const mergeData = (data ?? {}) as Json;

    this.store.audit(
      params.principalId,
      'personal_github.pr_merged',
      `${resolved.full_name}#${params.pullNumber}@${sha.slice(0, 12)}:${method}`,
      params.repositoryId,
    );
    return {
      merged: Boolean(mergeData.merged ?? true),
      enqueued: false,
      sha: typeof mergeData.sha === 'string' ? mergeData.sha : sha,
      message: typeof mergeData.message === 'string' ? mergeData.message : '已以个人身份合入 PR。',
      github_login: resolved.github_login,
    };
  }
}
