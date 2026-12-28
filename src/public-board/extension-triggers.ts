import type { Store } from '../storage/database.js';
import { matchGlob, matchPathGlob } from '../events/envelope.js';
import type { NormalizedWebhookContext } from '../events/webhook-intake.js';
import {
  computeNextScheduledAt,
  listBoardExtensions,
  projectExtensionRow,
  type BoardExtensionView,
  type BoardExtensionWebhookRule,
} from './extensions.js';
import { independentBoardOrigin, publishedRepositories, resolveBoardNow } from './state.js';
import { oldRows } from '../tasks/repo/shape.js';

export interface ExtensionWebhookMatch {
  matched: true;
  ref: string;
  trigger: Record<string, unknown>;
}

export interface ClaimedExtensionTrigger {
  extension: BoardExtensionView;
  triggerKind: 'webhook' | 'schedule' | 'oidc_ingest' | 'task_board_data';
  triggerRef: string | null;
  triggerContext: Record<string, unknown>;
}

/**
 * Matches a git branch name against an exact name or wildcard pattern (e.g. `release/*`)
 * delegating to the shared linear-time glob matcher in `src/events/envelope.ts`.
 */
export function matchesBranchPattern(branch: string, pattern: string): boolean {
  const b = branch.trim();
  const p = pattern.trim();
  if (!b || !p) return false;
  if (!p.includes('*') && !p.includes('?')) return b === p;
  return matchGlob(b, p, false);
}

/**
 * Matches a repository file path against a glob pattern supporting `*` (within a path segment)
 * and `**` (across path segments), delegating to the shared linear-bounded glob matcher in
 * `src/events/envelope.ts` while preserving directory-prefix matching for literal path rules.
 */
export function matchesPathPattern(filePath: string, pattern: string): boolean {
  const f = filePath.replace(/^\/+/, '').trim();
  const p = pattern.replace(/^\/+/, '').trim();
  if (!f || !p) return false;
  if (!p.includes('*') && !p.includes('?')) return f === p || f.startsWith(`${p.replace(/\/+$/, '')}/`);
  return matchPathGlob(f, p);
}

function collectPushChangedFiles(payload: Record<string, any>): string[] {
  const commits = Array.isArray(payload.commits) ? payload.commits : [];
  const changed = new Set<string>();
  for (const c of commits) {
    if (!c || typeof c !== 'object') continue;
    for (const key of ['added', 'modified', 'removed']) {
      if (!Array.isArray(c[key])) continue;
      for (const file of c[key]) {
        if (typeof file === 'string' && file.trim()) changed.add(file.trim());
      }
    }
  }
  return [...changed];
}

/**
 * Matches a GitHub Actions workflow by workflow name, full path, basename, or trailing path suffix (case-insensitive).
 */
export function matchesWorkflowPattern(workflowName: string, workflowPath: string, pattern: string): boolean {
  const wanted = pattern.trim().toLowerCase();
  if (!wanted) return false;
  const name = workflowName.trim().toLowerCase();
  const path = workflowPath.trim().toLowerCase();
  if (name && name === wanted) return true;
  if (!path) return false;
  if (path === wanted) return true;
  if (path.endsWith(`/${wanted}`)) return true;
  const slash = path.lastIndexOf('/');
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  return base === wanted;
}

export function matchExtensionWebhookRule(
  rule: BoardExtensionWebhookRule,
  event: string,
  payload: Record<string, any>,
  normalized?: NormalizedWebhookContext | null,
): ExtensionWebhookMatch | null {
  if (rule.event !== event) return null;
  const action = normalized ? (normalized.action ?? '') : (typeof payload.action === 'string' ? payload.action : '');

  if (event === 'workflow_run') {
    const wantedAction = rule.action || 'completed';
    if (wantedAction && action !== wantedAction) return null;
    const run = payload.workflow_run && typeof payload.workflow_run === 'object' ? payload.workflow_run : null;
    if (!run) return null;
    const wf = payload.workflow && typeof payload.workflow === 'object' ? payload.workflow : null;
    const wfName = normalized ? (normalized.workflow_name ?? '') : String(wf?.name || run.name || '');
    const wfPath = normalized ? (normalized.workflow_path ?? '') : String(wf?.path || run.path || '');
    const branch = normalized ? (normalized.branch ?? '') : String(run.head_branch || '');
    const conclusion = normalized ? (normalized.conclusion ?? '') : (typeof run.conclusion === 'string' ? run.conclusion.toLowerCase() : '');

    if (rule.workflow && !matchesWorkflowPattern(wfName, wfPath, rule.workflow)) return null;
    if (rule.branch && !matchesBranchPattern(branch, rule.branch)) return null;
    if (rule.conclusions?.length && (!conclusion || !rule.conclusions.includes(conclusion))) return null;

    const runId = normalized?.run_id != null ? String(normalized.run_id) : (run.id != null ? String(run.id) : '');
    return {
      matched: true,
      ref: runId ? `workflow_run:${runId}` : 'workflow_run',
      trigger: {
        kind: 'webhook',
        event: 'workflow_run',
        action: action || null,
        run_id: normalized?.run_id ?? run.id ?? null,
        workflow: wfName || wfPath || null,
        workflow_path: wfPath || null,
        branch: branch || null,
        conclusion: conclusion || null,
        sha: normalized?.head_sha ?? (typeof run.head_sha === 'string' ? run.head_sha : null),
      },
    };
  }

  if (event === 'release') {
    if (rule.action && action !== rule.action) return null;
    const rel = payload.release && typeof payload.release === 'object' ? payload.release : null;
    if (!rel) return null;
    const branch = normalized ? (normalized.branch ?? '') : String(rel.target_commitish || '');
    if (rule.branch && !matchesBranchPattern(branch, rule.branch)) return null;
    const tag = typeof rel.tag_name === 'string' ? rel.tag_name : '';
    return {
      matched: true,
      ref: tag ? `release:${tag}` : (rel.id != null ? `release:${rel.id}` : 'release'),
      trigger: {
        kind: 'webhook',
        event: 'release',
        action: action || null,
        tag: tag || null,
        branch: branch || null,
      },
    };
  }

  if (event === 'push') {
    if (payload.deleted === true) return null;
    const ref = typeof payload.ref === 'string' ? payload.ref : '';
    if (!ref.startsWith('refs/heads/')) return null;
    const branch = normalized?.branch ?? ref.slice('refs/heads/'.length);
    if (rule.branch && !matchesBranchPattern(branch, rule.branch)) return null;
    const changedFiles = normalized ? normalized.changed_files : collectPushChangedFiles(payload);
    if (rule.paths?.length) {
      const hitPath = changedFiles.some(file => rule.paths!.some(pat => matchesPathPattern(file, pat)));
      if (!hitPath) return null;
    }
    const sha = normalized?.head_sha ?? (typeof payload.after === 'string' ? payload.after : '');
    return {
      matched: true,
      ref: sha ? `push:${sha.slice(0, 12)}` : `push:${branch}`,
      trigger: {
        kind: 'webhook',
        event: 'push',
        branch,
        sha: sha || null,
        ...(changedFiles.length ? { changed_files: [...changedFiles.slice(0, 100)] } : {}),
      },
    };
  }

  return null;
}

/**
 * Pure check of whether an extension's `triggers_json` contains at least one webhook rule matching `(event, payload)`.
 * Shared with Phase A webhook admission (`shouldEnqueueWebhook`) so unregistered/registered repositories do not
 * enqueue intermediate `workflow_run` deliveries (e.g. `requested`/`in_progress`) unless an enabled extension
 * actually subscribes to that action and filter.
 */
export function extensionTriggersMatchWebhook(
  rawTriggers: unknown,
  event: string,
  payload: Record<string, any>,
): boolean {
  let parsed: { webhooks?: unknown } | null = null;
  if (rawTriggers && typeof rawTriggers === 'object' && !Array.isArray(rawTriggers)) {
    parsed = rawTriggers as { webhooks?: unknown };
  } else if (typeof rawTriggers === 'string' && rawTriggers.trim()) {
    try {
      const value = JSON.parse(rawTriggers);
      if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value;
    } catch {
      return false;
    }
  }
  if (!parsed || !Array.isArray(parsed.webhooks) || !parsed.webhooks.length) return false;
  for (const rule of parsed.webhooks) {
    if (!rule || typeof rule !== 'object') continue;
    if (matchExtensionWebhookRule(rule as BoardExtensionWebhookRule, event, payload) !== null) return true;
  }
  return false;
}

/**
 * Matches a verified GitHub webhook delivery against enabled public-board extensions of the repository,
 * queuing coalesced pending triggers while respecting each extension's cooldown window. A retried delivery
 * coalesces into the same pending trigger.
 */
export async function boardExtensionWebhook(
  store: Store,
  accountId: string,
  event: string,
  payload: Record<string, any>,
  options: { now?: number; normalized?: NormalizedWebhookContext | null } = {},
): Promise<string[]> {
  if (!independentBoardOrigin(store)) return [];
  if (event !== 'workflow_run' && event !== 'release' && event !== 'push') return [];
  const repo = payload.repository;
  if (!repo) return [];
  const repositoryId = String(repo.id || '');
  if (!repositoryId) return [];
  // Every delivery comes here: the repository's tabs (an index read) first, its publication only when one listens.
  const extensions = (await listBoardExtensions(store, repositoryId)).filter(ext => ext.enabled && ext.triggers.webhooks.length);
  if (!extensions.length) return [];
  const isPublished = (await publishedRepositories(store, repositoryId)).some(
    row => String(row.account_id) === accountId && String(row.repository_id) === repositoryId,
  );
  if (!isPublished) return [];

  const nowMs = resolveBoardNow(store, options.now);
  const matchedIds: string[] = [];
  const pending: { id: string; payload: string; eligibleAt: number }[] = [];

  for (const ext of extensions) {
    if (!ext.enabled || !ext.triggers.webhooks.length) continue;
    let hit: ExtensionWebhookMatch | null = null;
    for (const rule of ext.triggers.webhooks) {
      hit = matchExtensionWebhookRule(rule, event, payload, options.normalized);
      if (hit) break;
    }
    if (!hit) continue;

    const cooldownUntil = ext.last_collected_at && ext.triggers.cooldown_ms > 0
      ? ext.last_collected_at + ext.triggers.cooldown_ms
      : 0;
    const eligibleAt = Math.max(nowMs, cooldownUntil);
    const pendingPayload = JSON.stringify({
      triggerKind: 'webhook',
      triggerRef: hit.ref,
      triggerContext: hit.trigger,
    });
    pending.push({ id: ext.id, payload: pendingPayload, eligibleAt });
    matchedIds.push(ext.id);
  }
  if (pending.length) await store.pg.transaction(async sql => {
    for (const item of pending) await sql`UPDATE public_board_extensions
          SET pending_trigger_json=${item.payload},
              pending_trigger_at=CASE
                WHEN pending_trigger_at IS NOT NULL AND pending_trigger_at < ${item.eligibleAt} THEN pending_trigger_at
                ELSE ${item.eligibleAt}::bigint
              END
        WHERE id=${item.id} AND enabled=1`;
  });
  return matchedIds;
}

/**
 * Advances due Cron schedules (with misfire policy `skip` — never replaying missed historical ticks)
 * and atomically claims eligible pending triggers up to per-repository concurrency limits.
 */
export async function claimDueExtensionTriggers(
  store: Store,
  nowMs: number,
  options: {
    activeExtensionIds?: ReadonlySet<string>;
    activeCountsByRepo?: ReadonlyMap<string, number>;
    maxPerRepo?: number;
  } = {},
): Promise<ClaimedExtensionTrigger[]> {
  if (!independentBoardOrigin(store)) return [];
  // Skip the multi-table publishedRepositories/executionDenials lookup and transaction when no extension is due.
  const [hasDue] = await store.pg.sql<{ due: boolean }[]>`SELECT EXISTS(
    SELECT 1 FROM public_board_extensions
    WHERE enabled=1 AND (
      (next_scheduled_at IS NOT NULL AND next_scheduled_at <= ${nowMs})
      OR (pending_trigger_at IS NOT NULL AND pending_trigger_at <= ${nowMs})
    )
  ) AS due`;
  if (!hasDue?.due) return [];
  const activeExtIds = options.activeExtensionIds ?? new Set<string>();
  const activeCounts = new Map<string, number>(options.activeCountsByRepo ?? []);
  const maxPerRepo = Math.max(1, options.maxPerRepo ?? 2);
  const publishedRepoIds = new Set((await publishedRepositories(store)).map(row => String(row.repository_id)));

  return store.pg.transaction(async sql => {
    // 1. Advance due Cron schedules with skip misfire semantics. Rows another claim holds are its to advance.
    const dueSchedules = oldRows(await sql`SELECT * FROM public_board_extensions
        WHERE enabled=1 AND next_scheduled_at IS NOT NULL AND next_scheduled_at <= ${nowMs} FOR UPDATE SKIP LOCKED`);
    for (const row of dueSchedules) {
      const ext = projectExtensionRow(row);
      const scheduledAt = Number(row.next_scheduled_at);
      const nextAt = computeNextScheduledAt(ext.enabled, ext.triggers, nowMs);
      if (publishedRepoIds.has(ext.repository_id) && ext.triggers.schedule) {
        const cooldownUntil = ext.last_collected_at && ext.triggers.cooldown_ms > 0
          ? ext.last_collected_at + ext.triggers.cooldown_ms
          : 0;
        const eligibleAt = Math.max(nowMs, cooldownUntil);
        const pendingPayload = JSON.stringify({
          triggerKind: 'schedule',
          triggerRef: `schedule:${new Date(scheduledAt).toISOString()}`,
          triggerContext: {
            kind: 'schedule',
            scheduled_at: new Date(scheduledAt).toISOString(),
            cron: ext.triggers.schedule.cron,
            timezone: ext.triggers.schedule.timezone,
          },
        });
        await sql`UPDATE public_board_extensions
              SET next_scheduled_at=${nextAt},
                  pending_trigger_json=COALESCE(pending_trigger_json, ${pendingPayload}),
                  pending_trigger_at=CASE
                    WHEN pending_trigger_at IS NOT NULL AND pending_trigger_at < ${eligibleAt} THEN pending_trigger_at
                    ELSE ${eligibleAt}::bigint
                  END
            WHERE id=${ext.id} AND enabled=1`;
      } else {
        await sql`UPDATE public_board_extensions SET next_scheduled_at=${nextAt} WHERE id=${ext.id}`;
      }
    }

    // 2. Claim eligible pending triggers respecting single-flight and per-repo concurrency caps.
    const duePending = oldRows(await sql`SELECT * FROM public_board_extensions
        WHERE enabled=1 AND pending_trigger_at IS NOT NULL AND pending_trigger_at <= ${nowMs}
        ORDER BY pending_trigger_at ASC, sort_order ASC, slug ASC FOR UPDATE SKIP LOCKED`);
    const claimed: ClaimedExtensionTrigger[] = [];
    for (const row of duePending) {
      const ext = projectExtensionRow(row);
      if (!publishedRepoIds.has(ext.repository_id)) {
        await sql`UPDATE public_board_extensions SET pending_trigger_json=NULL, pending_trigger_at=NULL WHERE id=${ext.id}`;
        continue;
      }
      if (activeExtIds.has(ext.id)) continue;
      const repoCount = activeCounts.get(ext.repository_id) ?? 0;
      if (repoCount >= maxPerRepo) continue;

      let triggerKind: 'webhook' | 'schedule' | 'oidc_ingest' | 'task_board_data' = 'schedule';
      let triggerRef: string | null = null;
      let triggerContext: Record<string, unknown> = { kind: 'schedule' };
      try {
        const parsed = JSON.parse(String(row.pending_trigger_json || '{}'));
        if (parsed && typeof parsed === 'object') {
          if (
            parsed.triggerKind === 'webhook'
            || parsed.triggerKind === 'schedule'
            || parsed.triggerKind === 'oidc_ingest'
            || parsed.triggerKind === 'task_board_data'
          ) {
            triggerKind = parsed.triggerKind;
          }
          if (typeof parsed.triggerRef === 'string') triggerRef = parsed.triggerRef;
          if (parsed.triggerContext && typeof parsed.triggerContext === 'object' && !Array.isArray(parsed.triggerContext)) {
            triggerContext = parsed.triggerContext as Record<string, unknown>;
          }
        }
      } catch { /* fall back to default */ }

      const updated = await sql`UPDATE public_board_extensions
            SET pending_trigger_json=NULL, pending_trigger_at=NULL
          WHERE id=${ext.id} AND pending_trigger_at IS NOT NULL`;
      if (!updated.count) continue;

      activeCounts.set(ext.repository_id, repoCount + 1);
      claimed.push({ extension: ext, triggerKind, triggerRef, triggerContext });
    }
    return claimed;
  });
}
