import { readDevelopmentCandidate } from '../storage/task-payload-blobs.js';
import type { Store, Row } from '../storage/database.js';
import { blobValue, historyData, taskInput } from '../storage/payloads.js';
import { stop, sha } from '../agent/common.js';
import { changedWorkflowPaths, isWorkflowPath } from '../github/workflow-changes.js';
import { liveRoleConfiguration } from '../roles/definition.js';
import { permitsTool } from '../roles/permissions.js';
import { assertManagedExecution, assertTaskExternalEffect, sourceTiers, taskToolAllowed } from './management.js';
import { currentProjectRefusal, grantedWrites, pullRequestQaRequired, sourceRefusal, waitForPermission, waitsForPermission } from './grants.js';
import { readPolicy } from '../projects/repo/configuration.js';
import { taskPermissions } from './configuration.js';
import { stopAboveCeiling } from '../projects/ceiling.js';
import { oldRows } from './repo/shape.js';

export const isRequestedTask = (task: { kind?: unknown }) => ['task.request', 'task.development'].includes(String(task.kind ?? ''));

/** Whether a task or bot PR revision targets `.github/workflows/` or CI gates. */
export const workflowChanges = async (
  task: { repository_id?: unknown; kind?: unknown; object_number?: unknown; input?: unknown; summary?: unknown },
  store?: Store,
  visited = new Set<string>(),
): Promise<boolean> => {
  try {
    // With a store, values kept as blobs (#1403) are read back; the changed files are a blob over 2 KiB.
    const input = store ? taskInput(store, task.input) : JSON.parse(String(task.input || '{}'));
    const files = store ? blobValue(store, input?.files) : input?.files;
    if (input?.workflow_changes) return true;
    // 1. Deterministic PR diff files recorded on the task (development.pr in engine.ts or PR target in request.ts).
    if (Array.isArray(input?.workflow_files) && input.workflow_files.some((p: unknown) => isWorkflowPath(p))) return true;
    if (Array.isArray(files) && files.some((f: any) => isWorkflowPath(f?.filename) || isWorkflowPath(f?.previous_filename))) return true;
    // 2. Deterministic parent/source task linkage for bot PR revisions (handles default goal "Revise bot PR #N: <title>").
    const repoId = task.repository_id != null ? String(task.repository_id) : '';
    const prNumber =
      String(task.kind ?? '').endsWith('.pr') && Number.isSafeInteger(Number(task.object_number))
        ? Number(task.object_number)
        : input?.target?.type === 'pr' && Number.isSafeInteger(Number(input.target.number))
          ? Number(input.target.number)
          : Number.isSafeInteger(Number(input?.bot_pr?.number))
            ? Number(input.bot_pr.number)
            : null;
    if (store && repoId && prNumber != null && prNumber > 0) {
      const [owned] = await store.pg.sql`SELECT source_task_id FROM bot_pull_requests WHERE repository_id=${repoId} AND number=${prNumber}`;
      if (owned?.source_task_id && !visited.has(String(owned.source_task_id))) {
        const sourceId = String(owned.source_task_id);
        visited.add(sourceId);
        // Check pushed branch history and task result first; retain read-only fallback for pre-upgrade development_candidates.
        try {
          const pushRows = await store.pg.sql`SELECT data FROM task_history WHERE task_id=${sourceId} AND type='branch_pushed' ORDER BY id DESC LIMIT 10`;
          for (const row of pushRows) {
            const parsed = JSON.parse(await historyData(store, row));
            if (Array.isArray(parsed?.workflow_files) && parsed.workflow_files.some((p: unknown) => isWorkflowPath(p))) return true;
          }
        } catch { /* ignore */ }
        try {
          const candidate = await readDevelopmentCandidate(store, sourceId, true);
          if (candidate && changedWorkflowPaths(candidate.files ?? [], candidate.snapshot_files ?? []).length) return true;
        } catch { /* ignore */ }
        const [sourceTask] = oldRows(await store.pg.sql`SELECT repository_id,kind,object_number,input,summary,result FROM tasks WHERE id=${sourceId}`);
        if (sourceTask?.result) {
          try {
            const parsedRes = JSON.parse(String(sourceTask.result));
            if (parsedRes?.workflows_touched === true || (Array.isArray(parsedRes?.workflow_files) && parsedRes.workflow_files.some((p: unknown) => isWorkflowPath(p)))) return true;
          } catch { /* ignore */ }
        }
        if (sourceTask && await workflowChanges(sourceTask, store, visited)) return true;
      }
    }
    // 3. Explicit task contract scope / request / goal / summary references.
    const scope = Array.isArray(input?.contract?.scope) ? input.contract.scope : [];
    if (scope.some((item: unknown) => isWorkflowPath(item) || (typeof item === 'string' && /\.github\/workflows/i.test(item)))) return true;
    const texts = [input?.request, input?.contract?.goal, task.summary];
    if (texts.some(text => typeof text === 'string' && /(?:\.github\/workflows|layered-ci-gates)/i.test(text))) return true;
    return false;
  } catch {
    return false;
  }
};

export const genericTask = (task: Row) => task.kind === 'task.request' && JSON.parse(task.input || '{}').generic === true;

export const softwareRequest = (task: Row) => {
  const input = JSON.parse(task.input || '{}');
  return isRequestedTask(task) && (genericTask(task) ? input.delivery === 'pull_request' : input.contract?.endpoint === 'reviewable_pull_request');
};

export async function pullRequestRefusal(store: Store, task: Row): Promise<{ code: string; state: 'waiting_permission' | 'waiting_configuration'; message: string; missing: string } | null> {
  const origin = await assertManagedExecution(store, task);
  const project = await currentProjectRefusal(store, String(task.repository_id), 'pull_request');
  if (project) {
    return {
      code: project.code,
      state: project.code === 'capability_ceiling' ? 'waiting_permission' : 'waiting_configuration',
      message: project.message,
      missing: project.code === 'capability_ceiling' ? 'capability_ceiling:develop' : 'development_switch',
    };
  }
  if (!((await grantedWrites(store, String(task.id))) ?? []).includes('pull_request')) {
    return {
      code: 'delivery_not_granted',
      state: 'waiting_permission',
      message: '这个任务没有被授予开 PR（pull_request）；Manager 可以用 grant_writes 授予，或改为 submit_report 交报告。',
      missing: 'grant:pull_request',
    };
  }
  const source = sourceRefusal(await sourceTiers(store, task), 'pull_request');
  if (source) return { ...source, state: 'waiting_permission', missing: 'source:pull_request' };
  if (origin?.executor_role) {
    const executor = (await liveRoleConfiguration(store, task.repository_id)).roles.find(r => r.role_id === origin.executor_role && r.enabled);
    if (!executor || !(permitsTool(executor.permissions, 'write_file') && await taskToolAllowed(store, task, executor.role_id, 'write_file'))) {
      return {
        code: 'task_pull_request_forbidden',
        state: 'waiting_permission',
        message: '执行角色必须能修改虚拟电脑中的代码；任务管理或委派不能增加这项能力。',
        missing: 'executor:write_file',
      };
    }
  }
  return null;
}

export async function assertRequestPullRequest(store: Store, task: Row): Promise<void> {
  if (genericTask(task)) {
    const refusal = await pullRequestRefusal(store, task);
    if (refusal) {
      // Granted but above the ceiling or a source's tier (#1540): the task goes on by itself once that is raised.
      if (waitsForPermission(refusal.code)) await waitForPermission(store, task, 'pull_request', { cause: refusal.code, missing: refusal.missing, message: refusal.message });
      stop(refusal.code, refusal.state, refusal.message);
    }
    return;
  }
  const origin = await assertManagedExecution(store, task);
  const policy = await readPolicy(store, String(task.repository_id));
  if (!softwareRequest(task) || !policy?.enabled) stop('task_software_disabled', 'waiting_configuration');
  await stopAboveCeiling(store, task.repository_id, 'develop', 'capability_ceiling', policy);
  const writes = (await taskPermissions(store, task)).writes;
  if (!writes.includes('code') || !writes.includes('pull_request')) {
    stop('task_pull_request_forbidden', 'waiting_permission', '这类任务的写入被收窄为不含修改代码和交付 PR。');
  }
  if (origin?.executor_role) {
    const executor = (await liveRoleConfiguration(store, task.repository_id)).roles.find(r => r.role_id === origin.executor_role && r.enabled);
    if (!executor || !(permitsTool(executor.permissions, 'write_file') && await taskToolAllowed(store, task, executor.role_id, 'write_file'))) {
      stop('task_pull_request_forbidden', 'waiting_permission', '执行角色必须能修改虚拟电脑中的代码；任务管理或委派不能增加这项能力。');
    }
  }
  await assertTaskExternalEffect(store, task, 'pull_request');
}

const QA_ON_POLICY_HASH = sha('pull_request_qa:on');
const QA_OFF_POLICY_HASH = sha('pull_request_qa:off');

export async function requestPolicyHash(store: Store, task: Row): Promise<string> {
  return await pullRequestQaRequired(store, String(task.repository_id)) ? QA_ON_POLICY_HASH : QA_OFF_POLICY_HASH;
}

export async function policyHashSatisfies(store: Store, task: Row, hash: unknown): Promise<boolean> {
  if (typeof hash !== 'string' || !hash) return false;
  if (await pullRequestQaRequired(store, String(task.repository_id))) return hash === QA_ON_POLICY_HASH;
  return hash === QA_ON_POLICY_HASH || hash === QA_OFF_POLICY_HASH;
}
