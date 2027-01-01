import { lockProjectConfiguration, writePolicy } from '../projects/repo/configuration.js';
import type { IncomingHttpHeaders } from 'node:http';
import { type Store } from '../storage/database.js';
import type { TransactionSql } from '../db/database.js';
import { randomId, verifySignature, type Json } from '../core/security.js';
import { recordInstallationEvent } from '../installations/sync.js';
import { archiveInstallationEvent, isInstallationControlEvent, numericId } from '../installations/archive.js';
import { setRepositoryPrivacy } from '../installations/repositories.js';
import { dropUninstalledIntegrations } from '../projects/integrations.js';
import { changeAuthority } from '../identity/authorization.js';
import { revokeIdentityRows } from '../identity/bindings.js';
import { raiseRevisions } from '../identity/records.js';
import { shouldRevokeGithubLoginOnAppWebhook } from '../identity/github-login.js';
import { invalidateGitHubTeamMembers } from '../identity/codeowners.js';
import { revokePersonalDelegationsOnAppWebhook } from '../personal-delegates/auth.js';
import { markInstallationMemberCacheDirty, markRepositoryMemberCacheDirty } from '../identity/storage.js';
import { classifyBoardWebhook, independentBoardOrigin, publishedRepositories } from '../public-board/state.js';
import { extensionTriggersMatchWebhook } from '../public-board/extension-triggers.js';
import { matchesTaskWaitEventAndAction, normalizeTaskWaitEventName } from '../events/matcher.js';
import { recordWorkflowRunMetadata } from '../triggers/storage.js';
import { recordCheckWebhook } from '../tasks/external-links.js';
import { schedulePrProgressCardRefreshForWebhook } from '../review/progress-refresh.js';
import { pruneRejectedArchive, rejectionHeaders, rejectionSummary } from './delivery-audit.js';
import { deliverySummary, inlineDeliveryBytes, removeDeliveryBody, writeDeliveryBody, type StoredBody } from '../storage/webhook-bodies.js';
import {
  enqueueWebhookInbox,
  processWebhookDelivery,
  type BranchCleanupTarget,
  type WebhookInboxRow,
} from './webhook-processor.js';

/** Events that have built-in downstream consumers on a registered repository regardless of action. */
const ALWAYS_CONSUMED_REGISTERED_EVENTS = new Set([
  'issues',
  'issue_comment',
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
  'pull_request_review_thread',
  'push',
  'release',
  'status',
  'deployment_status',
  'label',
  'repository',
  'public',
  'star',
  'watch',
  'fork',
]);

/**
 * Pure classification of whether a webhook delivery has a built-in downstream consumer on a registered repository:
 * - `'always'`: built-in Phase B consumers run unconditionally (or independently of `policy.enabled`).
 * - `'when_enabled'`: built-in Phase B consumers run only when `policy.enabled` is true
 *   (`workflow_job.completed`, or intermediate `workflow_run` triggered by `schedule`/`workflow_dispatch` for
 *   `actionsScheduleGuard`).
 * - `'dynamic_only'`: no built-in Phase B fan-out acts (e.g. intermediate `workflow_job.queued`/`in_progress`,
 *   `check_suite.requested`/`rerequested`, non-`schedule`/`workflow_dispatch` `workflow_run.requested`/`in_progress`,
 *   non-`completed` `check_run` such as `created`/`rerequested`, `ping`, or unconsumed GitHub events); only enqueue
 *   if visibility changed or an active task wait subscription / matching board extension
 *   / explicit automation trigger subscribes to this event+action. Lightweight `workflow_run_metadata` and
 *   `commit_checks` projections for unqueued registered `workflow_run`/`check_run` deliveries run inline in Phase A.
 */
export function classifyRegisteredWebhookConsumption(
  event: string,
  action: string,
  payload: Json,
): 'always' | 'when_enabled' | 'dynamic_only' {
  if (ALWAYS_CONSUMED_REGISTERED_EVENTS.has(event)) return 'always';
  if (event === 'workflow_run') {
    const run = payload.workflow_run as Json | undefined;
    if (action === 'completed' || (!action && run?.status === 'completed')) return 'always';
    const triggerEvent = typeof run?.event === 'string' ? run.event.trim().toLowerCase() : '';
    if (triggerEvent === 'schedule' || triggerEvent === 'workflow_dispatch') return 'when_enabled';
    return 'dynamic_only';
  }
  if (event === 'check_run') {
    const run = payload.check_run as Json | undefined;
    if (action === 'completed' || (!action && run?.status === 'completed')) return 'always';
    return 'dynamic_only';
  }
  if (event === 'check_suite') {
    const suite = payload.check_suite as Json | undefined;
    if (action === 'completed' || (!action && suite?.status === 'completed')) return 'always';
    return 'dynamic_only';
  }
  if (event === 'workflow_job') {
    return action === 'completed' ? 'when_enabled' : 'dynamic_only';
  }
  return 'dynamic_only';
}

function parseJsonArrayOrObject<T>(raw: unknown, fallback: T): T {
  if (raw && typeof raw === 'object') return raw as T;
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return (JSON.parse(raw) as T) ?? fallback;
  } catch {
    return fallback;
  }
}

async function hasMatchingBoardExtension(
  sql: TransactionSql,
  repositoryId: string,
  event: string,
  payload: Json,
): Promise<boolean> {
  const extensions = await sql`
    SELECT triggers_json FROM public_board_extensions
    WHERE repository_id=${repositoryId} AND enabled=1`;
  for (const row of extensions) {
    if (extensionTriggersMatchWebhook(row.triggers_json, event, payload as Record<string, any>)) {
      return true;
    }
  }
  return false;
}

async function shouldEnqueueWebhook(
  store: Store,
  sql: TransactionSql,
  input: {
    accountId: string;
    projectId: string | null;
    repoId: string;
    event: string;
    action: string;
    payload: Json;
    nowMs: number;
  },
): Promise<{ queue: boolean; policyDisabled: boolean }> {
  const { accountId, projectId, repoId, event, action, payload, nowMs } = input;
  const candidate = payload.repository;
  const candidatePrivate = candidate && typeof candidate === 'object' && typeof (candidate as Json).private === 'boolean'
    ? Boolean((candidate as Json).private)
    : null;

  if (projectId) {
    const mode = classifyRegisteredWebhookConsumption(event, action, payload);
    if (mode === 'always') return { queue: true, policyDisabled: false };

    const [policy] = await sql`SELECT enabled FROM policies WHERE repository_id=${projectId}`;
    const enabled = Boolean(policy?.enabled);
    if (mode === 'when_enabled' && enabled) return { queue: true, policyDisabled: false };

    // A repository privacy transition (e.g. private -> public) must still reach boardVisibility/boardWebhook.
    let installedLoaded = false;
    let installedRow: { private: boolean; enabled_explicit: number | null; enabled: number | null } | undefined;
    const loadInstalled = async () => {
      if (installedLoaded) return installedRow;
      installedLoaded = true;
      const [row] = await sql`SELECT i.private, s.enabled_explicit, s.enabled
        FROM installed_repositories i
        LEFT JOIN public_board_settings s ON s.repository_id = i.repository_id
        WHERE i.account_id=${accountId} AND i.repository_id=${projectId} AND i.installed`;
      installedRow = row
        ? {
            private: Boolean(row.private),
            enabled_explicit: row.enabled_explicit != null ? Number(row.enabled_explicit) : null,
            enabled: row.enabled != null ? Number(row.enabled) : null,
          }
        : undefined;
      return installedRow;
    };

    if (event !== 'ping' && candidatePrivate !== null) {
      const installed = await loadInstalled();
      if (installed && installed.private !== candidatePrivate) {
        return { queue: true, policyDisabled: false };
      }
    }

    // Public-board extensions run independently of project automation enablement.
    if (event === 'workflow_run' && independentBoardOrigin(store)) {
      const installed = await loadInstalled();
      if (installed) {
        const explicit = Number(installed.enabled_explicit ?? 0) === 1;
        const boardEligible = explicit ? Number(installed.enabled ?? 0) === 1 : !installed.private;
        if (boardEligible && await hasMatchingBoardExtension(sql, projectId, event, payload)) {
          return { queue: true, policyDisabled: false };
        }
      }
    }

    if (!enabled) return { queue: false, policyDisabled: Boolean(policy && !policy.enabled) };

    const normalizedEvent = normalizeTaskWaitEventName(event);
    const pr = payload.pull_request as Json | undefined;
    const prMerged = event === 'pull_request'
      ? (pr?.merged === true || (typeof pr?.merged_at === 'string' && Number.isFinite(Date.parse(pr.merged_at))))
      : null;

    // Only enqueue for active task waits whose `events` and `hints.action` actually match this delivery.
    const activeSubs = await sql`
      SELECT events, hints FROM event_subscriptions
      WHERE repository_id=${projectId}
        AND state='active'
        AND timeout_at>${nowMs}
        AND events <> '[]'
        AND pg_input_is_valid(events, 'jsonb')
        AND ((events::jsonb) ? ${normalizedEvent} OR (events::jsonb) ? '*')`;
    for (const row of activeSubs) {
      const subEvents = parseJsonArrayOrObject<string[]>(row.events, []);
      const subHints = parseJsonArrayOrObject<{ action?: string; scheduled?: boolean }>(row.hints, {});
      if (Array.isArray(subEvents) && matchesTaskWaitEventAndAction(subEvents, subHints, normalizedEvent, action, prMerged)) {
        return { queue: true, policyDisabled: false };
      }
    }

    // Preserve any active project automation trigger explicitly configured for a non-completed CI action.
    if (event === 'workflow_run' || event === 'workflow_job' || event === 'check_run') {
      const normalizedAction = action.trim().toLowerCase();
      const triggers = await sql`
        SELECT spec FROM project_event_triggers
        WHERE project_id=${projectId} AND state='active' AND event_type=${event}`;
      for (const row of triggers) {
        const spec = parseJsonArrayOrObject<{ enabled?: boolean; filters?: { action?: string } }>(row.spec, {});
        if (spec.enabled === false) continue;
        const wantedAction = typeof spec.filters?.action === 'string' && spec.filters.action.trim()
          ? spec.filters.action.trim().toLowerCase()
          : 'completed';
        if (wantedAction === normalizedAction) {
          return { queue: true, policyDisabled: false };
        }
      }
    }

    return { queue: false, policyDisabled: false };
  }

  // Unregistered repository (`repository_id IS NULL`): Phase B runs only boardVisibility, boardWebhook and
  // boardExtensionWebhook, all of which require an active `installed_repositories` row for this account.
  if (!repoId || event === 'ping') return { queue: false, policyDisabled: false };
  const [installed] = await sql`SELECT i.private, s.enabled_explicit, s.enabled
    FROM installed_repositories i
    LEFT JOIN public_board_settings s ON s.repository_id = i.repository_id
    WHERE i.account_id=${accountId} AND i.repository_id=${repoId} AND i.installed`;
  if (!installed) return { queue: false, policyDisabled: false };

  if (candidatePrivate !== null && Boolean(installed.private) !== candidatePrivate) {
    return { queue: true, policyDisabled: false };
  }
  if (!independentBoardOrigin(store)) return { queue: false, policyDisabled: false };

  const explicit = Number(installed.enabled_explicit ?? 0) === 1;
  const boardEligible = explicit ? Number(installed.enabled ?? 0) === 1 : !Boolean(installed.private);
  if (!boardEligible) return { queue: false, policyDisabled: false };

  const boardRelevant = classifyBoardWebhook(event, payload) !== null
    || (event === 'workflow_run' && await hasMatchingBoardExtension(sql, repoId, event, payload));
  if (!boardRelevant) return { queue: false, policyDisabled: false };
  // Phase B (`boardWebhook` / `boardExtensionWebhook`) only acts when `accountId` is the active publishing
  // account in `publishedRepositories` (passes `validRepository`, `executionDenials`, and multi-account tie-breaking).
  // Checking here prevents unregistered secondary accounts or denied installations from queuing no-op CI traffic.
  const isPublishedAccount = (await publishedRepositories(store, repoId)).some(
    row => String(row.account_id) === accountId && String(row.repository_id) === repoId,
  );
  return { queue: isPublishedAccount, policyDisabled: false };
}

/**
 * Fail-closed security revocations, before HTTP 200 and without external network calls: a revoked App authorization ends
 * the sender's GitHub identities, a removed membership sends the member's derived grants back to verification. A
 * redelivery repeats them harmlessly.
 */
async function revokeWebhookAuthority(store: Store, accountId: string, event: string, action: string, payload: Json): Promise<void> {
  if (event === 'github_app_authorization' && action === 'revoked') {
    const sender = String((payload.sender as Json)?.id || '');
    const revokesLogin = await shouldRevokeGithubLoginOnAppWebhook(store, accountId);
    await store.pg.transaction(async sql => {
      // Any working App revocation immediately revokes personal delegations bound to that working App.
      await revokePersonalDelegationsOnAppWebhook(sql, accountId, sender);
      // Only the App the GitHub login uses ends login identities: revoking an old or unrelated App leaves the sessions alone.
      if (revokesLogin) {
        const identities = await sql`SELECT * FROM external_identities WHERE provider = 'github' AND external_actor = ${sender}
          AND status <> 'revoked' ORDER BY id FOR UPDATE`;
        for (const identity of identities) await revokeIdentityRows(sql, String(identity.principal_id), identity);
        await raiseRevisions(sql, identities.map(identity => String(identity.principal_id)));
        if (identities.length) await store.changes.changed('external_identities', 'scoped_grants', 'sessions', 'principals');
      }
    });
  }
  if (event === 'organization' && action === 'member_removed' || event === 'member' && action === 'removed') {
    const subject = ((payload.membership as Json)?.user || payload.member || payload.user) as Json | undefined;
    const principals = (await store.pg.sql`SELECT DISTINCT principal_id FROM external_identities WHERE provider = 'github'
      AND external_actor = ${String(subject?.id || '')} AND status = 'active' ORDER BY principal_id`).map(row => String(row.principal_id));
    if (principals.length) await changeAuthority(store, principals, async sql => {
      // Use the same clock as scopesIn. Epoch zero would trigger immediate renewal in GitHubIdentity.lapsed.
      const expiredAt = new Date(Date.now());
      await sql`UPDATE scoped_grants SET expires_at = ${expiredAt} WHERE principal_id = ANY(${principals}::text[]) AND source = 'github_derived'
        AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ${expiredAt})`;
      await store.changes.changed('scoped_grants');
    });
  }
}

async function markWebhookMemberCacheDirty(store: Store, accountId: string, event: string, payload: Json): Promise<string[]> {
  if (!['member', 'organization', 'membership', 'team', 'installation', 'installation_repositories', 'installation_target'].includes(event)) {
    return [];
  }
  const refs = new Set<string>();
  const installationId = numericId((payload.installation as Json | undefined)?.id);
  const repoId = numericId((payload.repository as Json | undefined)?.id);
  const orgId = numericId((payload.organization as Json | undefined)?.id) ||
    numericId(((payload.installation as Json | undefined)?.account as Json | undefined)?.id);

  if (installationId) {
    for (const row of await store.pg.sql`SELECT DISTINCT g.ref FROM github_installations g
      LEFT JOIN accounts a ON a.app_id=g.app_id AND a.type='github_app'
      WHERE g.github_host='github.com' AND g.installation_id=${installationId} AND (g.account_id=${accountId} OR a.id=${accountId}) ORDER BY g.ref`) {
      refs.add(String(row.ref));
    }
  }
  if (!refs.size && orgId && ['organization', 'membership', 'team'].includes(event)) {
    for (const row of await store.pg.sql`SELECT DISTINCT g.ref FROM github_installations g
      LEFT JOIN accounts a ON a.app_id=g.app_id AND a.type='github_app'
      WHERE g.github_host='github.com' AND g.target_id=${orgId} AND (g.account_id=${accountId} OR a.id=${accountId}) ORDER BY g.ref`) {
      refs.add(String(row.ref));
    }
  }

  if (event === 'member' || (event === 'team' && repoId)) {
    if (repoId) {
      if (refs.size) {
        for (const ref of refs) await markRepositoryMemberCacheDirty(store, repoId, ref);
      } else {
        for (const ref of await markRepositoryMemberCacheDirty(store, repoId)) refs.add(ref);
      }
    }
    return [...refs];
  }

  if (event === 'organization' || event === 'installation' || event === 'installation_target') {
    for (const ref of refs) await markInstallationMemberCacheDirty(store, ref, event === 'organization' || event === 'installation');
    return [...refs];
  }

  if (event === 'membership' || event === 'team') {
    if (orgId) {
      const teamSlug = typeof (payload.team as Json | undefined)?.slug === 'string'
        ? String((payload.team as Json).slug)
        : null;
      await invalidateGitHubTeamMembers(store, orgId, teamSlug);
    }
    for (const ref of refs) await markInstallationMemberCacheDirty(store, ref, true);
    return [...refs];
  }

  if (event === 'installation_repositories') {
    for (const ref of refs) {
      await markInstallationMemberCacheDirty(store, ref, false);
      for (const added of Array.isArray(payload.repositories_added) ? payload.repositories_added : []) {
        const id = numericId((added as Json | undefined)?.id);
        if (id) await markRepositoryMemberCacheDirty(store, id, ref);
      }
    }
  }
  return [...refs];
}

export interface WebhookAcceptResult {
  status: number;
  response: Json;
  sync: boolean;
  memberSync: string[];
  queued: boolean;
  inboxRow: WebhookInboxRow | null;
}

/**
 * Phase A inbound GitHub webhook acceptance (#1402):
 * Validates size, endpoint, HMAC signature, JSON object and headers, writes large bodies off the event loop,
 * commits the deduplication receipt, the deliveries archive, fail-closed security revocations and a durable
 * webhook_inbox row in one short PostgreSQL transaction without performing any external network calls.
 */
export async function acceptWebhook(
  store: Store,
  accountId: string,
  endpointId: string,
  headers: IncomingHttpHeaders,
  bytes: Buffer,
  complete: boolean,
): Promise<WebhookAcceptResult> {
  // The entry with its account's type and owner scope in one read; a delivery to an unknown entry reads nothing more.
  const [endpoint] = await store.pg.sql`SELECT e.secret, a.type, a.scope_owner_id FROM endpoints e JOIN accounts a ON a.id=e.account_id
    WHERE e.id=${endpointId} AND e.account_id=${accountId}`;
  const secret = endpoint ? store.secrets.open(endpoint.secret, `endpoint:${endpointId}`).value : '';
  const signature = String(headers['x-hub-signature-256'] || '');
  let status = 200, outcome = 'accepted', payload: Json | null = null;
  if (!complete) { status = 413; outcome = 'payload_too_large'; }
  else if (!endpoint) { status = 404; outcome = 'unknown_endpoint'; }
  else if (!verifySignature(bytes, String(secret || ''), signature)) { status = 401; outcome = 'invalid_signature'; }
  else {
    try {
      const parsed = JSON.parse(bytes.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      payload = parsed;
    } catch { status = 400; outcome = 'invalid_payload'; }
  }
  const deliveryId = String(headers['x-github-delivery'] || '').slice(0, 200);
  const event = String(headers['x-github-event'] || '').slice(0, 100);
  if (status === 200 && (!deliveryId || !/^[a-z_]+$/.test(event))) { status = 400; outcome = 'missing_event_or_delivery'; }
  // Control/installation events and unknown repositories remain visible only to the super administrator.
  const candidate = payload?.repository;
  const repoId = candidate && typeof candidate === 'object' ? String((candidate as Json).id || '') : '';
  const action = typeof payload?.action === 'string' ? payload.action.slice(0, 100) : '';
  const kind = event === 'issues' ? 'issue' : event;
  const route = kind + (action ? `.${action}` : '');
  const safeHeaders = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key,
    /authorization|cookie|token|secret|signature|key/i.test(key) ? '[REDACTED]' : value]));

  const id = randomId();
  const accountRow = status === 200 ? endpoint : undefined;
  const accountScopeOwnerId = accountRow?.scope_owner_id ? String(accountRow.scope_owner_id) : null;
  const appControl = status === 200 && isInstallationControlEvent(event) && accountRow?.type === 'github_app';
  // File writes are idempotent across retries. Never remove a committed body on a later member-cache error.
  const staged = new Map<string, StoredBody>();
  let committed: StoredBody | null = null;
  try {
    // One transaction records the delivery (design/postgresql W5). Its receipt is the first write: of two receivers of
    // one delivery the second waits on the receipt's key until the first commits, then finds it and archives a
    // duplicate. The installation archive, the repositories each account sees and the revocations commit with it.
    const accepted = status === 200;
    const receipt = await store.pg.transaction(async sql => {
      let duplicate = false, archived: 'archived' | 'duplicate' | 'ignored' = 'ignored', recorded = false;
      if (accepted && payload) {
        const [fresh] = await sql`INSERT INTO processed_deliveries (account_id, endpoint_id, delivery_id)
          VALUES (${accountId}, ${endpointId}, ${deliveryId}) ON CONFLICT DO NOTHING RETURNING 1 AS fresh`;
        duplicate = !fresh;
      }
      if (accepted && payload && !duplicate) {
        // An App's installation event is archived once per App, which also tells a delivery received before through
        // another account.
        archived = appControl ? await archiveInstallationEvent(store, accountId, endpointId, deliveryId, event, payload, bytes) : 'ignored';
        recorded = !appControl && await recordInstallationEvent(store, accountId, event, payload);
        duplicate = archived === 'duplicate';
      }
      if (accepted && payload && !duplicate) {
        // An organization's own App narrows only its organization's repositories.
        const candidateOwnerId = candidate && typeof candidate === 'object' && (candidate as Json).owner && typeof (candidate as Json).owner === 'object'
          ? String(((candidate as Json).owner as Json).id || '') : '';
        if (candidate && typeof candidate === 'object' && (candidate as Json).private === true && repoId
          && (!accountScopeOwnerId || (candidateOwnerId && candidateOwnerId === accountScopeOwnerId))) {
          await setRepositoryPrivacy(store, repoId, true, sql);
        }
        await revokeWebhookAuthority(store, accountId, event, action, payload);
        const ownerId = String(((payload.installation as Json | undefined)?.account as Json | undefined)?.id || '');
        const removed = Array.isArray(payload.repositories_removed) ? payload.repositories_removed.map(item => String(item?.id || '')) : [];
        const revoked = event === 'installation' && ['deleted', 'suspend'].includes(action)
          ? await sql`SELECT id FROM repositories WHERE account_id=${accountId} AND owner_id=${ownerId} ORDER BY id`
          : event === 'installation_repositories' && removed.length
            ? await sql`SELECT id FROM repositories WHERE account_id=${accountId} AND id=ANY(${removed}::text[]) ORDER BY id`
            : [];
        for (const row of revoked) {
          const projectId = String(row.id);
          await lockProjectConfiguration(sql, projectId);
          const [binding] = await sql`SELECT id FROM repositories WHERE id=${projectId} AND account_id=${accountId} FOR UPDATE`;
          if (binding) await writePolicy(store, sql, projectId, { enabled: 0 });
        }
      }
      // The directory can lag a commit on another instance. Keep this binding stable through both inserts.
      const [owner] = accepted && repoId && !isInstallationControlEvent(event)
        ? await sql`SELECT id FROM repositories WHERE id=${repoId} AND account_id=${accountId} FOR SHARE` : [];
      const projectId = owner ? String(owner.id) : null;
      let body: StoredBody | null = null;
      if (accepted && !appControl && bytes.length > inlineDeliveryBytes) {
        body = staged.get(projectId ?? '') ?? await writeDeliveryBody(store, projectId, id, bytes);
        staged.set(projectId ?? '', body);
      }
      const nowMs = Date.now();
      const enqueueDecision = accepted && !duplicate && !appControl && !!payload
        ? await shouldEnqueueWebhook(store, sql, {
          accountId,
          projectId,
          repoId,
          event,
          action,
          payload,
          nowMs,
        })
        : { queue: false, policyDisabled: false };
      const shouldQueue = enqueueDecision.queue;
      const response: Json = accepted
        ? {
          ok: true,
          record_id: id,
          duplicate,
          accepted: true,
          queued: shouldQueue,
          tasks_created: 0,
          ...(projectId && !duplicate && !shouldQueue && enqueueDecision.policyDisabled ? { review_outcome: 'project_disabled' } : {}),
        }
        : { ok: false, error: outcome, record_id: id };

      // A refused request is archived as a bounded digest; only an accepted one keeps its body for replay and audit.
      if (!accepted) await pruneRejectedArchive(store, nowMs);
      const archivedPayload = !accepted
        ? rejectionSummary(outcome, bytes, !complete)
        : appControl
          ? Buffer.from(JSON.stringify({ installation_evidence_archived: true, event, action }))
          : bytes;
      await sql`INSERT INTO deliveries ${sql({
        id,
        account_id: endpoint ? accountId : null,
        endpoint_id: endpoint ? endpointId : null,
        repository_id: projectId,
        delivery_id: deliveryId,
        event,
        route,
        status: outcome,
        duplicate: Number(duplicate),
        received_at: new Date(nowMs),
        http_status: status,
        request_headers: JSON.stringify(accepted ? safeHeaders : rejectionHeaders(headers)),
        payload: body ? Buffer.alloc(0) : archivedPayload,
        body_complete: Number(complete),
        response: JSON.stringify(response),
        payload_ref: body?.ref ?? null,
        payload_sha256: body?.sha256 ?? null,
        payload_bytes: body?.bytes ?? null,
        payload_summary: body ? deliverySummary(bytes) : null,
      })}`;
      // A repository that left every installation is no longer checked, so its cached status would stay stale for good.
      // Execute BEFORE enqueueWebhookInbox so nothing runs after taking the queue's transaction-level advisory lock.
      if (accepted && (appControl || recorded)) await dropUninstalledIntegrations(sql);
      let inboxRow: WebhookInboxRow | null = null;
      if (shouldQueue) {
        // Tail statement before COMMIT: acquires `pg_advisory_xact_lock('webhook_inbox:<queueKey>')`, inserts with
        // commit-ordered `seq`, and calls `pg_notify` in one round-trip with no nested savepoint.
        inboxRow = await enqueueWebhookInbox(store, {
          deliveryRecordId: id,
          accountId,
          endpointId,
          repositoryId: projectId,
          deliveryId,
          event,
          action,
          payload,
          now: nowMs,
        }, sql);
      } else if (accepted && !duplicate && !appControl && projectId && payload) {
        // Lightweight Phase A fast-path for unqueued registered intermediate CI deliveries: keep `workflow_run_metadata`
        // and `commit_checks` up to date on the active transaction handle (`sql`) so writes commit atomically and
        // never check out a second pooled connection while `acceptWebhook`'s transaction is open.
        if (event === 'workflow_run') {
          await recordWorkflowRunMetadata(store, projectId, event, payload, nowMs, { skipPrune: true, sql });
          await recordCheckWebhook(store, projectId, event, payload, { skipPrune: true, nowMs, sql });
          await schedulePrProgressCardRefreshForWebhook(store, projectId, event, payload as Record<string, any>, { now: nowMs, sql });
        } else if (event === 'check_run') {
          await recordCheckWebhook(store, projectId, event, payload, { skipPrune: true, nowMs, sql });
          await schedulePrProgressCardRefreshForWebhook(store, projectId, event, payload as Record<string, any>, { now: nowMs, sql });
        }
      }
      const sync = accepted && !!payload && (appControl ? archived === 'archived' : recorded);
      return { status, response, sync, duplicate, queued: shouldQueue, inboxRow, body };
    });
    committed = receipt.body;
    // The member caches the event concerns are checked again, once, by the receiver whose receipt was new.
    const memberSync = accepted && payload && !receipt.duplicate ? await markWebhookMemberCacheDirty(store, accountId, event, payload) : [];
    return { status: receipt.status, response: receipt.response, sync: receipt.sync, memberSync, queued: receipt.queued, inboxRow: receipt.inboxRow };
  } finally {
    for (const body of staged.values()) if (body !== committed) {
      // A disconnect at COMMIT has an unknown outcome. Only unlink a confirmed orphan.
      try {
        if (!(await store.pg.sql`SELECT 1 FROM deliveries WHERE id=${id} AND payload_ref=${body.ref}`).length)
          removeDeliveryBody(store, body.ref);
      } catch { /* Leave uncertain files for the orphan sweep. */ }
    }
  }
}

/**
 * Convenience helper for direct in-process callers that want both Phase A acceptance and Phase B processing
 * in one call (HTTP requests in server.ts call acceptWebhook() + WebhookProcessor instead).
 */
export async function ingest(
  store: Store,
  accountId: string,
  endpointId: string,
  headers: IncomingHttpHeaders,
  bytes: Buffer,
  complete: boolean,
  githubUrl?: string,
) {
  const accepted = await acceptWebhook(store, accountId, endpointId, headers, bytes, complete);
  let response = accepted.response;
  let branchCleanup: BranchCleanupTarget | null = null;
  if (accepted.inboxRow) {
    const processed = await processWebhookDelivery(store, accepted.inboxRow, { githubUrl });
    if (processed.response) response = processed.response;
    branchCleanup = processed.branchCleanup;
  }
  return {
    status: accepted.status,
    response,
    sync: accepted.sync,
    memberSync: accepted.memberSync,
    branchCleanup,
  };
}

export { PROCESSED_DELIVERIES_RETENTION_DAYS, pruneProcessedDeliveries } from './webhook-processor.js';
