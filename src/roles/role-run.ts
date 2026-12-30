import { withConversationTurn } from './repo/conversations.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Store, Row } from '../storage/database.js';
import { TaskError, stop, executionBaseline } from '../agent/common.js';
import { traceEvent, traceClean } from '../tasks/trace.js';
import { roleRunProtocol, validateRunContext, validateEvent, validateCandidateRef, assertSecretFree, contentHash, protocolRecovery,
  type Budget, type CandidateRef, type CapabilityName, type HarnessCapabilities, type RecoveryMode, type RunContext, type RunEvent } from './protocol.js';
import type { RoleSnapshot } from './definition.js';
import { roleCapacity } from './board.js';
import { historyData, resolvedTaskCandidate } from '../storage/payloads.js';
import { oldRow, oldRows } from '../tasks/repo/shape.js';
import { guardChanged } from '../tasks/guard-state.js';
import { maintenancePaused } from '../maintenance/safe-shutdown.js';
/**
 * Control-plane side of the RoleRun protocol. The rows it adds hang off the existing task_runs (one row per execution
 * attempt), role_instances and role_assignments; nothing here queues or completes tasks.
 *   role_run_leases   the current lease of each assignment scope: which run holds it under which epoch
 *   role_run_tokens   short-lived capability tokens (only their hash) bound to tenant, project, task, run and epoch
 *   role_run_events   sequence index of the normalized event stream; event bodies live in task_history
 * All three live in PostgreSQL (db/migrations/control/0007_tasks.sql) with task_runs; none has a SQLite copy.
 */
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
/** Sets columns of a run (`task_runs` in PostgreSQL). */
export async function updateRun(s: Store, runId: string, set: Record<string, string | number | null>) {
  const sql = s.pg.sql;
  await sql`UPDATE task_runs SET ${sql(set)} WHERE id = ${runId}`;
}
/**
 * Records that synchronous callbacks ask for (a harness event, a refused tool, a usage report), written one after another
 * in the order asked and outside any transaction of the caller. `flush` waits for those asked so far and throws the first
 * that failed; `settle` only waits.
 */
export function callbackWrites(s: Store) {
  let tail: Promise<void> = Promise.resolve(), failure: { error: unknown } | null = null;
  return {
    write(work: () => Promise<unknown>): void { tail = tail.then(() => s.pg.outside(work)).then(() => {}, (error: unknown) => { failure ??= { error }; }); },
    async flush(): Promise<void> { await tail; if (failure) { const { error } = failure; failure = null; throw error; } },
    async settle(): Promise<void> { await tail; },
  };
}
export type CallbackWrites = ReturnType<typeof callbackWrites>;

// ---------------------------------------------------------------- leases
/**
 * The scheduler's lease for one assignment scope. Only control-plane code that starts a run calls this; adapters, workers
 * and tools never choose an epoch. Epochs increase per task, so a run, its tokens, events and checkpoints are told apart
 * even across scopes. Taking a scope over revokes the previous run's tokens; its later results are stale. claim is the
 * task claim the caller executes under (an engine execution); a run outside the task claim passes null and is not ended
 * by the task being claimed again.
 */
export async function allocateLease(s: Store, taskId: string, scope: string, runId: string, claim: string | null = null) {
  return s.pg.transaction(async sql => {
    // Epochs are numbered per task: allocations for one task take turns, so two runs never draw the same epoch.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'role_run_lease:' + taskId}, 0))`;
    const [last] = await sql`SELECT greatest(coalesce((SELECT max(lease_epoch) FROM task_runs WHERE task_id = ${taskId}), 0),
      coalesce((SELECT max(epoch) FROM role_run_leases WHERE task_id = ${taskId}), 0)) AS n`;
    const epoch = Number(last!.n) + 1;
    const [previous] = await sql`SELECT run_id, epoch FROM role_run_leases WHERE scope = ${scope} FOR UPDATE`;
    await sql`INSERT INTO role_run_leases (scope, task_id, epoch, run_id, claim_token, updated_at) VALUES (${scope}, ${taskId}, ${epoch}, ${runId}, ${claim}, now())
      ON CONFLICT (scope) DO UPDATE SET epoch = excluded.epoch, run_id = excluded.run_id, claim_token = excluded.claim_token, updated_at = excluded.updated_at`;
    await updateRun(s, runId, { lease_scope: scope, lease_epoch: epoch });
    if (previous && previous.run_id !== runId) await revokeRunTokens(s, String(previous.run_id), 'lease_taken_over');
    await guardChanged(s, [taskId]);
    return { epoch, previous_run_id: previous?.run_id as string | undefined, previous_epoch: previous?.epoch as number | undefined };
  });
}
/**
 * A run holds its lease while it is the scope's current run under that epoch and the task claim it was started under stands.
 * With `lock`, in the caller's transaction, the lease and the claim stay as read until it commits: a write that the check
 * allowed cannot follow a takeover.
 */
export async function leaseCurrent(s: Store, runId: string, epoch: number, lock = false): Promise<boolean> {
  const sql = s.pg.sql, share = lock ? sql`FOR SHARE` : sql``;
  const [run] = await sql`SELECT task_id, lease_scope, lease_epoch FROM task_runs WHERE id = ${runId}`;
  if (!run || run.lease_epoch !== epoch || !run.lease_scope) return false;
  const [lease] = await sql`SELECT run_id, epoch, claim_token FROM role_run_leases WHERE scope = ${run.lease_scope} ${share}`;
  if (!lease || lease.run_id !== runId || lease.epoch !== epoch) return false;
  if (lease.claim_token === null) return true;
  const [task] = await sql`SELECT claim_token FROM tasks WHERE id = ${run.task_id} ${share}`;
  return task?.claim_token === lease.claim_token;
}
export async function assertLease(s: Store, runId: string, epoch: number, lock = false) {
  if (!await leaseCurrent(s, runId, epoch, lock)) stop('lease_epoch_stale', 'cancelled', `运行 ${runId} 的占用 epoch ${epoch} 已被接管或撤销，结果不再被接受。`);
}

// ---------------------------------------------------------------- capability tokens
export interface RunBinding { tenant_id: string; project_id: string; task_id: string; run_id: string; lease_epoch: number; role?: string }
const tokenPattern = /^rrt_([A-Za-z0-9_-]{12})\.([A-Za-z0-9_-]{43})$/;
/** Issues a token for one run. Only its hash is stored; the value goes to the adapter and into the run's redactor. */
export async function issueRunToken(s: Store, binding: RunBinding, capabilities: string[], ttlMs = 15 * 60_000, at = Date.now()) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > 60 * 60_000) throw new TaskError('run_token_ttl_invalid', 'failed');
  const id = randomBytes(9).toString('base64url'), secret = randomBytes(32).toString('base64url');
  await s.pg.sql`INSERT INTO role_run_tokens (id, token_hash, tenant_id, project_id, task_id, run_id, lease_epoch, role, capabilities, issued_at, expires_at)
    VALUES (${id}, ${digest(secret)}, ${binding.tenant_id}, ${binding.project_id}, ${binding.task_id}, ${binding.run_id}, ${binding.lease_epoch}, ${binding.role ?? null},
      ${JSON.stringify([...new Set(capabilities)].sort())}::text::jsonb, ${new Date(at)}, ${new Date(at + ttlMs)})`;
  return { token: `rrt_${id}.${secret}`, id, expires_at: at + ttlMs };
}
// A process that starts finds the runs an earlier one left behind ended (interruptRuns); their tokens must not outlive them.
// The first verification of a process revokes them, before it accepts any token.
const stoppedRunTokens = new WeakMap<Store, Promise<unknown>>();
export function revokeStoppedRunTokens(s: Store): Promise<unknown> {
  let revoked = stoppedRunTokens.get(s);
  if (!revoked) {
    stoppedRunTokens.set(s, revoked = s.pg.independentSql`UPDATE role_run_tokens t SET revoked_at = now(), revoke_reason = 'run_not_running'
      WHERE revoked_at IS NULL AND NOT EXISTS (SELECT 1 FROM task_runs r WHERE r.id = t.run_id AND r.status = 'running')`.execute());
    // A failed attempt is made again by the next verification.
    revoked.catch(() => { if (stoppedRunTokens.get(s) === revoked) stoppedRunTokens.delete(s); });
  }
  return revoked;
}
/** Throws a TaskError whose code names the refusal: invalid, expired, revoked, another scope, a stale lease or a missing capability. */
export async function verifyRunToken(s: Store, token: unknown, expect: Partial<RunBinding>, capability?: string, at = Date.now()) {
  const deny = (code: string): never => { throw new TaskError(code, 'failed'); };
  const match = tokenPattern.exec(typeof token === 'string' ? token : '');
  if (!match) return deny('run_token_invalid');
  await revokeStoppedRunTokens(s);
  const [found] = await s.pg.sql`SELECT * FROM role_run_tokens WHERE id = ${match[1]!}`, row = found ? oldRow(found) : undefined;
  if (!row || !timingSafeEqual(Buffer.from(String(row.token_hash), 'hex'), Buffer.from(digest(match[2]!), 'hex'))) return deny('run_token_invalid');
  if (row.revoked_at !== null) deny('run_token_revoked');
  if (Number(row.expires_at) <= at) deny('run_token_expired');
  for (const [key, value] of Object.entries(expect)) if (value !== undefined && String(row[key] ?? '') !== String(value)) deny('run_token_scope_mismatch');
  if (!await leaseCurrent(s, String(row.run_id), Number(row.lease_epoch))) deny('lease_epoch_stale');
  const granted: string[] = JSON.parse(String(row.capabilities));
  if (capability && !granted.includes(capability)) deny('run_token_capability_denied');
  return { id: String(row.id), tenant_id: String(row.tenant_id), project_id: String(row.project_id), task_id: String(row.task_id), run_id: String(row.run_id), lease_epoch: Number(row.lease_epoch), role: row.role !== null && row.role !== undefined ? String(row.role) : null, capabilities: granted, expires_at: Number(row.expires_at) };
}
export type RunTokenBinding = Awaited<ReturnType<typeof verifyRunToken>>;
/**
 * Sliding expiry: a token stays valid only while its run keeps passing control-plane guards.
 * Revocation and expiry are checked on every call; the database row is rewritten only once at least
 * minExtendMs of the TTL window has elapsed (default: 30 s, bounded to half of ttlMs for short TTLs).
 */
export async function touchRunToken(s: Store, id: string, ttlMs = 15 * 60_000, at = Date.now(), minExtendMs = Math.min(30_000, Math.floor(ttlMs / 2))) {
  const [found] = await s.pg.sql`SELECT revoked_at, expires_at FROM role_run_tokens WHERE id = ${id}`, row = found ? oldRow(found) : undefined;
  if (!row || row.revoked_at !== null || Number(row.expires_at) <= at) return false;
  if (at + ttlMs - Number(row.expires_at) < minExtendMs) return true;
  const touched = await s.pg.sql`UPDATE role_run_tokens SET expires_at = greatest(expires_at, ${new Date(at + ttlMs)})
    WHERE id = ${id} AND revoked_at IS NULL AND expires_at > ${new Date(at)} RETURNING task_id`;
  if (touched.length) await guardChanged(s, [String(touched[0]!.task_id)]);
  return touched.count > 0;
}
export async function revokeRunTokens(s: Store, runId: string, reason: string, at = Date.now()) {
  const revoked = await s.pg.sql`UPDATE role_run_tokens SET revoked_at = ${new Date(at)}, revoke_reason = ${reason} WHERE run_id = ${runId} AND revoked_at IS NULL RETURNING task_id`;
  await guardChanged(s, [...new Set(revoked.map(row => String(row.task_id)))]);
  return revoked.count;
}

/** Records the exact CLI binary version selected from /opt/agent-tools for this run (#705). */
export async function recordRunCliVersion(s: Store, runId: string, cliVersion: string) {
  if (typeof cliVersion !== 'string' || !cliVersion.trim() || cliVersion.length > 64) {
    throw new TaskError('role_run_protocol_invalid', 'failed', 'cli_version');
  }
  await updateRun(s, runId, { cli_version: cliVersion.trim() });
}

/** Records the exact CLI binary version selected from /opt/agent-tools for a role conversation turn (#705). */
export async function recordConversationCliVersion(s: Store, turnId: string, harness: string, cliVersion: string) {
  if (typeof cliVersion !== 'string' || !cliVersion.trim() || cliVersion.length > 64) {
    throw new TaskError('role_run_protocol_invalid', 'failed', 'cli_version');
  }
  await withConversationTurn(s,turnId,undefined,async()=>{
    await s.pg.sql`UPDATE role_conversation_turns SET harness=coalesce(harness,${harness}),cli_version=${cliVersion.trim()} WHERE id=${turnId}`;
  });
}

/** Returns CLI versions currently bound to active running task_runs or leased role_conversation_turns so tool pruning never removes an in-use binary (#705). */
export async function activeCliVersions(s: Store, cli?: string): Promise<string[]> {
  const sql=s.pg.sql, harness=cli ? sql`AND harness=${cli}` : sql``, at=Date.now();
  const rows=await sql`SELECT version FROM (
    SELECT cli_version AS version FROM task_runs WHERE status='running' ${harness}
    UNION
    SELECT cli_version AS version FROM role_conversation_turns t JOIN role_conversations c ON c.id=t.conversation_id
      WHERE t.state='running' AND c.lease_until>${at} ${harness}
  ) active WHERE version IS NOT NULL`;
  return rows.map(row=>String(row.version));
}

// ---------------------------------------------------------------- normalized events
/**
 * Appends one event to a run's stream. The control plane numbers its own events; an adapter that numbers its own sends
 * seq, and a repeated seq with the same content is acknowledged as a duplicate. A gap, an older seq, conflicting content,
 * an event after the run's end or under a stale epoch is refused and the refusal itself is recorded.
 */
export async function appendRunEvent(s: Store, input: { run_id: string; lease_epoch: number; seq?: number; type: RunEvent['type']; category: RunEvent['category']; operation_id?: string | null; source_version?: string; data?: Record<string, unknown> }) {
  const [run] = await s.pg.sql`
    SELECT r.task_id, r.harness, r.harness_version, t.repository_id
    FROM task_runs r
    LEFT JOIN tasks t ON t.id = r.task_id
    WHERE r.id = ${input.run_id}`;
  if (!run) return { accepted: false as const, reason: 'role_run_unknown' };
  const taskId = String(run.task_id);
  const repositoryId = run.repository_id != null ? String(run.repository_id) : undefined;
  const traceOpts = repositoryId !== undefined ? { repositoryId, reuseTransaction: true } : { reuseTransaction: true };
  const refuse = async (reason: string) => {
    await traceEvent(
      s,
      taskId,
      'role_run_event_rejected',
      { run_id: input.run_id, seq: input.seq ?? null, lease_epoch: input.lease_epoch, type: input.type, operation_id: input.operation_id ?? null, reason },
      input.run_id,
      'framework',
      [],
      undefined,
      traceOpts,
    );
    return { accepted: false as const, reason };
  };

  // Perform pure in-memory sanitization, protocol validation and content hashing BEFORE entering the
  // locked transaction so CPU work never extends `tasks FOR SHARE` / `role_run_events:<run_id>` hold time.
  // When `input.seq` is omitted, validate with placeholder `1` (the real `last + 1` is always a safe int >= 1).
  const requestedSeq = input.seq !== undefined ? input.seq : null;
  let validated: RunEvent;
  try {
    validated = validateEvent({
      run_id: input.run_id,
      seq: requestedSeq ?? 1,
      lease_epoch: input.lease_epoch,
      type: input.type,
      category: input.category,
      operation_id: input.operation_id ?? null,
      source_version: input.source_version ?? `${run.harness ?? 'unknown'}@${run.harness_version ?? 'unknown'}`,
      data: traceClean(input.data ?? {}),
    });
  } catch (error) {
    return refuse((error as TaskError).detail ?? 'event_invalid');
  }
  const body = contentHash({
    type: validated.type,
    category: validated.category,
    operation_id: validated.operation_id,
    data: validated.data,
  });
  const opId = validated.operation_id;

  return s.pg.transaction(async sql => {
    // Statement 1: acquire locks in strict deadlock-free order (`tasks FOR SHARE` BEFORE `role_run_events:<run_id>`),
    // because collect / stop decisions lock `tasks FOR UPDATE` and then append their own event.
    // `MATERIALIZED` guarantees `tasks FOR SHARE` completes before `pg_advisory_xact_lock` is requested.
    await sql`
      WITH task_locked AS MATERIALIZED (
        SELECT 1 FROM tasks WHERE id = ${taskId} FOR SHARE
      )
      SELECT pg_advisory_xact_lock(hashtextextended(${'role_run_events:' + input.run_id}, 0))
      FROM (SELECT 1) AS _
      LEFT JOIN task_locked ON true`;

    // Statement 2: runs with a fresh READ COMMITTED snapshot taken strictly AFTER both locks were acquired,
    // consolidating max(seq), same-seq dedup/conflict lookup, lease check (with `role_run_leases FOR SHARE`),
    // `ended` check, and `operation_id` dedup into a single PostgreSQL round-trip.
    const [state] = await sql`
      WITH lease_locked AS MATERIALIZED (
        SELECT r.lease_epoch AS run_epoch, l.run_id AS lease_run_id, l.epoch AS lease_epoch, l.claim_token AS lease_claim_token
        FROM task_runs r
        JOIN role_run_leases l ON l.scope = r.lease_scope
        WHERE r.id = ${input.run_id}
        FOR SHARE OF l
      ),
      existing_row AS (
        SELECT digest, history_ref
        FROM role_run_events
        WHERE ${requestedSeq !== null ? sql`run_id = ${input.run_id} AND seq = ${requestedSeq}` : sql`false`}
      )
      SELECT
        (SELECT claim_token FROM tasks WHERE id = ${taskId}) AS task_claim_token,
        (SELECT run_epoch FROM lease_locked) AS run_epoch,
        (SELECT lease_run_id FROM lease_locked) AS lease_run_id,
        (SELECT lease_epoch FROM lease_locked) AS lease_epoch,
        (SELECT lease_claim_token FROM lease_locked) AS lease_claim_token,
        coalesce((SELECT max(seq) FROM role_run_events WHERE run_id = ${input.run_id}), 0) AS last_seq,
        (SELECT digest FROM existing_row) AS existing_digest,
        (SELECT history_ref FROM existing_row) AS existing_history_ref,
        EXISTS(SELECT 1 FROM role_run_events WHERE run_id = ${input.run_id} AND type = 'ended') AS has_ended,
        ${opId !== null
          ? sql`EXISTS(SELECT 1 FROM role_run_events WHERE run_id = ${input.run_id} AND type = ${validated.type} AND operation_id = ${opId})`
          : sql`false`} AS op_repeated`;

    const last = Number(state!.last_seq);
    const seq = requestedSeq ?? last + 1;
    if (state!.existing_digest !== null && state!.existing_digest !== undefined) {
      return String(state!.existing_digest) === body
        ? { accepted: false as const, duplicate: true, seq, ref: String(state!.existing_history_ref) }
        : refuse('event_conflict');
    }
    const leaseOk = state!.run_epoch !== null
      && state!.run_epoch !== undefined
      && Number(state!.run_epoch) === input.lease_epoch
      && state!.lease_run_id !== null
      && state!.lease_run_id !== undefined
      && String(state!.lease_run_id) === input.run_id
      && state!.lease_epoch !== null
      && state!.lease_epoch !== undefined
      && Number(state!.lease_epoch) === input.lease_epoch
      && (state!.lease_claim_token === null || state!.task_claim_token === state!.lease_claim_token);
    if (!leaseOk) return refuse('lease_epoch_stale');
    if (state!.has_ended) return refuse('event_after_end');
    if (seq !== last + 1) return refuse(seq <= last ? 'event_out_of_order' : 'event_sequence_gap');
    if (state!.op_repeated) return refuse('event_operation_repeated');

    const event: RunEvent = seq === validated.seq ? validated : { ...validated, seq };
    const ref = await traceEvent(
      s,
      taskId,
      'role_run_event',
      { protocol: roleRunProtocol.id, ...event },
      input.run_id,
      'harness',
      [],
      undefined,
      traceOpts,
    );
    await sql`INSERT INTO role_run_events (run_id, seq, task_id, lease_epoch, type, category, operation_id, source_version, digest, history_ref)
      VALUES (${input.run_id}, ${seq}, ${taskId}, ${event.lease_epoch}, ${event.type}, ${event.category}, ${event.operation_id}, ${event.source_version}, ${body}, ${ref})`;
    return { accepted: true as const, seq, ref };
  });
}
// An event's history record by primary key (task_history.id), with the string comparison kept as a check: matching on
// 'task_history:'||h.id alone cannot use the key and scans the timeline on every lookup, and the engine's task guard runs
// one several times a second. Order such queries by historyOrder, which belongs to the event row. Both are constant
// PostgreSQL fragments: embed them with sql.unsafe().
export const eventHistory = "h.id=CAST(substr(e.history_ref,14) AS bigint) AND e.history_ref='task_history:'||h.id";
export const historyOrder = 'CAST(substr(e.history_ref,14) AS bigint)';
/** A bounded page of a run's events after a cursor. Reading again after a broken connection continues the same run. */
export async function runEvents(s: Store, runId: string, after = 0, limit = 100) {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new TaskError('role_run_cursor_invalid', 'failed');
  const sql = s.pg.sql;
  const rows = oldRows(await sql`SELECT e.seq, e.history_ref, h.data FROM role_run_events e JOIN task_history h ON h.task_id = e.task_id AND ${sql.unsafe(eventHistory)}
    WHERE e.run_id = ${runId} AND e.seq > ${after} ORDER BY e.seq LIMIT ${Math.min(limit, 500)}`);
  const events: any[] = [];
  for (const r of rows) events.push({ ...JSON.parse(await historyData(s, r)), ref: r.history_ref });
  const [counted] = await sql`SELECT coalesce(max(seq), 0) AS n FROM role_run_events WHERE run_id = ${runId}`, last = Number(counted!.n);
  const ended = (await sql`SELECT 1 FROM role_run_events WHERE run_id = ${runId} AND type = 'ended'`).length > 0;
  return { run_id: runId, events, next_cursor: events.length ? events.at(-1)!.seq : after, more: (events.at(-1)?.seq ?? after) < last, ended };
}

// ---------------------------------------------------------------- run context
/** The tenant of a project: its identity tenant, or, for a project whose owner is no tenant, the owning account. */
export function tenantOf(s: Store, repositoryId: string) {
  const tenant = s.directory.project(repositoryId)?.tenant_id;
  return tenant ? String(tenant) : 'account:' + String(s.directory.project(String(repositoryId))?.account_id ?? 'unknown');
}
/** Who the run acts for: the person who requested the task, or the GitHub App installation that delivered its event. */
export async function principalOf(s: Store, task: Row) {
  const [authorized] = await s.pg.sql`SELECT principal_id FROM task_authorizations WHERE task_id=${String(task.id)}`;
  return authorized ? 'principal:' + authorized.principal_id : 'installation:' + String(s.directory.project(String(task.repository_id))?.account_id ?? 'unknown');
}
/** The task's contract revision, 0 without a record. */
export async function contractRevision(s: Store, taskId: string): Promise<number> {
  const [record] = await s.pg.sql`SELECT revision FROM task_records WHERE task_id=${taskId}`;
  return Number(record?.revision ?? 0);
}
/** A fixed source: the execution baseline commit, otherwise the immutable contract revision. Never a moving branch. */
export async function sourceRef(s: Store, task: Row) {
  const base = executionBaseline(task);
  return base && /^[a-f0-9]{40}$/.test(base) ? 'commit:' + base : 'contract:revision:' + await contractRevision(s, String(task.id));
}
/** The candidate a record describes: code with commit and tree, otherwise the content hash of its artifacts. */
export function candidateFromRecord(candidate: any, resolve: (candidate: any) => any = value => value): CandidateRef | null {
  if (!candidate?.id) return null;
  const code = (candidate.artifacts ?? []).find((a: any) => ['code', 'files'].includes(a?.kind));
  // The artifact version is the tree acceptance checks out and verifies; the content's own tree is the fallback.
  const commit = code?.content?.local_sha ?? code?.content?.sha, tree = /^[a-f0-9]{40}$/.test(code?.version ?? '') ? code.version : code?.content?.tree_sha;
  if (/^[a-f0-9]{40}$/.test(commit ?? '') && /^[a-f0-9]{40}$/.test(tree ?? '')) return { kind: 'code', ref: 'candidate:' + candidate.id, commit_sha: commit, tree_hash: tree };
  // The content hash covers the full artifacts, so file lists kept as blobs (#1403) are read back first.
  const full = resolve(candidate);
  return { kind: 'artifact', ref: 'candidate:' + candidate.id, revision: 'revision:' + Number(candidate.revision ?? 0), content_hash: contentHash({ artifacts: full.artifacts ?? [], evidence: full.evidence ?? [] }) };
}
/**
 * The fixed input of a run. Observers read the exact snapshot their checkout was made from (role_candidate); QA reads the
 * submitted candidate; a writer continues from the current candidate, or from its source when none exists yet.
 */
export async function inputCandidate(s: Store, task: Row, role: string, kind: string): Promise<{ ref: CandidateRef | null; evidence: string | null }> {
  const sql = s.pg.sql, taskId = String(task.id);
  if (kind === 'observer') {
    const [row] = await sql`SELECT id, data FROM task_history WHERE task_id = ${taskId} AND type = 'role_candidate' AND task_history_field(data, 'role') = ${role} ORDER BY id DESC LIMIT 1`;
    const data = row ? JSON.parse(String(row.data)) : null;
    if (data && /^[a-f0-9]{40}$/.test(data.sha ?? '') && /^[a-f0-9]{40}$/.test(data.version ?? '')) return { ref: { kind: 'code', ref: 'task_history:' + row!.id, commit_sha: data.sha, tree_hash: data.version }, evidence: 'task_history:' + row!.id };
  }
  const [record] = await sql`SELECT candidate FROM task_records WHERE task_id = ${taskId}`, candidate = record?.candidate ? JSON.parse(String(record.candidate)) : null, ref = candidateFromRecord(candidate, value => resolvedTaskCandidate(s, value));
  if (kind === 'evaluator' && ref?.kind === 'code') {
    const [started] = await sql`SELECT id FROM task_history WHERE task_id = ${taskId} AND type = 'acceptance_started' AND task_history_field(data, 'candidate_id') = ${String(candidate.id)}
      AND task_history_field(data, 'source_tree') = ${ref.tree_hash} ORDER BY id DESC LIMIT 1`;
    return { ref, evidence: started ? 'task_history:' + started.id : null };
  }
  return { ref, evidence: null };
}
export function modelRevision(snapshot: RoleSnapshot) {
  if (snapshot.model.source === 'local_config') return `local_config:${snapshot.harness.id}@${snapshot.harness.version}`;
  return snapshot.model.source === 'external_harness' ? `external_harness:${snapshot.harness.id}@${snapshot.harness.version}` : `${snapshot.model.source}:${snapshot.model.id}@${snapshot.model.version}:${snapshot.model.profile_hash ?? 'none'}`;
}
/**
 * The budget of a run. entry-default keeps the entry's own per-run limits; bounded replaces configured limits. metered is
 * cumulative over every run of the role instance in its task: recoveries, new attempts, further delegations and
 * sub-agents all count, so neither an automatic restart nor a retry starts it over. Only a higher budget applied to the
 * role does.
 */
export function runBudget(snapshot: RoleSnapshot): Budget {
  const b: any = snapshot.budget ?? { id: 'entry-default', version: 'unknown' };
  const n = (v: unknown) => Number.isSafeInteger(v) && (v as number) > 0 ? v as number : null;
  return { policy_ref: `${b.id}@${b.version}`, accounting: b.id === 'metered' ? 'role_instance' : 'per_run', max_turns: n(b.max_turns), max_output_tokens: n(b.max_output_tokens), max_total_tokens: n(b.max_total_tokens), max_model_requests: n(b.max_model_requests),
    max_tool_calls: n(b.max_tool_calls), max_wall_ms: n(b.max_wall_seconds) ? b.max_wall_seconds * 1000 : null, max_concurrency: 1 };
}
export async function buildRunContext(s: Store, input: { task: Row; scope: string; run_id: string; lease_epoch: number; resume_from_run_id?: string; instance: Row; role: string; snapshot: RoleSnapshot; snapshot_id: string; candidate: CandidateRef | null; skill_set_hash?: string }): Promise<RunContext> {
  const { task, snapshot } = input;
  const conversation=task.kind==='role.conversation'&&!!task.conversation_id;
  const ctx: RunContext = { protocol: roleRunProtocol.id, task_id:conversation?null:String(task.id),...(conversation?{conversation_id:String(task.conversation_id)}:{}),assignment_id: input.scope, run_id: input.run_id, tenant_id: tenantOf(s, String(task.repository_id)), project_id: String(task.repository_id),
    principal_ref:conversation?'principal:'+task.principal_id:await principalOf(s, task),source_ref:conversation?'conversation_message:'+task.source_message:await sourceRef(s, task), candidate_ref: input.candidate, configuration_snapshot_ref: 'role_snapshots:' + input.snapshot_id, lease_epoch: input.lease_epoch,
    ...(input.resume_from_run_id ? { resume_from_run_id: input.resume_from_run_id } : {}), contract_revision: await contractRevision(s, String(task.id)),
    policy_revision: `${snapshot.capability.id}@${snapshot.capability.version}`, role_revision: `${input.role}@${snapshot.role_revision}:config:${snapshot.config_revision}`, harness_revision: `${snapshot.harness.id}@${snapshot.harness.version}`,
    skill_revisions: snapshot.skills ? [`${snapshot.skills.id}@${snapshot.skills.revision}:${snapshot.skills.content_hash}`] : [], ...(input.skill_set_hash ? { skill_set_hash: input.skill_set_hash } : {}), model_revision: modelRevision(snapshot), budget: runBudget(snapshot),
    execution_context: { role_instance_id: String(input.instance.id), role: input.role, kind: snapshot.kind, environment_profile: `${snapshot.environment.id}@${snapshot.environment.version}` } };
  return validateRunContext(ctx);
}

// ---------------------------------------------------------------- budget usage
/**
 * Usage of every run in a scope. Unknown usage stays unknown: a request without token counts is counted in
 * unknown_requests and never as zero. Cached input is part of input, so it is not added again. Costs are the price
 * snapshot's estimate, not the provider's bill.
 */
export async function scopeUsage(s: Store, scope: string, at = Date.now()) { return usageOf(s, 'lease_scope', scope, at); }
/** Usage of every run of one role instance (the role within its task): what a cumulative budget counts. */
export async function instanceUsage(s: Store, instanceId: string, at = Date.now()) {
  const [instance]=oldRows(await s.pg.sql`SELECT * FROM role_instances WHERE id=${instanceId}`);
  return instance?.conversation_id?conversationUsage(s,instance,undefined,at):usageOf(s, 'role_instance_id', instanceId, at);
}
/** The same cumulative role budget, including non-task turns; clearing private transcripts keeps usage counters. */
export async function conversationUsage(s:Store,instance:Row,sourceMessage?:string,at=Date.now()){
  const sql=s.pg.sql;
  // `model_conversation_scope` leads with the conversation and the role.
  const requests=sql`model_requests WHERE task_id IS NULL AND conversation_id=${String(instance.conversation_id)} AND repository_id=${String(instance.project_id)}
    AND role_id=${String(instance.role)} ${sourceMessage?sql`AND source_message=${sourceMessage}`:sql``}`;
  const [m]=await sql`SELECT count(*)::int n,coalesce(sum(input_tokens),0)::bigint i,coalesce(sum(output_tokens),0)::bigint o,
    count(*) FILTER (WHERE finished_at IS NULL OR input_tokens IS NULL OR output_tokens IS NULL)::int unknown,count(*) FILTER (WHERE cost IS NULL)::int unpriced FROM ${requests}`;
  const [t]=oldRows(await sql`SELECT count(*) n,coalesce(sum(tool_calls),0) tools,coalesce(min(usage_complete),1) complete,
    coalesce(sum(greatest(0,(CASE WHEN state='running' THEN ${at}::bigint ELSE updated_at END)-created_at)),0) wall
    FROM role_conversation_turns WHERE conversation_id=${String(instance.conversation_id)} AND project_id=${String(instance.project_id)} AND role_id=${String(instance.role)}
      ${sourceMessage?sql`AND source_message=${sourceMessage}`:sql``}`);
  const cost=(await sql`SELECT currency,sum(cost) amount FROM ${requests} AND cost IS NOT NULL GROUP BY currency ORDER BY currency COLLATE "C"`).map(r=>({currency:String(r.currency),amount:Number(r.amount)}));
  return {runs:Number(t!.n),model_requests:Number(m!.n),input_tokens:Number(m!.i),output_tokens:Number(m!.o),total_tokens:Number(m!.i)+Number(m!.o),
    unknown_requests:Number(m!.unknown??0),tool_calls:Number(t!.tools),wall_ms:Number(t!.wall),cost,unpriced_requests:Number(m!.unpriced??0),
    tool_usage_complete:!!t!.complete,semantics:m!.unknown||!t!.complete?'lower_bound' as const:'exact' as const};
}
async function usageOf(s: Store, column: 'lease_scope' | 'role_instance_id', value: string, at: number) {
  const sql = s.pg.sql;
  const runs = oldRows(await sql`SELECT id, started_at, ended_at FROM task_runs WHERE ${sql(column)} = ${value}`), ids = runs.map(r => String(r.id));
  if (!ids.length) return { runs: 0, model_requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, unknown_requests: 0, tool_calls: 0, wall_ms: 0, cost: [] as { currency: string; amount: number }[], unpriced_requests: 0, semantics: 'exact' as 'exact' | 'lower_bound' };
  // Provider/Codex receipt rows also feed the common invoice ledger. Their original run events below remain the
  // budget authority, including legacy/recovered events without a projected row; never count both copies. One read of
  // the runs' ledger rows (`model_request_run`): the platform's own requests, the runs they belong to, and the priced receipts.
  const [m] = await sql`SELECT count(*) FILTER (WHERE native)::int n,coalesce(sum(input_tokens) FILTER (WHERE native),0)::bigint i,
      coalesce(sum(output_tokens) FILTER (WHERE native),0)::bigint o,count(*) FILTER (WHERE native AND (input_tokens IS NULL OR output_tokens IS NULL))::int unknown,
      count(*) FILTER (WHERE native AND cost IS NULL)::int unpriced,count(*) FILTER (WHERE NOT native AND cost IS NOT NULL)::int priced_external,
      coalesce(array_agg(DISTINCT run_id) FILTER (WHERE native),'{}') managed
    FROM (SELECT run_id,input_tokens,output_tokens,cost,accounting_source NOT IN ('provider_requests','codex_events') AS native FROM model_requests WHERE run_id=ANY(${ids})) r`;
  const costs = (await sql`SELECT currency,sum(cost) amount FROM model_requests WHERE run_id=ANY(${ids}) AND cost IS NOT NULL GROUP BY currency ORDER BY currency COLLATE "C"`)
    .map(r => ({ currency: String(r.currency), amount: Number(r.amount) }));
  const [counted] = await sql`SELECT count(*) AS n FROM task_history WHERE run_id = ANY(${ids}) AND type = 'tool_observation'`, tools = Number(counted!.n);
  // An external agent without gateway-managed model_requests rows reports usage per model response as thread-total deltas;
  // when a run's requests go through the platform model relay (accounting_source='gateway'), model_requests above is already
  // authoritative, so reported/unreported only cover runs without gateway rows (never counting both). The model ledger is
  // read above: the runs without gateway rows are found first.
  const managed = new Set((m!.managed as string[]).map(String));
  const unmanaged = ids.filter(id => !managed.has(id));
  // A token count of a usage report; one that is not a JSON number counts as nothing, as SQLite's sum read it.
  const reportedTokens = (path: 'input_tokens' | 'output_tokens') => sql`coalesce(sum(CASE WHEN jsonb_typeof(task_history_json(h.data) -> 'delta' -> ${path}) = 'number'
    THEN (task_history_json(h.data) -> 'delta' ->> ${path})::numeric END), 0)::float8`;
  const [reported = { n: 0, i: 0, o: 0 }] = await sql`SELECT count(*) AS n, ${reportedTokens('input_tokens')} AS i, ${reportedTokens('output_tokens')} AS o FROM task_history h
    WHERE h.run_id = ANY(${unmanaged}) AND h.type = 'harness_event' AND task_history_field(h.data, 'type') = 'usage'`;
  // One unknown request per turn id (whatever records name it: started, answered, an unanswered start with its id), unless a
  // usage report for that id exists in any run of the scope; a started turn counts once it or its run ended. An unanswered
  // start without any id cannot be matched and counts by itself.
  const [turns] = await sql`SELECT
      (SELECT count(DISTINCT task_history_field(t.data, 'turnId')) FROM task_history t JOIN task_runs r ON r.id = t.run_id
        WHERE t.run_id = ANY(${unmanaged}) AND t.type = 'harness_event' AND task_history_field(t.data, 'type') = 'turn'
          AND task_history_field(t.data, 'phase') IN ('started', 'answered', 'start_unconfirmed') AND task_history_field(t.data, 'turnId') IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM task_history u WHERE u.run_id = ANY(${ids}) AND u.type = 'harness_event' AND task_history_field(u.data, 'type') = 'usage'
            AND task_history_field(u.data, 'turnId') = task_history_field(t.data, 'turnId'))
          AND (task_history_field(t.data, 'phase') <> 'started' OR r.ended_at IS NOT NULL
            OR EXISTS (SELECT 1 FROM task_history e WHERE e.run_id = t.run_id AND e.type = 'harness_event' AND task_history_field(e.data, 'type') = 'turn'
              AND task_history_field(e.data, 'phase') = 'ended' AND task_history_field(e.data, 'turnId') = task_history_field(t.data, 'turnId'))))
      + (SELECT count(*) FROM task_history t WHERE t.run_id = ANY(${unmanaged}) AND t.type = 'harness_event' AND task_history_field(t.data, 'type') = 'turn'
          AND task_history_field(t.data, 'phase') = 'start_unconfirmed' AND task_history_field(t.data, 'turnId') IS NULL) AS n`;
  const unreported = Number(turns!.n);
  const wall = runs.reduce((sum, r) => sum + Math.max(0, (r.ended_at ? Date.parse(String(r.ended_at)) : at) - Date.parse(String(r.started_at))), 0);
  // External drivers report a monotonically updated per-run snapshot. Never invent native model_requests or count
  // every snapshot as another request; interrupted runs may retain only a lower bound, with unknown use explicit.
  const external = (await sql`SELECT h.data FROM task_history h WHERE h.run_id = ANY(${ids}) AND h.type = 'external_model_usage'
    AND h.id = (SELECT max(x.id) FROM task_history x WHERE x.run_id = h.run_id AND x.type = 'external_model_usage')`).map(r => JSON.parse(String(r.data)));
  const sum = (key: string) => external.reduce((n, u) => n + Number(u[key] ?? 0), 0);
  // Codex usage events are per model response (counted above); snapshots and events never describe the same run.
  const codex = Number(reported.n) + unreported;
  const pricedExternal=Number(m!.priced_external);
  const unknown = Number(m!.unknown ?? 0) + sum('unknown_requests') + unreported, input = Number(m!.i) + sum('input_tokens') + Number(reported.i), output = Number(m!.o) + sum('output_tokens') + Number(reported.o);
  return { runs: ids.length, model_requests: Number(m!.n) + sum('model_requests') + codex, input_tokens: input, output_tokens: output, total_tokens: input + output, unknown_requests: unknown, tool_calls: tools, wall_ms: wall, cost: costs, unpriced_requests: Number(m!.unpriced ?? 0) + Math.max(0,sum('model_requests') + codex-pricedExternal), semantics: unknown || external.some(u => u.semantics === 'lower_bound') ? 'lower_bound' as const : 'exact' as const };
}
/** The first budget limit the scope's usage reached, or null. With unknown usage the known part is a lower bound. */
export function budgetExceeded(budget: Budget, usage: Pick<Awaited<ReturnType<typeof scopeUsage>>, 'model_requests' | 'total_tokens' | 'tool_calls' | 'wall_ms'>, pending: { tool_calls?: number } = {}): string | null {
  if (budget.max_model_requests !== null && usage.model_requests >= budget.max_model_requests) return 'max_model_requests';
  if (budget.max_total_tokens !== null && usage.total_tokens >= budget.max_total_tokens) return 'max_total_tokens';
  if (budget.max_tool_calls !== null && usage.tool_calls + (pending.tool_calls ?? 0) > budget.max_tool_calls) return 'max_tool_calls';
  if (budget.max_wall_ms !== null && usage.wall_ms >= budget.max_wall_ms) return 'max_wall_ms';
  return null;
}

// ---------------------------------------------------------------- admission
export interface EnvironmentFacts { id: string; isolation: 'none'; verified: boolean; evidence: string | null; detail?: unknown }
/** What each role kind and environment needs before a formal run may start. */
export function requiredCapabilities(kind: string, _environment?: { id?: string } | null): CapabilityName[] {
  const required: CapabilityName[] = ['cancel', 'version_binding', 'output_validation'];
  if (kind !== 'controller') required.push('raw_evidence');
  if (kind === 'observer' || kind === 'evaluator') required.push('fixed_candidate_read');
  if (kind === 'evaluator') required.push('fresh_context');
  return required;
}
/**
 * Admission compares what a run needs with what its harness declares and what its environment actually verified for this
 * run. A missing capability stops the run before it starts with unsupported_capability; nothing is downgraded silently.
 * fixed_candidate_read is never satisfied by a declaration alone.
 */
export class UnsupportedCapabilityError extends TaskError {
  constructor(detail:string,readonly observation:{started:false;role:string;harness:string;environment:string|null;required:string[];missing:string[];available:string[];provided:Record<string,{ok:boolean;basis:string;evidence?:string|null}>;admission_ref:string|null}) {
    super('unsupported_capability','waiting_configuration',detail);
  }
}

export interface PausedEvaluatorResume {
  run_id: string;
  instance_id: string;
  scope: string;
  session_id: string;
  harness_run_id?: string | null;
}

/**
 * Verifies that an evaluator (independent QA) run is legitimately resuming its OWN exact paused evaluation
 * after `maintenance_paused` (#428), rather than inheriting another role's or an earlier evaluation's session.
 * All checks run directly against durable PostgreSQL state; declarations alone never satisfy `fresh_context`.
 */
export async function verifyPausedEvaluatorResume(s: Store, input: {
  task_id: string;
  role: string;
  kind: string;
  instance_id: string;
  scope: string;
  prior_run_id: string;
  session_id: string;
  harness_id: string;
  harness_run_id?: string | null;
  source_ref: string;
  candidate_ref: CandidateRef | null;
}): Promise<{ ok: true; evidence: string } | { ok: false; reason: string }> {
  if (input.kind !== 'evaluator') return { ok: false, reason: 'not_evaluator' };
  if (!input.session_id || typeof input.session_id !== 'string') return { ok: false, reason: 'missing_session_id' };
  if (input.harness_run_id && input.harness_run_id !== input.prior_run_id) return { ok: false, reason: 'session_run_mismatch' };
  const sql = s.pg.sql;
  const [latest] = oldRows(await sql`SELECT id, task_id, role, status, stop_reason, lease_scope, run_context, admission
    FROM task_runs WHERE role_instance_id = ${input.instance_id} ORDER BY seq DESC LIMIT 1`);
  if (!latest || String(latest.id) !== input.prior_run_id) return { ok: false, reason: 'prior_run_not_latest' };
  if (String(latest.task_id) !== input.task_id || String(latest.role) !== input.role) return { ok: false, reason: 'prior_run_scope_mismatch' };
  if (String(latest.status) !== 'stopped' || String(latest.stop_reason) !== maintenancePaused) return { ok: false, reason: 'prior_run_not_maintenance_paused' };
  if (String(latest.lease_scope ?? '') !== input.scope) return { ok: false, reason: 'lease_scope_changed' };
  let earlier: RunContext | null = null;
  try { earlier = latest.run_context ? JSON.parse(String(latest.run_context)) as RunContext : null; } catch { earlier = null; }
  if (!earlier || earlier.task_id !== input.task_id || earlier.assignment_id !== input.scope) return { ok: false, reason: 'prior_context_mismatch' };
  if (earlier.execution_context?.role_instance_id !== input.instance_id || earlier.execution_context?.role !== input.role || earlier.execution_context?.kind !== 'evaluator') {
    return { ok: false, reason: 'prior_role_mismatch' };
  }
  if (earlier.source_ref !== input.source_ref) return { ok: false, reason: 'source_ref_changed' };
  if (earlier.contract_revision !== await contractRevision(s, input.task_id)) return { ok: false, reason: 'contract_revision_changed' };
  if (contentHash(earlier.candidate_ref ?? null) !== contentHash(input.candidate_ref ?? null)) return { ok: false, reason: 'candidate_changed' };
  if (typeof earlier.harness_revision !== 'string' || !earlier.harness_revision.startsWith(input.harness_id + '@')) return { ok: false, reason: 'harness_changed' };
  if (latest.admission !== null && latest.admission !== undefined) {
    let priorAdmission: any = null;
    try { priorAdmission = JSON.parse(String(latest.admission)); } catch { priorAdmission = null; }
    if (!priorAdmission || priorAdmission.admitted !== true) return { ok: false, reason: 'prior_run_unadmitted' };
  }
  const [boundRow] = oldRows(await sql`SELECT e.history_ref, h.data
    FROM role_run_events e
    JOIN task_history h ON h.task_id = e.task_id AND ${sql.unsafe(eventHistory)}
    WHERE e.run_id = ${input.prior_run_id} AND e.type = 'session_bound'
    ORDER BY e.seq DESC LIMIT 1`);
  if (boundRow) {
    try {
      const parsed = JSON.parse(await historyData(s, boundRow));
      const boundSessionId = parsed?.data?.session_id ?? parsed?.data?.sessionId;
      if (boundSessionId === input.session_id) return { ok: true, evidence: String(boundRow.history_ref) };
      return { ok: false, reason: 'session_id_mismatch' };
    } catch {
      return { ok: false, reason: 'session_bound_unreadable' };
    }
  }
  if (input.harness_run_id === input.prior_run_id) {
    const [checkpointRow] = oldRows(await sql`SELECT id, data FROM task_history
      WHERE task_id = ${input.task_id} AND run_id = ${input.prior_run_id} AND type = 'role_run_checkpoint'
      ORDER BY id DESC LIMIT 1`);
    if (checkpointRow) {
      try {
        const parsed = JSON.parse(await historyData(s, checkpointRow));
        if (parsed?.session?.external_session?.session_id === input.session_id) {
          return { ok: true, evidence: 'task_history:' + checkpointRow.id };
        }
      } catch {}
    }
  }
  return { ok: false, reason: 'session_binding_unverified' };
}

export async function admitRun(s: Store, input: { task: Row; role: string; kind: string; harness: { id: string; version: string; capabilities?: HarnessCapabilities }; environment: { id: string } | null;
  environmentFacts?: EnvironmentFacts | null; candidate: { ref: CandidateRef | null; evidence: string | null }; source_ref: string; fresh: boolean; validated: boolean; snapshot_id: string; record?: boolean; required?: CapabilityName[]; paused_resume?: PausedEvaluatorResume | null }) {
  const c = input.harness.capabilities ?? {}, provided: Record<string, { ok: boolean; basis: string; evidence?: string | null }> = {};
  provided.cancel = { ok: c.cancel === 'abort_signal' || c.cancel === 'protocol_then_kill', basis: `harness:${c.cancel ?? 'undeclared'}` };
  provided.version_binding = { ok: c.version_binding === true && /^[a-f0-9]{64}$/.test(input.snapshot_id), basis: 'role_snapshots:' + input.snapshot_id };
  provided.output_validation = { ok: c.output_validation === true && input.validated, basis: input.validated ? 'framework_validator' : 'no_validator' };
  provided.raw_evidence = { ok: c.raw_evidence === 'control_plane_tools' || c.raw_evidence === 'task_tools', basis: `harness:${c.raw_evidence ?? 'undeclared'}` };
  provided.run_isolation = { ok: false, basis: 'shared_project_computer' };
  if (input.fresh) {
    provided.fresh_context = { ok: c.fresh_context === true, basis: 'empty_session' };
  } else if (input.paused_resume) {
    const canResume = c.fresh_context === true && Array.isArray(c.recovery) && c.recovery.includes('native_resume');
    const verified = canResume
      ? await verifyPausedEvaluatorResume(s, {
          task_id: String(input.task.id),
          role: input.role,
          kind: input.kind,
          instance_id: input.paused_resume.instance_id,
          scope: input.paused_resume.scope,
          prior_run_id: input.paused_resume.run_id,
          session_id: input.paused_resume.session_id,
          harness_id: input.harness.id,
          harness_run_id: input.paused_resume.harness_run_id ?? null,
          source_ref: input.source_ref,
          candidate_ref: input.candidate.ref,
        })
      : { ok: false as const, reason: 'harness_capability_missing' };
    provided.fresh_context = verified.ok
      ? { ok: true, basis: 'maintenance_paused_resume:' + input.paused_resume.run_id, evidence: verified.evidence }
      : { ok: false, basis: 'session_present', evidence: verified.reason };
  } else {
    provided.fresh_context = { ok: false, basis: 'session_present' };
  }
  const ref = input.candidate.ref;
  // A code candidate counts as fixed only with the candidate record evidence; other kinds are immutable records.
  provided.fixed_candidate_read = ref?.kind === 'code' ? { ok: !!input.candidate.evidence, basis: 'checkout_tree:' + ref.tree_hash, evidence: input.candidate.evidence } : { ok: true, basis: ref ? `${ref.kind}:${ref.ref}` : input.source_ref };
  const required = [...new Set([...requiredCapabilities(input.kind, input.environment), ...(input.required ?? [])])], missing = required.filter(name => !provided[name]?.ok);
  // A project that configured a per-role limit gets it read here. A project that did not set one still reads the policy
  // and settings rows to find that out, but counts no run rows, and its admission record stays exactly the shape it had
  // before admission existed.
  const capacity = await roleCapacity(s, String(input.task.repository_id), input.role, input.kind);
  const admission = { protocol: roleRunProtocol.id, role: input.role, kind: input.kind, harness: `${input.harness.id}@${input.harness.version}`, environment: input.environment?.id ?? null, required, missing, provided: Object.fromEntries(required.map(name => [name, provided[name]])), admitted: !missing.length, ...(capacity ? { capacity } : {}) };
  const available=Object.keys(provided).filter(name=>provided[name]!.ok);
  const admissionRef=input.record !== false?await traceEvent(s, String(input.task.id), 'role_run_admission', missing.length?{...admission,started:false,available,provided}:admission, input.task.trace_run_id, 'framework'):null;
  if (missing.length) throw new UnsupportedCapabilityError(`${input.role}（${input.harness.id}）缺少能力：${missing.join('、')}；未启动运行，也不会换用其他执行后端。`,{
    started:false,role:input.role,harness:`${input.harness.id}@${input.harness.version}`,environment:input.environment?.id??null,required,missing,
    available,provided,admission_ref:admissionRef,
  });
  // Capability comes first: an unadmittable run must not look like a capacity wait. A full role waits for a free slot
  // instead of starting and holds no attempt: nothing ran, so the queue retries it as it is.
  if (capacity && capacity.running >= capacity.limit) stop('role_capacity', 'retry_wait', `${input.role}：本项目该角色的并发上限 ${capacity.limit} 已满（${capacity.running} 个运行中）；本次不启动，任务排队重试，不消耗尝试次数。`);
  return admission;
}

// ---------------------------------------------------------------- checkpoint and recovery
// Harness state fields that may be kept for native resume. Anything else stays out of checkpoints.
// Codex bindings add the wire protocol, the model/provider the thread runs on, the turn the binding follows and its confirmed
// status, the last turn known to exist, and the thread's cumulative usage, so a resume can check ownership and version,
// reconcile an unconfirmed turn and not count a restated total twice.
const retainedState = ['sessionId', 'previousSessionId', 'recoveryMode', 'agentInfo', 'version', 'configurationHash', 'cwd', 'scope', 'inputHash', 'run_id', 'lease_epoch', 'raw_cursor', 'protocol', 'model', 'modelProvider', 'cliVersion', 'lastTurnId', 'lastTurnStatus', 'knownTurnId', 'usage', 'stateWorkspaceId', 'sessionKey'];
export async function sessionReference(s: Store, instanceId: string) {
  const [row] = await s.pg.sql`SELECT session,harness_state,runtime FROM role_instances WHERE id=${instanceId}`;
  if (!row) return null;
  const messages = JSON.parse(String(row.session ?? '[]')), state = JSON.parse(String(row.harness_state ?? '{}'));
  const kept = Object.fromEntries(Object.entries(state).filter(([key]) => retainedState.includes(key)));
  let external: Record<string, unknown> | null = Object.keys(kept).length ? kept : null, refused: string | null = null;
  try { if (external) assertSecretFree(external, 'harness_state'); } catch { external = null; refused = 'secret_shaped_state'; }
  return { transcript: messages.length ? { ref: `role_instances:${instanceId}:session`, sha256: contentHash(messages), messages: messages.length } : null,
    external_session: external ? { sha256: contentHash(external), session_id: typeof external.sessionId === 'string' ? external.sessionId : null } : null,
    workspace_session: row.runtime ? JSON.parse(String(row.runtime)) : null, refused };
}
/** Tool receipts of a run: observations the control plane recorded, and calls that started without a recorded result. */
export async function toolReceipts(s: Store, runId: string) {
  const sql = s.pg.sql;
  const observed = await sql`SELECT id, caused_by, task_history_field(data, 'name') AS name FROM task_history WHERE run_id = ${runId} AND type = 'tool_observation' ORDER BY id`;
  const answered = new Set(observed.flatMap(r => (r.caused_by ?? []) as string[]));
  const started = await sql`SELECT id, task_history_field(data, 'name') AS name, task_history_field(data, 'call_id') AS call_id FROM task_history WHERE run_id = ${runId} AND type = 'tool_started' ORDER BY id`;
  return { confirmed: observed.map(r => ({ ref: 'task_history:' + r.id, name: r.name })), unconfirmed: started.filter(r => !answered.has('task_history:' + r.id)).map(r => ({ ref: 'task_history:' + r.id, name: r.name, call_id: r.call_id ?? null })) };
}
export async function recordCheckpoint(s: Store, input: { run_id: string; lease_epoch: number; instance_id: string; reason: string; workspace?: { tree_sha?: string; sha?: string; local_sha?: string } | null }) {
  // The lease is held (shared) until the checkpoint and its run event commit, so a newer run cannot take over in between.
  return s.pg.transaction(async sql => {
    const [run] = await sql`SELECT task_id FROM task_runs WHERE id = ${input.run_id}`;
    if (!run) return stop('role_run_unknown', 'failed');
    await assertLease(s, input.run_id, input.lease_epoch, true);
    const session = await sessionReference(s, input.instance_id), receipts = await toolReceipts(s, input.run_id);
    const workspace = input.workspace && /^[a-f0-9]{40}$/.test(input.workspace.tree_sha ?? '') ? { tree_sha: input.workspace.tree_sha, commit_sha: input.workspace.local_sha ?? input.workspace.sha ?? null } : null;
    const body = { protocol: roleRunProtocol.id, run_id: input.run_id, lease_epoch: input.lease_epoch, reason: input.reason, session, receipts, workspace };
    assertSecretFree(body, 'checkpoint');
    const ref = await traceEvent(s, String(run.task_id), 'role_run_checkpoint', body, input.run_id, 'framework');
    await appendRunEvent(s, { run_id: input.run_id, lease_epoch: input.lease_epoch, type: 'checkpoint', category: 'checkpoint', operation_id: 'checkpoint:' + ref, data: { checkpoint_ref: ref, reason: input.reason, confirmed: receipts.confirmed.length, unconfirmed: receipts.unconfirmed.length, workspace } });
    return { checkpoint_ref: ref, ...body };
  });
}
/**
 * Decides how a new run of the same scope continues an earlier one. The model may not change silently: a different model
 * revision refuses the recovery. The mode says what is really restored; a rebuild names what is lost, and calls that
 * started without a recorded result are listed for verification before anything is retried.
 */
export async function planRecovery(s: Store, input: { previous_run_id: string; checkpoint_ref?: string | null; capabilities: HarnessCapabilities; model_revision: string; role_revision: string; session_kind: string; resumable_session: boolean }) {
  const sql = s.pg.sql;
  const [previous] = await sql`SELECT task_id, run_context FROM task_runs WHERE id = ${input.previous_run_id}`;
  if (!previous) return stop('role_run_unknown', 'failed');
  const earlier = previous.run_context ? JSON.parse(String(previous.run_context)) as RunContext : null;
  // An explicitly applied role revision may bring another model; the same revision resolving to another model (a changed
  // project or workflow default, a replaced profile) would be a silent switch.
  if (earlier && earlier.model_revision !== input.model_revision && earlier.role_revision === input.role_revision) stop('model_revision_changed', 'waiting_configuration', `恢复运行的模型 ${input.model_revision} 与原运行 ${earlier.model_revision} 不同；不会静默换模型继续。`);
  // A reference is 'task_history:<id>'; anything else names no checkpoint.
  const checkpointId = /^task_history:(\d+)$/.exec(input.checkpoint_ref ?? '')?.[1];
  const [checkpoint] = input.checkpoint_ref ? (checkpointId ? await sql`SELECT id, data, run_id FROM task_history WHERE task_id = ${previous.task_id} AND id = ${checkpointId}::bigint AND type = 'role_run_checkpoint'` : [])
    : await sql`SELECT id, data, run_id FROM task_history WHERE run_id = ${input.previous_run_id} AND type = 'role_run_checkpoint' ORDER BY id DESC LIMIT 1`;
  if (input.checkpoint_ref && (!checkpoint || checkpoint.run_id !== input.previous_run_id)) stop('role_checkpoint_not_found', 'failed', '检查点不属于被恢复的运行。');
  const data = checkpoint ? JSON.parse(String(checkpoint.data)) : null, supported = new Set(input.capabilities.recovery ?? []);
  const receipts = await toolReceipts(s, input.previous_run_id);
  let mode: RecoveryMode, basis: string, lost: string | null;
  if (supported.has('native_resume') && input.resumable_session) { mode = 'native_resume'; basis = input.session_kind; lost = null; }
  else if (supported.has('checkpoint_restore') && (data?.session?.transcript || input.session_kind === 'checkpoint_transcript')) { mode = 'checkpoint_restore'; basis = data ? 'task_history:' + checkpoint!.id : 'role_instance_transcript'; lost = 'tool calls without a recorded result'; }
  else if (supported.has('rebuilt_from_task_records')) { mode = 'rebuilt_from_task_records'; basis = 'task_records'; lost = 'previous conversation; only durable task records remain'; }
  else { mode = 'unsupported'; basis = 'none'; lost = 'everything not in task records'; }
  return { mode, basis, lost, checkpoint_ref: checkpoint ? 'task_history:' + checkpoint.id : null, unconfirmed_operations: receipts.unconfirmed, confirmed_operations: receipts.confirmed.length };
}
export { protocolRecovery, validateCandidateRef };
