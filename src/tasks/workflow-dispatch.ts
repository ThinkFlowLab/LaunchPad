import { createHash } from 'node:crypto';
import type { Row, Store } from '../storage/database.js';
import { oldSql } from '../db/old-sql.js';
import type { OldRow } from '../db/old-sql.js';
import { fail, randomId, type Json } from '../core/security.js';
import { Redactor, stop, TaskError } from '../agent/common.js';
import { registeredRedactor } from '../core/redaction.js';
import { GitHub } from '../github/client.js';
import { resolveBotIdentity } from '../github/identity.js';
import { matchesBranchPattern, matchesWorkflowPattern } from '../public-board/extension-triggers.js';
import { resolveWorkflowJobMetadata, type ResolvedWorkflowJobMetadata } from '../triggers/storage.js';
import { taskInput } from '../storage/payloads.js';
import { WORKFLOW_DISPATCH_LIMITS, type TaskWorkflowDispatchPolicy } from '../triggers/types.js';
import { effectiveWrites, heldWriteRefusal, waitForPermission, waitsForPermission } from './grants.js';
import { taskActingRole } from './management.js';

export { WORKFLOW_DISPATCH_LIMITS, type TaskWorkflowDispatchPolicy };

function normalizeWorkflowPath(raw: unknown, field = 'workflow'): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_workflow_dispatch_policy', field);
  let val = raw.trim().replace(/^\/+/, '');
  if (!val) return fail(400, 'invalid_workflow_dispatch_policy', field);
  if (!val.includes('/')) val = `.github/workflows/${val}`;
  if (
    val.length > 180
    || !val.startsWith('.github/workflows/')
    || !/^\.github\/workflows\/[A-Za-z0-9._-]+\.(?:ya?ml)$/i.test(val)
    || val.includes('..')
  ) {
    return fail(400, 'invalid_workflow_dispatch_policy', field);
  }
  return val;
}

export const dispatchWorkflowTool = {
  type: 'function',
  function: {
    name: 'dispatch_workflow',
    description:
      'Trigger a GitHub Actions workflow_dispatch run strictly within this task\'s administrator-configured workflow allowlist (allowed_workflows, optional allowed_refs) and per-task dispatch budget (max_dispatches). Offered only when this task holds the narrow workflow_dispatch write grant — never modifies code or opens PRs. The control plane automatically registers the dispatched run for anti-self-recursion and returns run_id (when GitHub provides or materializes it promptly), dispatched_at, and a ready-to-use subscribe_hint for subscribe_event so you can release your execution slot until the run completes.',
    parameters: {
      type: 'object',
      properties: {
        workflow: {
          type: 'string',
          minLength: 1,
          maxLength: 180,
          description: 'Workflow filename (e.g. "bench.yml") or ".github/workflows/<name>.yml" listed in allowed_workflows.',
        },
        ref: {
          type: 'string',
          minLength: 1,
          maxLength: WORKFLOW_DISPATCH_LIMITS.max_ref_length,
          description: 'Git branch or tag ref to dispatch on (e.g. "bench-nullius").',
        },
        inputs: {
          type: 'object',
          description: 'Optional flat workflow_dispatch inputs object (string/number/boolean values only; secrets are redacted).',
        },
        key: {
          type: 'string',
          minLength: 1,
          maxLength: WORKFLOW_DISPATCH_LIMITS.max_key_length,
          description: 'Task-unique idempotency key for this dispatch (e.g. "gaia-rerun-1"). Reusing a key returns the previous receipt instead of dispatching twice.',
        },
        reason: {
          type: 'string',
          minLength: 1,
          maxLength: WORKFLOW_DISPATCH_LIMITS.max_reason_length,
          description: 'Short explanation of why this workflow run is being dispatched.',
        },
      },
      required: ['workflow', 'ref', 'key', 'reason'],
      additionalProperties: false,
    },
  },
};

export type BotWorkflowDispatchSource = 'task' | 'github_write' | 'schedule_guard';

function basenameOfWorkflow(workflow: string): string {
  const clean = workflow.trim();
  const slash = clean.lastIndexOf('/');
  return (slash >= 0 ? clean.slice(slash + 1) : clean).toLowerCase();
}

export function normalizeDispatchRef(raw: unknown, field = 'ref'): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_workflow_dispatch_ref', field);
  let ref = raw.trim();
  if (ref.startsWith('refs/heads/')) ref = ref.slice('refs/heads/'.length);
  if (!ref || ref.length > WORKFLOW_DISPATCH_LIMITS.max_ref_length || /[\x00-\x1f\x7f\s\\~^:?[\]*]/.test(ref) || ref.includes('..') || ref.startsWith('/') || ref.endsWith('/')) {
    return fail(400, 'invalid_workflow_dispatch_ref', field);
  }
  return ref;
}

function validateAllowedRefPattern(raw: unknown, field: string): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_workflow_dispatch_policy', field);
  let ref = raw.trim();
  if (ref.startsWith('refs/heads/')) ref = ref.slice('refs/heads/'.length);
  if (!ref || ref.length > WORKFLOW_DISPATCH_LIMITS.max_ref_length || /[\x00-\x1f\x7f\s\\~^:?[]/.test(ref) || ref.includes('..') || ref.startsWith('/') || ref.endsWith('/')) {
    return fail(400, 'invalid_workflow_dispatch_policy', field);
  }
  if (!ref.replace(/\*/g, '').replace(/\//g, '').trim()) {
    return fail(400, 'invalid_workflow_dispatch_policy', field);
  }
  return ref;
}

/** Validates an administrator-configured `workflow_dispatch_policy` for event triggers or tasks. */
export function validateWorkflowDispatchPolicy(raw: unknown, field = 'workflow_dispatch_policy'): TaskWorkflowDispatchPolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(400, 'invalid_workflow_dispatch_policy', field);
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!['allowed_workflows', 'allowed_refs', 'max_dispatches'].includes(key)) {
      return fail(400, 'invalid_workflow_dispatch_policy', `${field}.${key}`);
    }
  }
  if (!Array.isArray(obj.allowed_workflows) || obj.allowed_workflows.length === 0 || obj.allowed_workflows.length > WORKFLOW_DISPATCH_LIMITS.max_allowed_workflows) {
    return fail(400, 'invalid_workflow_dispatch_policy', `${field}.allowed_workflows`);
  }
  const seenWf = new Set<string>();
  const allowedWorkflows: string[] = [];
  for (let i = 0; i < obj.allowed_workflows.length; i++) {
    const wf = normalizeWorkflowPath(obj.allowed_workflows[i], `${field}.allowed_workflows[${i}]`);
    if (!seenWf.has(wf.toLowerCase())) {
      seenWf.add(wf.toLowerCase());
      allowedWorkflows.push(wf);
    }
  }

  let allowedRefs: string[] | undefined;
  if (obj.allowed_refs !== undefined && obj.allowed_refs !== null) {
    if (!Array.isArray(obj.allowed_refs) || obj.allowed_refs.length > WORKFLOW_DISPATCH_LIMITS.max_allowed_refs) {
      return fail(400, 'invalid_workflow_dispatch_policy', `${field}.allowed_refs`);
    }
    if (obj.allowed_refs.length > 0) {
      const seenRef = new Set<string>();
      allowedRefs = [];
      for (let i = 0; i < obj.allowed_refs.length; i++) {
        const clean = validateAllowedRefPattern(obj.allowed_refs[i], `${field}.allowed_refs[${i}]`);
        if (!seenRef.has(clean)) {
          seenRef.add(clean);
          allowedRefs.push(clean);
        }
      }
    }
  }

  let maxDispatches: number = WORKFLOW_DISPATCH_LIMITS.default_max_dispatches;
  if (obj.max_dispatches !== undefined && obj.max_dispatches !== null) {
    if (
      typeof obj.max_dispatches !== 'number'
      || !Number.isSafeInteger(obj.max_dispatches)
      || obj.max_dispatches < 1
      || obj.max_dispatches > WORKFLOW_DISPATCH_LIMITS.max_dispatches_cap
    ) {
      return fail(400, 'invalid_workflow_dispatch_policy', `${field}.max_dispatches`);
    }
    maxDispatches = obj.max_dispatches;
  }

  return {
    allowed_workflows: allowedWorkflows,
    ...(allowedRefs?.length ? { allowed_refs: allowedRefs } : {}),
    max_dispatches: maxDispatches,
  };
}

export interface RecordBotWorkflowDispatchInput {
  repositoryId: string;
  taskId?: string | null;
  triggerId?: string | null;
  source?: BotWorkflowDispatchSource;
  dispatchKey: string;
  workflow: string;
  ref: string;
  inputsDigest?: string;
  state: 'inflight' | 'sent' | 'failed' | 'unknown';
  runId?: number | null;
  htmlUrl?: string | null;
  dispatchedAtMs: number;
}

function resolveDispatchSource(input: { source?: BotWorkflowDispatchSource; dispatchKey: string }): BotWorkflowDispatchSource {
  if (input.source) return input.source;
  if (input.dispatchKey.startsWith('schedule_guard:')) return 'schedule_guard';
  if (input.dispatchKey.startsWith('github_write:')) return 'github_write';
  return 'task';
}

function isScheduleGuardDispatchRow(row: Row): boolean {
  return String(row.source || '') === 'schedule_guard'
    || String(row.dispatch_key || '').startsWith('schedule_guard:');
}

/**
 * Records a platform-initiated `workflow_dispatch` (from `dispatch_workflow`, `github_write`, or `ActionsScheduleGuard`).
 * Task/github_write dispatches feed `exclude_bot_dispatched: true` anti-self-recursion, while `schedule_guard`
 * fallback dispatches keep `run_id` claim isolation without suppressing downstream event triggers.
 */
export async function recordBotWorkflowDispatch(store: Store, input: RecordBotWorkflowDispatchInput): Promise<string> {
  const id = `bwd_${randomId().slice(0, 16)}`;
  const nowIso = new Date(input.dispatchedAtMs).toISOString();
  const source = resolveDispatchSource(input);
  const normalizedWf = input.workflow.startsWith('.github/workflows/')
    ? input.workflow
    : input.workflow.includes('/')
      ? input.workflow
      : `.github/workflows/${input.workflow}`;
  const cleanRef = input.ref.replace(/^refs\/heads\//, '');
  await oldSql(store.pg).run(
    `INSERT INTO bot_workflow_dispatches
      (id, repository_id, task_id, trigger_id, source, dispatch_key, workflow, workflow_basename, ref,
       inputs_digest, state, run_id, html_url, dispatched_at_ms, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.repositoryId,
    input.taskId ?? null,
    input.triggerId ?? null,
    source,
    input.dispatchKey,
    normalizedWf,
    basenameOfWorkflow(normalizedWf),
    cleanRef,
    input.inputsDigest ?? '',
    input.state,
    input.runId ?? null,
    input.htmlUrl ?? null,
    input.dispatchedAtMs,
    nowIso,
    nowIso,
  );
  return id;
}

export interface BotDispatchMatch {
  dispatch_id: string;
  task_id: string | null;
  trigger_id: string | null;
  matched_by: 'run_id' | 'correlated';
}

/**
 * Determines whether an incoming `workflow_run` or `workflow_job` webhook corresponds to a
 * task/bot-initiated rerun `workflow_dispatch` recorded in `bot_workflow_dispatches` (excluding
 * `schedule_guard` delayed-schedule fallback runs, which substitute for native `on.schedule` runs
 * and must still reach downstream AI analysis event triggers).
 * Backfills `run_id` onto an unmatched dispatch row when correlated tightly so subsequent
 * `workflow_job` or redelivered webhooks match directly by `run_id`.
 */
export async function matchBotDispatchedWebhook(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
  nowMs = Date.now(),
  options: { resolvedJobMeta?: ResolvedWorkflowJobMetadata | null; scheduleGuardFallbackChecked?: boolean } = {},
): Promise<BotDispatchMatch | null> {
  if (event !== 'workflow_run' && event !== 'workflow_job') return null;
  const db = oldSql(store.pg);
  const p = payload as any;
  const runObj = event === 'workflow_run' ? p?.workflow_run : null;
  const jobObj = event === 'workflow_job' ? p?.workflow_job : null;
  const runIdRaw = runObj?.id ?? jobObj?.run_id ?? null;
  const runId = Number.isSafeInteger(Number(runIdRaw)) && Number(runIdRaw) > 0 ? Number(runIdRaw) : null;

  // 1. Exact run_id match against recorded dispatches.
  if (runId !== null) {
    const exact = await db.get(
      `SELECT id, task_id, trigger_id, source, dispatch_key
         FROM bot_workflow_dispatches
        WHERE repository_id=? AND run_id=? AND state IN ('inflight','sent','unknown')
        ORDER BY dispatched_at_ms DESC LIMIT 1`,
      repositoryId,
      runId,
    );
    if (exact) {
      if (isScheduleGuardDispatchRow(exact)) return null;
      return {
        dispatch_id: String(exact.id),
        task_id: exact.task_id ? String(exact.task_id) : null,
        trigger_id: exact.trigger_id ? String(exact.trigger_id) : null,
        matched_by: 'run_id',
      };
    }
    if (
      !options.scheduleGuardFallbackChecked
      && await db.get(
        `SELECT 1 FROM actions_schedule_guard_dispatches
          WHERE repository_id=? AND dispatch_run_id=? AND state IN ('inflight','dispatched','unknown')
          LIMIT 1`,
        repositoryId,
        runId,
      )
    ) {
      return null;
    }
  }

  // 2. Fallback correlation when GitHub returned 204 without run_id.
  // For workflow_run, require event === 'workflow_dispatch' so schedule/push runs on the same branch are never falsely excluded.
  if (event === 'workflow_run') {
    const triggerEvent = typeof runObj?.event === 'string' ? runObj.event.toLowerCase() : '';
    if (triggerEvent !== 'workflow_dispatch') return null;
  }

  const resolvedJobMeta = event === 'workflow_job'
    ? (options.resolvedJobMeta !== undefined ? options.resolvedJobMeta : await resolveWorkflowJobMetadata(store, repositoryId, payload))
    : null;
  // For workflow_job with known trigger_event from cached workflow_run metadata, skip non-workflow_dispatch runs.
  if (event === 'workflow_job' && resolvedJobMeta?.trigger_event && resolvedJobMeta.trigger_event !== 'workflow_dispatch') {
    return null;
  }

  const wfName = String(p?.workflow?.name || runObj?.name || jobObj?.workflow_name || resolvedJobMeta?.workflow_name || '');
  const wfPath = String(p?.workflow?.path || runObj?.path || resolvedJobMeta?.workflow_path || '');
  const branch = String(runObj?.head_branch || jobObj?.head_branch || '').trim();
  if (!branch) return null;

  const createdStr = typeof runObj?.created_at === 'string'
    ? runObj.created_at
    : typeof jobObj?.created_at === 'string'
      ? jobObj.created_at
      : typeof jobObj?.started_at === 'string'
        ? jobObj.started_at
        : '';
  const runCreatedMs = createdStr && !Number.isNaN(Date.parse(createdStr)) ? Date.parse(createdStr) : nowMs;

  // Look for recent unmatched task/github_write dispatches around the run's creation timestamp
  // (excluding schedule_guard fallback rows so delayed-schedule fallbacks are never suppressed).
  const windowMin = runCreatedMs - 10 * 60_000;
  const windowMax = runCreatedMs + 60_000;
  // ILIKE: SQLite's LIKE ignored the case of ASCII letters.
  const candidates = await db.all(
    `SELECT id, task_id, trigger_id, workflow, workflow_basename, ref, run_id, dispatched_at_ms
       FROM bot_workflow_dispatches
      WHERE repository_id=?
        AND run_id IS NULL
        AND source <> 'schedule_guard'
        AND dispatch_key NOT ILIKE 'schedule_guard:%'
        AND state IN ('inflight','sent','unknown')
        AND dispatched_at_ms BETWEEN ? AND ?
      ORDER BY dispatched_at_ms DESC
      LIMIT 20`,
    repositoryId,
    windowMin,
    windowMax,
  );
  if (!candidates.length) return null;

  // The bot's actor id is known once GitHub reported it (null until then: no comparison).
  const botActorId = (await resolveBotIdentity(store, repositoryId)).bot_actor_id;
  const webhookActorId = runObj?.triggering_actor?.id ?? runObj?.actor?.id ?? p?.sender?.id ?? null;
  // If we know BOTH the repository's bot actor_id AND the webhook's triggering actor_id and they differ,
  // this workflow_dispatch was started by a human or another account — do not treat it as bot-dispatched.
  if (botActorId && webhookActorId != null && String(botActorId) !== String(webhookActorId)) {
    return null;
  }

  const branchLower = branch.toLowerCase();
  const matched = candidates.find(row => {
    if (String(row.ref).toLowerCase() !== branchLower) return false;
    return matchesWorkflowPattern(wfName, wfPath, String(row.workflow_basename))
      || matchesWorkflowPattern(wfName, wfPath, String(row.workflow));
  });
  if (!matched) return null;

  if (runId !== null) {
    const claimed = await db.run(
      'UPDATE bot_workflow_dispatches SET run_id=?, updated_at=? WHERE id=? AND run_id IS NULL',
      runId,
      new Date(nowMs).toISOString(),
      String(matched.id),
    );
    // Another run's delivery may have claimed the candidate while the bot identity was read.
    if (!claimed.changes && Number((await db.get('SELECT run_id FROM bot_workflow_dispatches WHERE id=?', String(matched.id)))?.run_id) !== runId) return null;
  }
  return {
    dispatch_id: String(matched.id),
    task_id: matched.task_id ? String(matched.task_id) : null,
    trigger_id: matched.trigger_id ? String(matched.trigger_id) : null,
    matched_by: 'correlated',
  };
}

function sanitizeDispatchInputs(
  rawInputs: unknown,
  redactor: Redactor,
): { ok: true; inputs: Record<string, string> | undefined; digest: string } | { ok: false; error: string; detail: string } {
  if (rawInputs === undefined || rawInputs === null) {
    return { ok: true, inputs: undefined, digest: '' };
  }
  if (typeof rawInputs !== 'object' || Array.isArray(rawInputs)) {
    return { ok: false, error: 'invalid_arguments', detail: 'inputs must be a flat JSON object of string/number/boolean values.' };
  }
  const entries = Object.entries(rawInputs as Record<string, unknown>);
  if (entries.length > WORKFLOW_DISPATCH_LIMITS.max_inputs_keys) {
    return { ok: false, error: 'invalid_arguments', detail: `inputs supports at most ${WORKFLOW_DISPATCH_LIMITS.max_inputs_keys} keys.` };
  }
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (!k || k.length > 120 || /[\x00-\x1f\x7f]/.test(k)) {
      return { ok: false, error: 'invalid_arguments', detail: `Invalid input key "${k}".` };
    }
    if (!['string', 'number', 'boolean'].includes(typeof v)) {
      return { ok: false, error: 'invalid_arguments', detail: `Input "${k}" must be a string, number, or boolean.` };
    }
    const rawStr = String(v);
    if (rawStr.length > WORKFLOW_DISPATCH_LIMITS.max_input_value_length) {
      return { ok: false, error: 'invalid_arguments', detail: `Input "${k}" exceeds ${WORKFLOW_DISPATCH_LIMITS.max_input_value_length} characters.` };
    }
    if (redactor.contains(Buffer.from(rawStr, 'utf8'))) {
      return { ok: false, error: 'workflow_dispatch_secret_in_inputs', detail: `Input "${k}" contains a registered credential and was refused.` };
    }
    out[k] = rawStr;
  }
  const digestHex = createHash('sha256').update(JSON.stringify(out)).digest('hex');
  return { ok: true, inputs: entries.length ? out : undefined, digest: digestHex };
}

async function lookupDispatchedRunBestEffort(
  store: Store,
  github: GitHub,
  repositoryId: string,
  workflowBasename: string,
  ref: string,
  dispatchedAtMs: number,
  lookupDelayMs: number,
): Promise<{ runId: number; htmlUrl: string | null } | null> {
  const attempts = lookupDelayMs > 0 ? 2 : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0 && lookupDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, lookupDelayMs));
    }
    let listing: any;
    try {
      listing = await github.request(
        'GET',
        github.path(`/actions/workflows/${encodeURIComponent(workflowBasename)}/runs?event=workflow_dispatch&branch=${encodeURIComponent(ref)}&per_page=10`),
        undefined,
        true,
      );
    } catch {
      return null;
    }
    const runs = Array.isArray(listing?.workflow_runs) ? listing.workflow_runs : [];
    // The listed runs another dispatch already claimed, looked up by run rather than reading every claimed run id.
    const listedIds = runs.map((r: any) => Number(r?.id)).filter((id: number) => Number.isSafeInteger(id) && id > 0);
    const claimedIds = new Set(listedIds.length
      ? (await store.pg.sql`SELECT run_id FROM bot_workflow_dispatches
          WHERE repository_id=${repositoryId} AND run_id = ANY(${listedIds.map(String)}::bigint[])`).map(r => Number(r.run_id))
      : []);
    const matching = runs
      .filter((r: any) => {
        const id = Number(r?.id);
        if (!Number.isSafeInteger(id) || id < 1 || claimedIds.has(id)) return false;
        if (String(r?.head_branch || '').toLowerCase() !== ref.toLowerCase()) return false;
        const createdMs = typeof r?.created_at === 'string' ? Date.parse(r.created_at) : NaN;
        if (!Number.isNaN(createdMs) && createdMs < dispatchedAtMs - 15_000) return false;
        if (github.actorId && r?.triggering_actor?.id != null && String(r.triggering_actor.id) !== String(github.actorId)) {
          return false;
        }
        return true;
      })
      .sort((a: any, b: any) => Date.parse(String(b?.created_at || 0)) - Date.parse(String(a?.created_at || 0)));
    if (matching.length > 0) {
      const top = matching[0];
      return {
        runId: Number(top.id),
        htmlUrl: typeof top.html_url === 'string' && /^https:\/\//.test(top.html_url) ? top.html_url : null,
      };
    }
  }
  return null;
}

export interface ExecuteTaskWorkflowDispatchOptions {
  store: Store;
  task: Row;
  repository: Row;
  redactor: Redactor;
  guard: () => Promise<void>;
  apiUrl?: string;
  args: unknown;
  lookupDelayMs?: number;
  now?: () => number;
}

/**
 * Controlled tool executor for `dispatch_workflow` inside a project task.
 * Enforces narrow `workflow_dispatch` grant, immutable `allowed_workflows` & `allowed_refs`,
 * persistent per-task `max_dispatches` budget, idempotency by `key`, anti-self-recursion recording,
 * and best-effort `run_id` discovery for seamless `subscribe_event` handoff.
 */
export async function executeTaskWorkflowDispatch(opts: ExecuteTaskWorkflowDispatchOptions): Promise<Record<string, unknown>> {
  const { store, task, repository, guard, apiUrl, args } = opts;
  const repoId = String(task.repository_id);
  const taskId = String(task.id);

  if (!(await effectiveWrites(store, task)).includes('workflow_dispatch')) {
    const why = await heldWriteRefusal(store, task, 'workflow_dispatch');
    if (why && waitsForPermission(why.cause)) {
      await waitForPermission(store, task, 'workflow_dispatch', why);
    }
    return {
      error: 'delivery_not_granted',
      cause: why?.cause ?? 'not_granted',
      detail: why?.message ?? 'This task does not hold the workflow_dispatch write grant.',
    };
  }

  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { error: 'invalid_arguments', detail: 'dispatch_workflow requires workflow, ref, key, and reason.' };
  }
  const input = args as Record<string, unknown>;
  const key = typeof input.key === 'string' ? input.key.trim() : '';
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!key || key.length > WORKFLOW_DISPATCH_LIMITS.max_key_length || !reason || reason.length > WORKFLOW_DISPATCH_LIMITS.max_reason_length) {
    return { error: 'invalid_arguments', detail: 'dispatch_workflow requires non-empty key (<=120 chars) and reason (<=1000 chars).' };
  }

  const parsedTaskInput = (() => {
    try { return taskInput(store, task.input); } catch { return {}; }
  })();
  let policy: TaskWorkflowDispatchPolicy;
  try {
    policy = validateWorkflowDispatchPolicy(parsedTaskInput?.workflow_dispatch_policy);
  } catch {
    return {
      error: 'workflow_dispatch_policy_missing',
      detail: 'This task has no valid workflow_dispatch_policy (allowed_workflows) configured; controlled dispatch is refused fail-closed.',
    };
  }

  let normalizedWorkflow: string;
  try {
    normalizedWorkflow = normalizeWorkflowPath(input.workflow, 'workflow');
  } catch {
    return { error: 'invalid_arguments', detail: 'workflow must be a single .yml/.yaml filename or .github/workflows/<name>.yml.' };
  }
  if (!policy.allowed_workflows.some(w => w.toLowerCase() === normalizedWorkflow.toLowerCase())) {
    return {
      error: 'workflow_dispatch_workflow_forbidden',
      detail: `Workflow "${normalizedWorkflow}" is outside this task's allowed_workflows (${policy.allowed_workflows.join(', ')}).`,
    };
  }

  let cleanRef: string;
  try {
    cleanRef = normalizeDispatchRef(input.ref, 'ref');
  } catch {
    return { error: 'invalid_arguments', detail: 'ref must be a valid branch or tag name.' };
  }
  if (policy.allowed_refs?.length && !policy.allowed_refs.some(pat => matchesBranchPattern(cleanRef, pat))) {
    return {
      error: 'workflow_dispatch_ref_forbidden',
      detail: `Ref "${cleanRef}" is outside this task's allowed_refs (${policy.allowed_refs.join(', ')}).`,
    };
  }

  const redactor = registeredRedactor(store);
  for (const v of opts.redactor.values) redactor.add(v);
  const sanitizedInputs = sanitizeDispatchInputs(input.inputs, redactor);
  if (!sanitizedInputs.ok) {
    return { error: sanitizedInputs.error, detail: sanitizedInputs.detail };
  }

  const workflowBasename = basenameOfWorkflow(normalizedWorkflow);
  const triggerId = typeof parsedTaskInput?.event_trigger_id === 'string' ? parsedTaskInput.event_trigger_id : null;
  const nowMs = opts.now ? opts.now() : Date.now();
  const db = oldSql(store.pg);
  // The replay check, the budget count and the in-flight row commit together, one call of the task at a time: two calls
  // with one key, or for the last unit of the budget, never both dispatch. GitHub is called after the commit.
  const claim: { existing?: OldRow; used: number; dispatchId?: string } = await store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'bot_workflow_dispatches:task:' + taskId}, 0))`;
    // At most one row of a key is not failed (a call adds one only after the last one failed), and it is the newest one.
    // A row that is not failed sorts first whatever its timestamp, so a tie on dispatched_at_ms only picks among failed
    // rows and never changes what the caller sees.
    const existing = await db.get(
      "SELECT * FROM bot_workflow_dispatches WHERE task_id=? AND dispatch_key=? ORDER BY state = 'failed', dispatched_at_ms DESC LIMIT 1",
      taskId,
      key,
    );
    const used = Number(
      (await db.get("SELECT COUNT(*) AS count FROM bot_workflow_dispatches WHERE task_id=? AND state IN ('inflight','sent','unknown')", taskId))?.count ?? 0,
    );
    if (existing && existing.state !== 'failed') return { existing, used };
    if (used >= policy.max_dispatches) return { used };
    const dispatchId = await recordBotWorkflowDispatch(store, {
      repositoryId: repoId,
      taskId,
      triggerId,
      source: 'task',
      dispatchKey: key,
      workflow: normalizedWorkflow,
      ref: cleanRef,
      inputsDigest: sanitizedInputs.digest,
      state: 'inflight',
      dispatchedAtMs: nowMs,
    });
    return { dispatchId, used };
  });
  const existing = claim.existing;
  if (existing?.state === 'sent') {
    const dispatchedIso = new Date(Number(existing.dispatched_at_ms)).toISOString();
    const runId = existing.run_id != null ? Number(existing.run_id) : null;
    return {
      ok: true,
      replayed: true,
      dispatch_id: String(existing.id),
      workflow: String(existing.workflow),
      ref: String(existing.ref),
      key,
      dispatched_at: dispatchedIso,
      dispatched_at_ms: Number(existing.dispatched_at_ms),
      run_id: runId,
      html_url: existing.html_url ? String(existing.html_url) : null,
      remaining_dispatches: Math.max(0, policy.max_dispatches - claim.used),
      subscribe_hint: {
        events: ['workflow_run'],
        workflow: String(existing.workflow_basename),
        branch: String(existing.ref),
        trigger_event: 'workflow_dispatch',
        ...(runId ? { run_id: runId } : { created_after: dispatchedIso }),
      },
    };
  }
  if (existing) {
    return {
      error: 'workflow_dispatch_status_unknown',
      dispatch_id: String(existing.id),
      detail: 'A previous dispatch with this key is still in flight or has unknown GitHub confirmation. Inspect GitHub via github_read before dispatching with a new key.',
    };
  }
  const usedBefore = claim.used;
  const dispatchId = claim.dispatchId;
  if (dispatchId === undefined) {
    return {
      error: 'workflow_dispatch_budget_exhausted',
      used: usedBefore,
      max_dispatches: policy.max_dispatches,
      detail: `This task has reached its controlled workflow_dispatch budget (${usedBefore}/${policy.max_dispatches}).`,
    };
  }

  const github = new GitHub(store, repository, redactor, guard, apiUrl);
  github.purpose = 'workflow_dispatch';
  try {
    await github.connect(true, undefined, { actions: 'write' });
    await guard();
    // Re-check live write permission right before sending.
    if (!(await effectiveWrites(store, task)).includes('workflow_dispatch')) {
      await db.run("UPDATE bot_workflow_dispatches SET state='failed', updated_at=? WHERE id=?", new Date().toISOString(), dispatchId);
      const why = await heldWriteRefusal(store, task, 'workflow_dispatch');
      if (why && waitsForPermission(why.cause)) await waitForPermission(store, task, 'workflow_dispatch', why);
      stop('delivery_not_granted', 'waiting_permission');
    }

    const requestBody: Record<string, unknown> = {
      ref: cleanRef,
      return_run_details: true,
      ...(sanitizedInputs.inputs ? { inputs: sanitizedInputs.inputs } : {}),
    };
    const response = await github.request(
      'POST',
      github.path(`/actions/workflows/${encodeURIComponent(workflowBasename)}/dispatches`),
      requestBody,
    );

    let runId: number | null = Number.isSafeInteger(Number(response?.workflow_run_id)) && Number(response.workflow_run_id) > 0
      ? Number(response.workflow_run_id)
      : null;
    let htmlUrl: string | null = typeof response?.html_url === 'string' && /^https:\/\//.test(response.html_url)
      ? response.html_url
      : typeof response?.run_url === 'string' && /^https:\/\//.test(response.run_url)
        ? response.run_url
        : null;

    if (runId === null) {
      const found = await lookupDispatchedRunBestEffort(
        store,
        github,
        repoId,
        workflowBasename,
        cleanRef,
        nowMs,
        opts.lookupDelayMs ?? 1200,
      );
      if (found) {
        runId = found.runId;
        htmlUrl = htmlUrl ?? found.htmlUrl;
      }
    }

    const dispatchedIso = new Date(nowMs).toISOString();
    const actingRole = await taskActingRole(store, task);
    // The audit commits with the receipt it reports.
    await store.pg.transaction(async () => {
      await db.run(
        "UPDATE bot_workflow_dispatches SET state='sent', run_id=?, html_url=?, updated_at=? WHERE id=?",
        runId,
        htmlUrl,
        new Date().toISOString(),
        dispatchId,
      );
      store.audit(
        'role:' + actingRole,
        'actions.workflow_dispatch',
        `${normalizedWorkflow}@${cleanRef}${runId ? ` #${runId}` : ''} (${reason.slice(0, 120)})`,
        repoId,
      );
    });

    const usedAfter = usedBefore + 1;
    return {
      ok: true,
      dispatch_id: dispatchId,
      workflow: normalizedWorkflow,
      ref: cleanRef,
      key,
      dispatched_at: dispatchedIso,
      dispatched_at_ms: nowMs,
      run_id: runId,
      html_url: htmlUrl,
      remaining_dispatches: Math.max(0, policy.max_dispatches - usedAfter),
      subscribe_hint: {
        events: ['workflow_run'],
        workflow: workflowBasename,
        branch: cleanRef,
        trigger_event: 'workflow_dispatch',
        ...(runId ? { run_id: runId } : { created_after: dispatchedIso }),
      },
    };
  } catch (error) {
    if (error instanceof TaskError) {
      const unknown = error.code === 'github_response_unknown';
      await db.run(
        'UPDATE bot_workflow_dispatches SET state=?, updated_at=? WHERE id=?',
        unknown ? 'unknown' : 'failed',
        new Date().toISOString(),
        dispatchId,
      );
      if (error.code === 'github_rate_limited') throw error;
      await guard();
      return {
        error: error.code,
        dispatch_id: dispatchId,
        detail: redactor.text(error.detail || 'GitHub refused workflow_dispatch.'),
        ...(unknown ? { instruction: 'The dispatch may have reached GitHub. Inspect GitHub via github_read before dispatching again.' } : {}),
      };
    }
    await db.run("UPDATE bot_workflow_dispatches SET state='failed', updated_at=? WHERE id=?", new Date().toISOString(), dispatchId);
    throw error;
  } finally {
    await github.revokeTokens('workflow_dispatch');
  }
}
