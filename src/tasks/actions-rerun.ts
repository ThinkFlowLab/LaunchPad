import type { Store, Row } from '../storage/database.js';
import { taskInput as inputOf } from '../storage/payloads.js';
import { stop, TaskError, type Redactor } from '../agent/common.js';
import { GitHub } from '../github/client.js';
import { Publisher } from '../github/publisher.js';
import { taskActingRole } from './management.js';
import { effectiveWrites, heldWriteRefusal, waitForPermission, waitsForPermission } from './grants.js';

/** Controlled single rerun of a failed Actions run (#1122). */
export const rerunFailedRunTool = {
  type: 'function',
  function: {
    name: 'rerun_failed_run',
    description: 'Request a controlled single rerun of failed jobs for a GitHub Actions workflow run when every failed job failed due to an external/transient cause. Enforces a single rerun budget per run and the issue tier from the project\'s capability ceiling and the task\'s sources.',
    parameters: {
      type: 'object',
      properties: {
        run_id: { type: 'integer', minimum: 1 },
        job_ids: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 1 } },
        reason: { type: 'string' },
        evidence: { type: 'array', minItems: 1, items: { type: 'string' } },
        key: { type: 'string', maxLength: 120 },
      },
      required: ['job_ids', 'reason', 'evidence'],
      additionalProperties: false,
    },
  },
};

interface TaskActionsRerunOptions {
  store: Store;
  task: Row;
  repository: Row;
  redactor: Redactor;
  guard: () => Promise<void>;
  apiUrl?: string;
  scope: string;
  args: any;
}

/** The task router checks the grant and ceiling first. Recheck the grant immediately before sending. */
export async function executeTaskActionsRerun(options: TaskActionsRerunOptions) {
  const { store, task, repository, redactor, guard, apiUrl, scope, args } = options;
  if (
    !args ||
    typeof args !== 'object' ||
    !Array.isArray(args.job_ids) ||
    !args.job_ids.length ||
    args.job_ids.some((id: unknown) => !Number.isSafeInteger(id) || Number(id) < 1) ||
    typeof args.reason !== 'string' ||
    !args.reason.trim() ||
    !Array.isArray(args.evidence) ||
    !args.evidence.length ||
    args.evidence.some((e: unknown) => typeof e !== 'string' || !e.trim())
  ) {
    return { error: 'invalid_arguments', detail: 'rerun_failed_run requires job_ids, reason, and evidence log lines.' };
  }
  const taskInput = (() => { try { return inputOf(store, task.input); } catch { return {}; } })();
  const runId = args.run_id !== undefined ? Number(args.run_id) : Number(taskInput.run_id ?? 0);
  if (!Number.isSafeInteger(runId) || runId < 1) {
    return { error: 'invalid_arguments', detail: 'rerun_failed_run requires a positive integer run_id.' };
  }
  const failure = taskInput.actions_failure;
  if (failure && runId !== taskInput.run_id) return { error: 'actions_run_identity_changed', detail: 'The requested run differs from the failure assigned to this task.' };
  const canRerun = async () => (await effectiveWrites(store, task)).includes('actions_rerun');
  // The project's rerun ledger (github_effects, in PostgreSQL) and legacy Actions scan receipts.
  const alreadyRerun = async () => (await store.pg.sql`SELECT 1 FROM github_effects e JOIN tasks t ON t.id=e.task_id
         WHERE t.repository_id=${String(task.repository_id)} AND e.kind='rerun' AND e.state IN ('inflight','unknown','recheck','sent')
           AND task_history_json(e.request)->>'run_id'=${String(runId)} LIMIT 1`).length > 0
    || (await store.pg.sql`SELECT 1 FROM actions_failure_runs WHERE repository_id=${String(task.repository_id)} AND run_id=${runId}
          AND retry_state IN ('sending','sent','unknown','denied') LIMIT 1`).length > 0;
  const spent = () => ({ error: 'rerun_budget_exhausted', run_id: runId, detail: `Run ${runId} already used its single rerun budget.` });
  if (await alreadyRerun()) return spent();
  const github = new GitHub(store, repository, redactor, guard, apiUrl);
  github.purpose = 'actions_rerun';
  try {
    await github.connect(true, undefined, { actions: 'write' });
    if (failure) {
      const live = await github.request('GET', github.path(`/actions/runs/${runId}`));
      if (live.id !== runId || live.run_attempt !== failure.attempt || live.head_sha !== failure.head_sha ||
          live.status !== 'completed' || live.conclusion !== 'failure') {
        return { error: 'actions_attempt_identity_changed', run_id: runId, detail: 'The assigned attempt is no longer the latest completed failure.' };
      }
    }
    if (await alreadyRerun()) return spent();
    const publisher = new Publisher(store, github, task, guard, undefined, () => {}, async () => {
      if (!await canRerun()) {
        const why = await heldWriteRefusal(store, task, 'actions_rerun');
        if (why && waitsForPermission(why.cause)) await waitForPermission(store, task, 'actions_rerun', why);
        stop('delivery_not_granted', 'waiting_permission');
      }
    }, scope);
    const path = github.path(`/actions/runs/${runId}/rerun-failed-jobs`);
    let sent = false;
    try {
      await publisher.effect(
        `rerun:${runId}`,
        'rerun',
        { run_id: runId, job_ids: args.job_ids, reason: args.reason.trim() },
        async () => {
          const response = await github.request('POST', path, {});
          sent = true;
          return response;
        },
        async () => null,
      );
    } catch (error) {
      // A call for the same run at once claimed the rerun first (an earlier unknown one was refused above): its budget is spent.
      if (error instanceof TaskError && error.code === 'github_publication_unknown' && await alreadyRerun()) return spent();
      throw error;
    }
    // A concurrent call can finish after our budget check. Reusing its receipt is not a second send.
    if (!sent) return spent();
    store.audit('role:' + await taskActingRole(store, task), 'actions.rerun', String(runId), String(task.repository_id));
    return { ok: true, run_id: runId, rerun_requested: true };
  } finally {
    await github.revokeTokens('actions_rerun');
  }
}
