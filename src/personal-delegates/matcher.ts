import type { Store, Row } from '../storage/database.js';
import { randomId, type Json } from '../core/security.js';
import { Redactor } from '../agent/common.js';
import { GitHub, revokeInstallationToken } from '../github/client.js';
import { readAccount } from '../tasks/repo/reads.js';
import {
  resolveCodeownersForPullRequest,
  resolveGitHubNativeRepoRole,
  resolvePersonalIdentityByPrincipal,
} from '../identity/personal-identity.js';
import { CODEOWNERS_CANDIDATE_PATHS, readGitHubTeamMembers } from '../identity/codeowners.js';
import {
  ALLOWED_TRIGGER_EVENTS,
  findMatchingPaths,
  type PersonalDelegateTriggerEvent,
} from './guardrails.js';
import {
  mapDelegateRow,
  type PersonalDelegateRecord,
} from './service.js';
import {
  evaluateFilterScript,
  fromPersonalDelegateEvent,
  recordAndEvaluateScriptErrorEscalation,
  type EventFilterResult,
} from '../events/index.js';
import {
  sendPersonalDelegateFeishuDm,
  type PersonalFeishuCardSender,
} from './notify.js';

export interface LivePullRequestReviewSummary {
  userId: string;
  login: string;
  state: string;
  commitId: string;
}

export interface LivePullRequestSnapshot {
  number: number;
  title: string;
  body: string;
  htmlUrl: string;
  state: string;
  draft: boolean;
  headSha: string;
  baseRef: string;
  baseSha: string;
  authorUserId: string | null;
  authorLogin: string;
  labels: string[];
  requestedReviewerIds: string[];
  requestedReviewerLogins: string[];
  requestedTeamSlugs: string[];
  changedFiles: string[];
  changedLines: number;
  checkConclusions: Record<string, string>;
  latestReviewByUser: Record<string, LivePullRequestReviewSummary>;
}

export interface WebhookDelegateMatchResult {
  matched: number;
  queuedRunIds: string[];
  cancelledRunIds: string[];
  skipped: Array<{ delegate_id: string; pr_number: number; reason: string }>;
}

const SUPPORTED_EVENT_SET = new Set<string>(ALLOWED_TRIGGER_EVENTS);

export function personalDelegateEventKey(event: string, payload: Json): PersonalDelegateTriggerEvent | null {
  const action = typeof payload?.action === 'string' ? payload.action.trim() : '';
  const key = action ? `${event}.${action}` : event;
  return SUPPORTED_EVENT_SET.has(key) ? (key as PersonalDelegateTriggerEvent) : null;
}

export async function cancelSupersededDelegateRuns(
  store: Store,
  repositoryId: string,
  prNumber: number,
  reason: string,
  options: { keepHeadSha?: string | null; onCancel?: (runId: string) => void } = {},
): Promise<string[]> {
  const keepSha = options.keepHeadSha ? String(options.keepHeadSha) : null;
  const rows = keepSha
    ? await store.pg.sql`
        UPDATE personal_delegate_runs
        SET state = 'skipped', escalation_reason = ${reason}, finished_at = now()
        WHERE repository_id = ${repositoryId}
          AND pr_number = ${prNumber}
          AND head_sha <> ${keepSha}
          AND state IN ('queued', 'running')
        RETURNING id
      `
    : await store.pg.sql`
        UPDATE personal_delegate_runs
        SET state = 'skipped', escalation_reason = ${reason}, finished_at = now()
        WHERE repository_id = ${repositoryId}
          AND pr_number = ${prNumber}
          AND state IN ('queued', 'running')
        RETURNING id
      `;
  const ids = rows.map(r => String(r.id));
  for (const id of ids) options.onCancel?.(id);
  return ids;
}

async function withReadOnlyRepoGitHub<T>(
  store: Store,
  repository: Row,
  apiUrl: string | undefined,
  fn: (github: GitHub) => Promise<T>,
): Promise<T> {
  const github = new GitHub(store, repository, new Redactor(), async () => {}, apiUrl);
  github.purpose = 'personal_delegate_preflight';
  const account = await readAccount(store, String(repository.account_id));
  const isApp = account?.type === 'github_app';
  await github.connect(
    false,
    isApp ? { pull_requests: 'read', checks: 'read', statuses: 'read', contents: 'read', metadata: 'read' } : undefined,
    undefined,
    false,
  );
  try {
    return await fn(github);
  } finally {
    if (github.token && isApp) {
      await revokeInstallationToken(apiUrl || 'https://api.github.com', github.token).catch(() => false);
    }
  }
}

export async function fetchLivePullRequestSnapshot(
  store: Store,
  repository: Row,
  prNumber: number,
  options: { githubUrl?: string } = {},
): Promise<LivePullRequestSnapshot> {
  return withReadOnlyRepoGitHub(store, repository, options.githubUrl, async github => {
    const pr = await github.request('GET', github.path(`/pulls/${prNumber}`));
    const headSha = String(pr?.head?.sha ?? '');
    const baseRef = String(pr?.base?.ref ?? github.defaultBranch ?? 'main');
    const baseSha = String(pr?.base?.sha ?? '');

    // Paginate changed files (up to 300 files).
    const changedFiles: string[] = [];
    let fileLines = 0;
    for (let page = 1; page <= 3; page++) {
      const batch = await github.request('GET', github.path(`/pulls/${prNumber}/files?per_page=100&page=${page}`)).catch(() => []);
      if (!Array.isArray(batch) || !batch.length) break;
      for (const file of batch) {
        if (typeof file?.filename === 'string' && file.filename) {
          changedFiles.push(file.filename);
          fileLines += Number(file.additions ?? 0) + Number(file.deletions ?? 0);
        }
      }
      if (batch.length < 100) break;
    }

    const totalAdditions = Number(pr?.additions ?? 0);
    const totalDeletions = Number(pr?.deletions ?? 0);
    const changedLines = totalAdditions + totalDeletions > 0 ? totalAdditions + totalDeletions : fileLines;

    const checkConclusions: Record<string, string> = {};
    if (headSha) {
      const [checkRunsResp, statusResp] = await Promise.all([
        github.request('GET', github.path(`/commits/${encodeURIComponent(headSha)}/check-runs?per_page=100`)).catch(() => null),
        github.request('GET', github.path(`/commits/${encodeURIComponent(headSha)}/status`)).catch(() => null),
      ]);
      const checkRuns = Array.isArray(checkRunsResp?.check_runs) ? checkRunsResp.check_runs : [];
      // Keep the most recent run per check name (ordered by id / completed_at).
      const bestByName = new Map<string, { order: number; value: string }>();
      for (const run of checkRuns) {
        const name = typeof run?.name === 'string' ? run.name.trim() : '';
        if (!name) continue;
        const status = String(run?.status ?? '').toLowerCase();
        const conclusion = status === 'completed'
          ? String(run?.conclusion ?? 'neutral').toLowerCase()
          : (status || 'pending');
        const order = Number(run?.id ?? 0) || Date.parse(String(run?.completed_at ?? run?.started_at ?? '')) || 0;
        const prev = bestByName.get(name);
        if (!prev || order >= prev.order) {
          bestByName.set(name, { order, value: conclusion });
        }
      }
      for (const [name, entry] of bestByName) checkConclusions[name] = entry.value;

      const statuses = Array.isArray(statusResp?.statuses) ? statusResp.statuses : [];
      for (const st of statuses) {
        const ctx = typeof st?.context === 'string' ? st.context.trim() : '';
        if (!ctx || Object.hasOwn(checkConclusions, ctx)) continue;
        checkConclusions[ctx] = String(st?.state ?? 'pending').toLowerCase();
      }
    }

    const reviewsRaw = await github.request('GET', github.path(`/pulls/${prNumber}/reviews?per_page=100`)).catch(() => []);
    const latestReviewByUser: Record<string, LivePullRequestReviewSummary> = {};
    if (Array.isArray(reviewsRaw)) {
      for (const rev of reviewsRaw) {
        const userId = rev?.user?.id != null ? String(rev.user.id) : '';
        const login = typeof rev?.user?.login === 'string' ? rev.user.login : '';
        const state = String(rev?.state ?? '').toUpperCase();
        if (!userId || !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(state)) continue;
        latestReviewByUser[userId] = {
          userId,
          login,
          state,
          commitId: String(rev?.commit_id ?? ''),
        };
      }
    }

    const labels: string[] = Array.isArray(pr?.labels)
      ? pr.labels.map((l: any) => typeof l === 'string' ? l : String(l?.name ?? '')).filter(Boolean)
      : [];
    const requestedReviewerIds: string[] = Array.isArray(pr?.requested_reviewers)
      ? pr.requested_reviewers.map((u: any) => u?.id != null ? String(u.id) : '').filter(Boolean)
      : [];
    const requestedReviewerLogins: string[] = Array.isArray(pr?.requested_reviewers)
      ? pr.requested_reviewers.map((u: any) => typeof u?.login === 'string' ? u.login.toLowerCase() : '').filter(Boolean)
      : [];
    const requestedTeamSlugs: string[] = Array.isArray(pr?.requested_teams)
      ? pr.requested_teams.map((t: any) => typeof t?.slug === 'string' ? t.slug.toLowerCase() : '').filter(Boolean)
      : [];

    return {
      number: Number(pr?.number ?? prNumber),
      title: String(pr?.title ?? ''),
      body: String(pr?.body ?? ''),
      htmlUrl: String(pr?.html_url ?? `https://github.com/${repository.full_name}/pull/${prNumber}`),
      state: String(pr?.state ?? 'open').toLowerCase(),
      draft: Boolean(pr?.draft),
      headSha,
      baseRef,
      baseSha,
      authorUserId: pr?.user?.id != null ? String(pr.user.id) : null,
      authorLogin: typeof pr?.user?.login === 'string' ? pr.user.login : '',
      labels,
      requestedReviewerIds,
      requestedReviewerLogins,
      requestedTeamSlugs,
      changedFiles,
      changedLines,
      checkConclusions,
      latestReviewByUser,
    };
  });
}

async function resolvePullRequestNumbersFromWebhook(
  store: Store,
  repository: Row,
  event: string,
  payload: Json,
  githubUrl?: string,
): Promise<number[]> {
  const directNumber = Number((payload.pull_request as Json | undefined)?.number);
  if (Number.isSafeInteger(directNumber) && directNumber >= 1) {
    return [directNumber];
  }
  if (event === 'check_run') {
    const checkRun = payload.check_run as Json | undefined;
    const prs = Array.isArray(checkRun?.pull_requests) ? checkRun!.pull_requests : [];
    const fromPayload = prs
      .map((p: any) => Number(p?.number))
      .filter((n: number) => Number.isSafeInteger(n) && n >= 1);
    if (fromPayload.length) return [...new Set(fromPayload)];
    const headSha = typeof checkRun?.head_sha === 'string' ? checkRun.head_sha.trim() : '';
    if (headSha) {
      const discovered = await withReadOnlyRepoGitHub(store, repository, githubUrl, async github => {
        const list = await github.request('GET', github.path(`/commits/${encodeURIComponent(headSha)}/pulls`)).catch(() => []);
        if (!Array.isArray(list)) return [];
        return list
          .filter((p: any) => String(p?.state ?? '').toLowerCase() === 'open')
          .map((p: any) => Number(p?.number))
          .filter((n: number) => Number.isSafeInteger(n) && n >= 1);
      }).catch(() => []);
      if (discovered.length) return [...new Set(discovered)];
    }
  }
  return [];
}

/**
 * Reads the trusted base-branch CODEOWNERS file (never the PR head branch) using a short-lived read-only token.
 */
async function fetchTrustedBaseCodeowners(
  store: Store,
  repository: Row,
  baseRef: string,
  githubUrl?: string,
): Promise<string | null> {
  return withReadOnlyRepoGitHub(store, repository, githubUrl, async github => {
    const ref = baseRef || github.defaultBranch || 'main';
    for (const candidatePath of CODEOWNERS_CANDIDATE_PATHS) {
      const resp = await github
        .request('GET', github.path(`/contents/${candidatePath}?ref=${encodeURIComponent(ref)}`))
        .catch(() => null);
      if (resp && typeof resp.content === 'string') {
        return Buffer.from(resp.content.replace(/\s+/g, ''), 'base64').toString('utf8');
      }
    }
    return null;
  }).catch(() => null);
}

/**
 * Pure deterministic condition evaluation (0 LLM cost) for one personal delegate against a live PR snapshot.
 */
export async function evaluateDelegateTriggerConditions(
  store: Store,
  delegate: PersonalDelegateRecord,
  repository: Row,
  snapshot: LivePullRequestSnapshot,
  options: { githubUrl?: string } = {},
): Promise<{ matched: true } | { matched: false; reason: string }> {
  const cond = delegate.trigger_conditions;

  if (snapshot.state !== 'open') return { matched: false, reason: 'pr_not_open' };
  if (cond.exclude_draft && snapshot.draft) return { matched: false, reason: 'pr_is_draft' };

  const profile = resolvePersonalIdentityByPrincipal(store, delegate.owner_principal_id);
  if (!profile?.github) return { matched: false, reason: 'missing_github_identity' };

  const native = await resolveGitHubNativeRepoRole(store, String(repository.id), profile.github.github_user_id);
  if (!native || native.github_role === 'none') return { matched: false, reason: 'no_repository_access' };
  if (cond.required_github_roles.length > 0 && !cond.required_github_roles.includes(native.github_role)) {
    return { matched: false, reason: 'github_role_not_matched' };
  }

  if (cond.require_requested_reviewer) {
    const ownerId = String(profile.github.github_user_id);
    const ownerLogin = String(profile.github.login).toLowerCase();
    let isRequested = snapshot.requestedReviewerIds.includes(ownerId)
      || (ownerLogin !== '' && snapshot.requestedReviewerLogins.includes(ownerLogin));
    if (!isRequested && snapshot.requestedTeamSlugs.length > 0) {
      const orgId = String(repository.owner_id ?? '');
      const teamMap = await readGitHubTeamMembers(store, orgId, snapshot.requestedTeamSlugs);
      for (const teamSlug of snapshot.requestedTeamSlugs) {
        const members = teamMap.get(teamSlug.toLowerCase()) ?? [];
        if (members.some(m => String(m.github_user_id) === ownerId || m.github_login.toLowerCase() === ownerLogin)) {
          isRequested = true;
          break;
        }
      }
    }
    if (!isRequested) return { matched: false, reason: 'not_requested_reviewer' };
  }

  if (cond.required_checks_green.length > 0) {
    for (const checkName of cond.required_checks_green) {
      const conclusion = snapshot.checkConclusions[checkName];
      if (conclusion !== 'success') {
        return { matched: false, reason: `check_not_green:${checkName}` };
      }
    }
  }

  const prLabelsLower = new Set(snapshot.labels.map(l => l.toLowerCase()));
  for (const requiredLabel of cond.required_labels_all) {
    if (!prLabelsLower.has(requiredLabel.toLowerCase())) {
      return { matched: false, reason: `missing_label:${requiredLabel}` };
    }
  }
  for (const excludedLabel of cond.required_labels_none) {
    if (prLabelsLower.has(excludedLabel.toLowerCase())) {
      return { matched: false, reason: `excluded_label_present:${excludedLabel}` };
    }
  }

  if (cond.require_no_changes_requested) {
    const hasBlocking = Object.values(snapshot.latestReviewByUser).some(r => r.state === 'CHANGES_REQUESTED');
    if (hasBlocking) return { matched: false, reason: 'changes_requested_present' };
  }

  if (cond.changed_paths_any.length > 0) {
    const hits = findMatchingPaths(cond.changed_paths_any, snapshot.changedFiles);
    if (!hits.length) return { matched: false, reason: 'changed_paths_not_matched' };
  }

  if (cond.require_codeowners_satisfied) {
    const codeownersText = await fetchTrustedBaseCodeowners(store, repository, snapshot.baseRef, options.githubUrl);
    if (codeownersText) {
      const resolved = await resolveCodeownersForPullRequest(store, String(repository.id), codeownersText, snapshot.changedFiles);
      if (resolved.by_path.length > 0) {
        const approvedUserIds = new Set(
          Object.values(snapshot.latestReviewByUser)
            .filter(r => r.state === 'APPROVED' && (!snapshot.authorUserId || r.userId !== snapshot.authorUserId))
            .map(r => r.userId),
        );
        const approvedLogins = new Set(
          Object.values(snapshot.latestReviewByUser)
            .filter(r => r.state === 'APPROVED' && (!snapshot.authorUserId || r.userId !== snapshot.authorUserId))
            .map(r => r.login.toLowerCase()),
        );
        const teamToMembers = new Map<string, Set<string>>();
        for (const person of resolved.people) {
          if (!person.github_user_id) continue;
          for (const via of person.matched_via) {
            if (!via.includes('/')) continue;
            const key = via.replace(/^@/, '').toLowerCase();
            let set = teamToMembers.get(key);
            if (!set) { set = new Set(); teamToMembers.set(key, set); }
            set.add(String(person.github_user_id));
          }
        }

        for (const match of resolved.by_path) {
          if (!match.owners.length) continue;
          let pathSatisfied = false;
          for (const target of match.owners) {
            if (target.kind === 'user') {
              if (approvedLogins.has(target.login.toLowerCase())) { pathSatisfied = true; break; }
              const person = resolved.people.find(o => o.github_login.toLowerCase() === target.login.toLowerCase());
              if (person?.github_user_id && approvedUserIds.has(String(person.github_user_id))) {
                pathSatisfied = true; break;
              }
            } else if (target.kind === 'team') {
              const members = teamToMembers.get(`${target.org}/${target.team_slug}`.toLowerCase());
              if (members && [...members].some(uid => approvedUserIds.has(uid))) {
                pathSatisfied = true; break;
              }
            }
          }
          if (!pathSatisfied) return { matched: false, reason: `codeowners_unsatisfied:${match.path}` };
        }
      }
    }
  }

  return { matched: true };
}

function extractPersonalDelegateWebhookExtra(event: string, payload: Json): {
  actor: string | null;
  added_label?: string | null;
  check_name?: string | null;
  check_conclusion?: string | null;
  review_state?: string | null;
  review_author?: string | null;
  review_body_excerpt?: string | null;
} {
  const sender = payload.sender as Json | undefined;
  const senderLogin = typeof sender?.login === 'string' && sender.login.trim() ? sender.login.trim() : null;
  if (event === 'pull_request' && payload.action === 'labeled') {
    const labelName = typeof (payload.label as Json | undefined)?.name === 'string'
      ? String((payload.label as Json).name).trim()
      : null;
    return { actor: senderLogin, added_label: labelName };
  }
  if (event === 'check_run') {
    const checkRun = payload.check_run as Json | undefined;
    return {
      actor: senderLogin,
      check_name: typeof checkRun?.name === 'string' ? checkRun.name.trim() : null,
      check_conclusion: typeof checkRun?.conclusion === 'string' ? checkRun.conclusion.trim() : null,
    };
  }
  if (event === 'pull_request_review') {
    const review = payload.review as Json | undefined;
    const reviewUser = (review?.user as Json | undefined)?.login;
    const reviewAuthor = typeof reviewUser === 'string' && reviewUser.trim() ? reviewUser.trim() : senderLogin;
    return {
      actor: reviewAuthor,
      review_state: typeof review?.state === 'string' ? review.state.trim() : null,
      review_author: reviewAuthor,
      review_body_excerpt: typeof review?.body === 'string' && review.body.trim() ? review.body.slice(0, 1200) : null,
    };
  }
  return { actor: senderLogin };
}

/**
 * Main webhook hook: cancels superseded runs on push/close/draft, then deterministically evaluates
 * candidate personal delegates subscribed to this repository and event with zero LLM cost.
 */
export async function evaluatePersonalDelegatesForWebhook(
  store: Store,
  repository: Row,
  event: string,
  payload: Json,
  deliveryId: string | null,
  options: {
    githubUrl?: string;
    now?: number;
    consoleOrigin?: string | null;
    sendFeishuCard?: PersonalFeishuCardSender;
    onCancelRun?: (runId: string) => void;
    onEnqueued?: () => void;
    fetchSnapshot?: (repo: Row, prNumber: number) => Promise<LivePullRequestSnapshot>;
  } = {},
): Promise<WebhookDelegateMatchResult> {
  const repositoryId = String(repository.id);
  const cancelledRunIds: string[] = [];

  if (event === 'pull_request') {
    const action = typeof payload?.action === 'string' ? payload.action : '';
    const pr = payload.pull_request as Json | undefined;
    const prNum = Number(pr?.number);
    if (Number.isSafeInteger(prNum) && prNum >= 1) {
      if (action === 'synchronize') {
        const newHead = typeof (pr?.head as Json | undefined)?.sha === 'string' ? String((pr!.head as Json).sha) : null;
        cancelledRunIds.push(...await cancelSupersededDelegateRuns(store, repositoryId, prNum, 'superseded_head_sha', {
          keepHeadSha: newHead,
          onCancel: options.onCancelRun,
        }));
      } else if (action === 'closed') {
        cancelledRunIds.push(...await cancelSupersededDelegateRuns(store, repositoryId, prNum, 'pr_closed', {
          onCancel: options.onCancelRun,
        }));
      } else if (action === 'converted_to_draft') {
        cancelledRunIds.push(...await cancelSupersededDelegateRuns(store, repositoryId, prNum, 'pr_converted_to_draft', {
          onCancel: options.onCancelRun,
        }));
      }
    }
  }

  const eventKey = personalDelegateEventKey(event, payload);
  if (!eventKey) {
    return { matched: 0, queuedRunIds: [], cancelledRunIds, skipped: [] };
  }

  const candidateRows = await store.pg.sql`
    SELECT * FROM personal_delegates
    WHERE enabled = true
      AND repository_ids @> ${JSON.stringify([repositoryId])}::text::jsonb
      AND trigger_events @> ${JSON.stringify([eventKey])}::text::jsonb
    ORDER BY created_at ASC, id ASC
  `;
  if (!candidateRows.length) {
    return { matched: 0, queuedRunIds: [], cancelledRunIds, skipped: [] };
  }

  const delegates = candidateRows.map(r => mapDelegateRow(r as Record<string, unknown>));
  const prNumbers = await resolvePullRequestNumbersFromWebhook(store, repository, event, payload, options.githubUrl);
  if (!prNumbers.length) {
    return { matched: 0, queuedRunIds: [], cancelledRunIds, skipped: [] };
  }

  const queuedRunIds: string[] = [];
  const skipped: Array<{ delegate_id: string; pr_number: number; reason: string }> = [];
  let matched = 0;
  const nowMs = options.now ?? Date.now();
  const webhookExtra = extractPersonalDelegateWebhookExtra(event, payload);

  for (const prNumber of prNumbers) {
    let snapshot: LivePullRequestSnapshot;
    try {
      snapshot = options.fetchSnapshot
        ? await options.fetchSnapshot(repository, prNumber)
        : await fetchLivePullRequestSnapshot(store, repository, prNumber, { githubUrl: options.githubUrl });
    } catch (error) {
      console.warn(
        `[personal-delegates] failed fetching live PR snapshot for ${repository.full_name}#${prNumber}:`,
        error instanceof Error ? error.message : String(error),
      );
      continue;
    }
    if (!snapshot.headSha) continue;

    for (const delegate of delegates) {
      const condResult = await evaluateDelegateTriggerConditions(store, delegate, repository, snapshot, {
        githubUrl: options.githubUrl,
      });
      if (!condResult.matched) {
        skipped.push({ delegate_id: delegate.id, pr_number: prNumber, reason: condResult.reason });
        continue;
      }

      // Optional executable JS filter script (runs in isolated QuickJS WASM sandbox; NEVER relaxes the 5 platform guardrails).
      let scriptResult: EventFilterResult | null = null;
      if (delegate.filter_script) {
        const envelope = fromPersonalDelegateEvent({
          project_id: repositoryId,
          repository: String(repository.full_name),
          event_type: eventKey,
          delivery_id: deliveryId,
          occurred_at_ms: nowMs,
          actor: webhookExtra.actor,
          snapshot,
          extra: webhookExtra,
          store,
        });
        scriptResult = await evaluateFilterScript(delegate.filter_script, envelope);

        // CRITICAL: Do NOT insert a `skipped` row on ignore/folded/circuit_open so a later event on the
        // same (delegate_id, repository_id, pr_number, head_sha, attempt=1) can still match when labels/checks change.
        if (scriptResult.decision === 'ignore') {
          skipped.push({ delegate_id: delegate.id, pr_number: prNumber, reason: 'skipped_script' });
          continue;
        }
        if (scriptResult.decision === 'error') {
          const day = Math.floor(nowMs / 86_400_000);
          const escalation = await recordAndEvaluateScriptErrorEscalation(store, {
            scope_kind: 'personal_delegate',
            scope_id: delegate.id,
            day,
            fingerprint: scriptResult.fingerprint ?? 'unknown_error',
            error_code: scriptResult.error_code ?? 'runtime_error',
            error_line: scriptResult.line ?? null,
            sample_reason: scriptResult.reason,
            max_escalations_per_day: delegate.max_script_error_escalations_per_day,
            now_ms: nowMs,
          });
          if (escalation.action === 'fold') {
            skipped.push({ delegate_id: delegate.id, pr_number: prNumber, reason: 'script_error_folded' });
            continue;
          }
          if (escalation.action === 'circuit_open') {
            if (escalation.first_trip) {
              store.audit(
                delegate.owner_principal_id,
                'personal_delegate.script_circuit_open',
                delegate.id,
                `${scriptResult.error_code ?? 'runtime_error'}:${escalation.escalated_today}/${escalation.max_per_day}`,
              );
              if (delegate.notify_mode !== 'silent') {
                const lineText = scriptResult.line != null ? `（第 ${scriptResult.line} 行）` : '';
                await sendPersonalDelegateFeishuDm(store, delegate.owner_principal_id, {
                  kind: 'script_circuit_open',
                  runId: `circuit-${delegate.id}-${day}`,
                  delegateName: delegate.name,
                  repositoryFullName: String(repository.full_name),
                  prNumber,
                  prTitle: snapshot.title,
                  prUrl: snapshot.htmlUrl,
                  headSha: snapshot.headSha,
                  escalationReason: scriptResult.error_code ?? 'runtime_error',
                  detail: `筛选脚本今日报错升级已达上限（${escalation.escalated_today}/${escalation.max_per_day}）：${scriptResult.reason}${lineText}`,
                  consoleOrigin: options.consoleOrigin,
                }, {
                  sendCard: options.sendFeishuCard,
                  consoleOrigin: options.consoleOrigin,
                }).catch(() => {});
              }
            }
            skipped.push({ delegate_id: delegate.id, pr_number: prNumber, reason: 'script_error_circuit_open' });
            continue;
          }
        }
      }

      // Enforce per-delegate 24-hour quota to protect model budget from push loops or noisy events.
      const [quotaRow] = await store.pg.sql`
        SELECT count(*)::int AS recent_runs
        FROM personal_delegate_runs
        WHERE delegate_id = ${delegate.id}
          AND created_at >= now() - interval '24 hours'
          AND state <> 'skipped'
      `;
      if (Number(quotaRow?.recent_runs ?? 0) >= delegate.max_runs_per_day) {
        skipped.push({ delegate_id: delegate.id, pr_number: prNumber, reason: 'daily_quota_exceeded' });
        continue;
      }

      matched++;
      const runId = randomId();
      const inserted = await store.pg.sql`
        INSERT INTO personal_delegate_runs (
          id, delegate_id, owner_principal_id, repository_id, pr_number, head_sha,
          attempt, trigger_event, delivery_id, mode, state,
          script_decision, script_reason, script_tags,
          script_error_code, script_error_line, script_error_fingerprint,
          created_at
        ) VALUES (
          ${runId}, ${delegate.id}, ${delegate.owner_principal_id}, ${repositoryId},
          ${prNumber}, ${snapshot.headSha}, 1, ${eventKey}, ${deliveryId},
          ${delegate.mode}, 'queued',
          ${scriptResult?.decision ?? null},
          ${scriptResult?.reason ?? null},
          ${JSON.stringify(scriptResult?.tags ?? [])}::text::jsonb,
          ${scriptResult?.error_code ?? null},
          ${scriptResult?.line ?? null},
          ${scriptResult?.fingerprint ?? null},
          now()
        )
        ON CONFLICT (delegate_id, repository_id, pr_number, head_sha, attempt) DO NOTHING
        RETURNING id
      `;
      if (inserted.length) {
        queuedRunIds.push(String(inserted[0]!.id));
      } else {
        skipped.push({ delegate_id: delegate.id, pr_number: prNumber, reason: 'duplicate_head_sha' });
      }
    }
  }

  if (queuedRunIds.length) {
    options.onEnqueued?.();
  }
  return { matched, queuedRunIds, cancelledRunIds, skipped };
}
