import type { Row, Store } from '../storage/database.js';
import type { EventInput } from '../dispatch/store.js';
import { readPolicy } from '../projects/repo/configuration.js';

/** How many deferred automatic PR repairs one resume tick may release. */
export const STEWARD_RESUME_BATCH = 3;
/** Automatic bot-PR maintenance events that wait while the default branch is red. */
export const STEWARD_DEFERRED_EVENT_TYPES: ReadonlySet<string> = new Set([
  'pull_request.checks_failed',
  'pull_request.conflicted',
  'pull_request.patrol',
]);

const HEX40 = /^[a-f0-9]{40}$/i;
const RED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure', 'action_required', 'error']);
const GREEN_CONCLUSIONS = new Set(['success']);

function normSha(value: unknown): string | null {
  return typeof value === 'string' && HEX40.test(value) ? value.toLowerCase() : null;
}

/** Bounds a webhook-derived check name before it is stored in keys and reasons. */
function cleanCheckKey(value: string): string {
  const cleaned = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 160);
  return cleaned || 'unknown';
}

export function stewardDefaultBranch(policy: Row | undefined | null): string {
  return String(policy?.base_branch || '').trim() || 'main';
}

export interface StewardBranchEvent {
  branch: string;
  headSha: string;
  kind: 'push' | 'check';
  checkKey?: string;
  checkStatus?: 'green' | 'red';
  conclusion?: string;
}

/** Classifies a GitHub webhook that reports default-branch CI health or a new default-branch head. */
export function parseStewardDefaultBranchEvent(event: string, payload: unknown, defaultBranch: string): StewardBranchEvent | null {
  const p = payload as any;
  if (!p || typeof p !== 'object' || !defaultBranch) return null;
  if (event === 'push') {
    if (p.deleted === true || typeof p.ref !== 'string' || !p.ref.startsWith('refs/heads/')) return null;
    const branch = p.ref.slice('refs/heads/'.length);
    if (branch !== defaultBranch) return null;
    const headSha = normSha(p.after);
    return headSha ? { branch, headSha, kind: 'push' } : null;
  }

  let branch = '';
  let sha: string | null = null;
  let status = '';
  let conclusion = '';
  let checkKey = '';
  if (event === 'workflow_run') {
    const wf = p.workflow_run;
    if (!wf || typeof wf !== 'object') return null;
    branch = String(wf.head_branch || '');
    sha = normSha(wf.head_sha);
    status = String(wf.status || '');
    conclusion = String(wf.conclusion || '').toLowerCase();
    checkKey = `workflow:${wf.workflow_id ?? wf.name ?? wf.id ?? sha}`;
    if (status !== 'completed') return null;
  } else if (event === 'check_suite') {
    const cs = p.check_suite;
    if (!cs || typeof cs !== 'object') return null;
    branch = String(cs.head_branch || '');
    sha = normSha(cs.head_sha);
    status = String(cs.status || '');
    conclusion = String(cs.conclusion || '').toLowerCase();
    checkKey = `suite:${cs.app?.slug ?? cs.app?.id ?? 'default'}`;
    if (status !== 'completed') return null;
  } else if (event === 'check_run') {
    const cr = p.check_run;
    if (!cr || typeof cr !== 'object') return null;
    branch = String(cr.head_branch ?? cr.check_suite?.head_branch ?? '');
    sha = normSha(cr.head_sha ?? cr.check_suite?.head_sha);
    status = String(cr.status || '');
    conclusion = String(cr.conclusion || '').toLowerCase();
    checkKey = `check:${cr.name ?? cr.app?.slug ?? cr.check_suite?.app?.slug ?? 'default'}`;
    if (status !== 'completed') return null;
  } else if (event === 'status') {
    const branches = Array.isArray(p.branches) ? p.branches : [];
    if (!branches.some((b: any) => b?.name === defaultBranch)) return null;
    branch = defaultBranch;
    sha = normSha(p.sha);
    checkKey = `status:${String(p.context || 'default')}`;
    conclusion = String(p.state || '').toLowerCase() === 'success' ? 'success'
      : ['failure', 'error'].includes(String(p.state || '').toLowerCase()) ? 'failure' : '';
    if (!conclusion) return null;
  } else return null;

  if (branch !== defaultBranch || !sha) return null;
  const checkStatus = GREEN_CONCLUSIONS.has(conclusion) ? 'green' : RED_CONCLUSIONS.has(conclusion) ? 'red' : null;
  if (!checkStatus) return null;
  return { branch, headSha: sha, kind: 'check', checkKey: cleanCheckKey(checkKey), checkStatus, conclusion };
}

export interface StewardHealthUpdate {
  branch: string;
  headSha: string;
  status: 'pending' | 'green' | 'red';
  paused: boolean;
  changed: boolean;
  resumed: boolean;
  reason?: string;
  ignored?: 'stale_head';
}

/**
 * Applies one default-branch health observation to the persisted steward state. A red check pauses automatic PR repair
 * events for the repository; a green check resumes only when no other red check remains on the same head. A push moves
 * the head to pending and keeps the pause until that head is verified green.
 */
export async function recordStewardDefaultBranchEvent(
  store: Store,
  repositoryId: string,
  event: string,
  payload: unknown,
  options: { policy?: Row | null; nowMs?: number } = {},
): Promise<StewardHealthUpdate | null> {
  const policy = options.policy ?? await readPolicy(store, repositoryId);
  if (!policy?.enabled || !Number(policy.steward_enabled)) return null;
  const branch = stewardDefaultBranch(policy);
  const parsed = parseStewardDefaultBranchEvent(event, payload, branch);
  if (!parsed) return null;
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return store.pg.transaction(async sql => {
    let [existing] = await sql`SELECT * FROM steward_branch_health
      WHERE repository_id=${repositoryId} AND branch=${branch} FOR UPDATE`;
    if (!existing) {
      // Two parallel CI shards can arrive before the branch health row exists; serialize first-row
      // creation with a scoped advisory lock so neither shard hits 23505 or misses a peer push/check.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'steward_branch_health:' + repositoryId + ':' + branch}, 0))`;
      [existing] = await sql`SELECT * FROM steward_branch_health
        WHERE repository_id=${repositoryId} AND branch=${branch} FOR UPDATE`;
    }
    if (parsed.kind === 'push') {
      const paused = existing ? Number(existing.paused) === 1 : false;
      const pausedAt = paused && existing?.paused_at ? existing.paused_at : null;
      // While paused, the checks that were red stay required on the new head so a single unrelated green check cannot resume.
      const required = paused && Array.isArray(existing?.required_checks) ? existing.required_checks.map(String) : [];
      const reason = `default_branch_push:${parsed.headSha.slice(0, 12)}`;
      await sql`DELETE FROM steward_check_states
        WHERE repository_id=${repositoryId} AND branch=${branch} AND head_sha<>${parsed.headSha}`;
      await sql`INSERT INTO steward_branch_health
        (repository_id,branch,head_sha,status,paused,paused_at,resumed_at,reason,required_checks,updated_at)
        VALUES (${repositoryId},${branch},${parsed.headSha},'pending',${paused ? 1 : 0},${pausedAt},${existing?.resumed_at ?? null},${reason},${required}::text[],${nowIso})
        ON CONFLICT (repository_id,branch) DO UPDATE SET
          head_sha=EXCLUDED.head_sha,status='pending',paused=EXCLUDED.paused,paused_at=EXCLUDED.paused_at,
          reason=EXCLUDED.reason,required_checks=EXCLUDED.required_checks,updated_at=EXCLUDED.updated_at`;
      return { branch, headSha: parsed.headSha, status: 'pending', paused, changed: true, resumed: false, reason };
    }

    if (!existing) {
      const inserted = await sql`INSERT INTO steward_branch_health
        (repository_id,branch,head_sha,status,paused,paused_at,resumed_at,reason,updated_at)
        VALUES (${repositoryId},${branch},${parsed.headSha},'pending',0,NULL,NULL,'default_branch_check_pending',${nowIso})
        ON CONFLICT (repository_id,branch) DO NOTHING
        RETURNING *`;
      if (!inserted.length) {
        [existing] = await sql`SELECT * FROM steward_branch_health
          WHERE repository_id=${repositoryId} AND branch=${branch} FOR UPDATE`;
      }
    }
    const currentHead = existing?.head_sha ? String(existing.head_sha) : null;
    if (currentHead && currentHead !== parsed.headSha) {
      return { branch, headSha: parsed.headSha, status: existing ? String(existing.status) as StewardHealthUpdate['status'] : 'pending',
        paused: existing ? Number(existing.paused) === 1 : false, changed: false, resumed: false, ignored: 'stale_head' };
    }
    const pausedBefore = existing ? Number(existing.paused) === 1 : false;
    await sql`INSERT INTO steward_check_states (repository_id,branch,head_sha,check_key,status,updated_at)
      VALUES (${repositoryId},${branch},${parsed.headSha},${parsed.checkKey!},${parsed.checkStatus!},${nowIso})
      ON CONFLICT (repository_id,branch,head_sha,check_key) DO UPDATE SET status=EXCLUDED.status,updated_at=EXCLUDED.updated_at`;
    const [redRow] = await sql`SELECT count(*)::int AS n FROM steward_check_states
      WHERE repository_id=${repositoryId} AND branch=${branch} AND head_sha=${parsed.headSha} AND status='red'`;
    const redCount = Number(redRow?.n || 0);

    if (parsed.checkStatus === 'red') {
      const reason = `default_branch_ci_red:${parsed.checkKey}`;
      const pausedAt = pausedBefore && existing?.paused_at ? existing.paused_at : nowIso;
      const prior = Array.isArray(existing?.required_checks) ? existing.required_checks.map(String) : [];
      const required = prior.includes(parsed.checkKey!) ? prior : [...prior, parsed.checkKey!];
      await sql`UPDATE steward_branch_health SET status='red',paused=1,paused_at=${pausedAt},reason=${reason},
        required_checks=${required}::text[],updated_at=${nowIso}
        WHERE repository_id=${repositoryId} AND branch=${branch}`;
      return { branch, headSha: parsed.headSha, status: 'red', paused: true, changed: !pausedBefore, resumed: false, reason };
    }
    if (redCount > 0) {
      const reason = `default_branch_ci_red_remaining:${redCount}`;
      await sql`UPDATE steward_branch_health SET status='red',paused=1,paused_at=coalesce(paused_at,${nowIso}),reason=${reason},updated_at=${nowIso}
        WHERE repository_id=${repositoryId} AND branch=${branch}`;
      return { branch, headSha: parsed.headSha, status: 'red', paused: true, changed: false, resumed: false, reason };
    }
    const required = Array.isArray(existing?.required_checks) ? existing.required_checks.map(String) : [];
    if (required.length) {
      const [doneRow] = await sql`SELECT count(*)::int AS n FROM steward_check_states
        WHERE repository_id=${repositoryId} AND branch=${branch} AND head_sha=${parsed.headSha}
          AND status='green' AND check_key=ANY(${required}::text[])`;
      const missing = required.length - Number(doneRow?.n || 0);
      if (missing > 0) {
        const reason = `default_branch_ci_waiting:${missing}`;
        await sql`UPDATE steward_branch_health SET status='pending',paused=1,paused_at=coalesce(paused_at,${nowIso}),reason=${reason},updated_at=${nowIso}
          WHERE repository_id=${repositoryId} AND branch=${branch}`;
        return { branch, headSha: parsed.headSha, status: 'pending', paused: true, changed: false, resumed: false, reason };
      }
    }
    const reason = 'default_branch_ci_green';
    await sql`UPDATE steward_branch_health SET status='green',paused=0,resumed_at=${nowIso},reason=${reason},
      required_checks='{}'::text[],updated_at=${nowIso}
      WHERE repository_id=${repositoryId} AND branch=${branch}`;
    return { branch, headSha: parsed.headSha, status: 'green', paused: false, changed: !pausedBefore && existing?.status !== 'green', resumed: pausedBefore, reason };
  });
}

export interface StewardPauseState {
  enabled: boolean;
  branch: string;
  paused: boolean;
  status: string;
  headSha: string | null;
}

/** Reads whether the project enabled the steward and whether its default branch is currently paused. */
export async function stewardPauseState(store: Store, repositoryId: string, policy?: Row | null): Promise<StewardPauseState> {
  const current = policy ?? await readPolicy(store, repositoryId);
  const branch = stewardDefaultBranch(current);
  if (!current?.enabled || !Number(current.steward_enabled)) {
    return { enabled: false, branch, paused: false, status: 'disabled', headSha: null };
  }
  const [row] = await store.pg.sql`SELECT status,paused,head_sha FROM steward_branch_health
    WHERE repository_id=${repositoryId} AND branch=${branch}`;
  return {
    enabled: true,
    branch,
    paused: !!row && Number(row.paused) === 1,
    status: row ? String(row.status) : 'unknown',
    headSha: row?.head_sha ? String(row.head_sha) : null,
  };
}

/** Whether this automatic PR maintenance event must wait while the default branch is red. */
export async function shouldDeferStewardEvent(
  store: Store,
  repositoryId: string,
  input: Pick<EventInput, 'type'>,
  policy?: Row | null,
): Promise<boolean> {
  if (!STEWARD_DEFERRED_EVENT_TYPES.has(input.type)) return false;
  const state = await stewardPauseState(store, repositoryId, policy);
  return state.enabled && state.paused;
}

/** Deterministic resume ordering key; approval-first ordering needs stored review facts and is a later slice. */
export function stewardEventPriority(_input: Pick<EventInput, 'facts'>): number {
  return 0;
}

export async function deferStewardEvent(store: Store, input: EventInput, nowMs = Date.now()): Promise<boolean> {
  const [row] = await store.pg.sql`INSERT INTO steward_pending_events
    (repository_id,event_key,event_type,object_number,priority,event,deferred_at)
    VALUES (${input.repositoryId},${input.key},${input.type},${input.object?.number ?? null},${stewardEventPriority(input)},
      ${JSON.stringify(input)}::text::jsonb,${new Date(nowMs).toISOString()})
    ON CONFLICT (repository_id,event_key) DO NOTHING RETURNING event_key`;
  return !!row;
}

export interface StewardReleaseOptions {
  policy?: Row | null;
  nowMs?: number;
  batch?: number;
}

/**
 * Replays deferred automatic PR maintenance events once the default branch is no longer paused. Replays are claimed by
 * deleting them from the queue in one transaction, so concurrent resume ticks never deliver the same event twice.
 * Ordering is deterministic: priority DESC, deferred_at ASC, event_key ASC. A failed delivery is deferred again.
 */
export async function releaseStewardPendingEvents(
  store: Store,
  repositoryId: string,
  deliver: (input: EventInput) => Promise<number>,
  options: StewardReleaseOptions = {},
): Promise<number> {
  const state = await stewardPauseState(store, repositoryId, options.policy);
  if (!state.enabled || state.paused) return 0;
  const limit = Math.max(1, Math.min(STEWARD_RESUME_BATCH, Math.trunc(options.batch ?? STEWARD_RESUME_BATCH)));
  const claimed = await store.pg.transaction(async sql => {
    return await sql`DELETE FROM steward_pending_events p
      USING (
        SELECT event_key FROM steward_pending_events
        WHERE repository_id=${repositoryId}
        ORDER BY priority DESC, deferred_at ASC, event_key ASC
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      ) picked
      WHERE p.repository_id=${repositoryId} AND p.event_key=picked.event_key
      RETURNING p.event_key,p.priority,p.deferred_at,p.event`;
  }) as Row[];
  if (!claimed.length) return 0;
  const ordered = [...claimed].sort((a, b) => {
    const priority = Number(b.priority || 0) - Number(a.priority || 0);
    if (priority) return priority;
    const at = new Date(a.deferred_at).getTime() - new Date(b.deferred_at).getTime();
    if (at) return at;
    return String(a.event_key).localeCompare(String(b.event_key));
  });
  let released = 0;
  let failure: unknown = null;
  for (const row of ordered) {
    let input: EventInput;
    try {
      input = typeof row.event === 'string' ? JSON.parse(row.event) : row.event;
    } catch {
      continue;
    }
    try {
      await deliver(input);
      released++;
    } catch (error) {
      failure ??= error;
      await deferStewardEvent(store, input, options.nowMs ?? Date.now()).catch(() => {});
    }
  }
  if (failure) throw failure;
  return released;
}

/** Drains a batch of deferred steward events for every opted-in project whose default branch is currently healthy. */
export async function drainStewardPendingEvents(
  store: Store,
  deliver: (input: EventInput) => Promise<number>,
  options: StewardReleaseOptions = {},
): Promise<number> {
  const repos = await store.pg.sql`SELECT p.repository_id FROM policies p
    JOIN steward_branch_health h ON h.repository_id=p.repository_id
      AND h.branch=coalesce(nullif(trim(p.base_branch),''),'main')
    WHERE p.enabled=1 AND p.steward_enabled=1 AND h.paused=0
      AND EXISTS (SELECT 1 FROM steward_pending_events e WHERE e.repository_id=p.repository_id)
    ORDER BY p.repository_id`;
  let released = 0;
  for (const row of repos) {
    const repositoryId = String(row.repository_id);
    const policy = await readPolicy(store, repositoryId);
    released += await releaseStewardPendingEvents(store, repositoryId, deliver, { ...options, policy });
  }
  return released;
}
