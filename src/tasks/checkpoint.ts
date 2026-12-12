import type { Store, Row } from '../storage/database.js';
import { storedInput, taskInput } from '../storage/payloads.js';
import type { Workspace } from '../agent/workspace.js';
import { randomId } from '../core/security.js';
import { TaskRecords } from './service.js';
import { stop, TaskError } from '../agent/common.js';
import { readTask, updateTask } from './repo/tasks.js';

/** Maximum consecutive restore attempts for a single checkpoint or inherited artifact before converging. */
export const MAX_CHECKPOINT_RESTORE_ATTEMPTS = 3;

export interface RestoreClassification {
  permanent: boolean;
  code: string;
  reason: string;
  detail: string;
}

export interface RestoreCheckpointResult {
  restored: boolean;
  alreadyRestored?: boolean;
  cleared?: boolean;
  clearedIntegration?: boolean;
  reason?: string;
}

export interface InheritedArtifactParams {
  parentTaskId: string;
  candidateId: string;
  sourceWorkspaceId: string;
  sha: string;
  treeSha: string;
}

const PERMANENT_RESTORE_REASON: Record<string, string> = {
  invalid_recovery_source: 'checkpoint_source_missing',
  recovery_commit_missing: 'checkpoint_commit_missing',
  recovery_snapshot_mismatch: 'checkpoint_snapshot_mismatch',
  invalid_recovery_snapshot: 'invalid_recovery_snapshot',
  invalid_runner_request: 'invalid_recovery_snapshot',
};

const TRANSIENT_RESTORE_CODES = new Set([
  'manager_unavailable',
  'execution_interrupted',
  'workspace_unavailable',
  'operation_interrupted',
  'git_worktree_busy',
  'environment_not_ready',
  'runner_not_ready',
  'container_missing',
  'recovery_required',
  'docker_timeout',
  'runner_failed',
  'runner_closed',
  'manager_not_ready',
  'node_offline',
  'node_disconnected',
]);

const HEX48_RE = /^[a-f0-9]{48}$/;
const HEX40_RE = /^[a-f0-9]{40}$/;

function validRecoveryParams(sourceWorkspaceId: unknown, sha: unknown, treeSha: unknown): boolean {
  return HEX48_RE.test(String(sourceWorkspaceId || ''))
    && HEX40_RE.test(String(sha || ''))
    && HEX40_RE.test(String(treeSha || ''));
}

function checkpointSummary(saved: Record<string, any>) {
  return {
    source_workspace_id: saved.source_workspace_id,
    base_sha: saved.base_sha,
    revision: saved.revision,
    sha: saved.sha,
    tree_sha: saved.tree_sha,
    ...(saved.base_tree ? { base_tree: saved.base_tree } : {}),
    ...(saved.created_at ? { created_at: saved.created_at } : {}),
  };
}

function sameRecovery(current: any, target: any): boolean {
  return Boolean(
    current && target
    && current.source_workspace_id === target.source_workspace_id
    && current.sha === target.sha
    && current.tree_sha === target.tree_sha,
  );
}

async function saveTaskInput(store: Store, task: Row, next: Record<string, any>): Promise<void> {
  await updateTask(store, String(task.id), { input: task.input = await storedInput(store, next, String(task.repository_id)), updated_at: new Date().toISOString() });
}

/** The task's input as it is now, read with its row locked: a read-modify-write of the input runs in a transaction. */
async function lockedTask(store: Store, task: Row): Promise<Row> {
  return (await readTask(store, String(task.id), true))!;
}

/**
 * Classifies a `workspace_restore` error into a permanent missing/invalid snapshot vs a transient environment/transport
 * failure. Compatible with both structured runner responses (`permanent` + specific `error`) and legacy runner images
 * that return `error: 'runner_operation_failed'` with the cause inside `detail`.
 */
export function classifyRestoreError(result: { error?: unknown; permanent?: unknown; detail?: unknown }): RestoreClassification {
  const code = typeof result?.error === 'string' && result.error ? result.error : 'runner_operation_failed';
  const detail = typeof result?.detail === 'string' ? result.detail : '';
  if (result?.permanent === false || TRANSIENT_RESTORE_CODES.has(code)) {
    return { permanent: false, code, reason: code, detail };
  }
  if (code in PERMANENT_RESTORE_REASON) {
    return { permanent: true, code, reason: PERMANENT_RESTORE_REASON[code]!, detail };
  }
  if (result?.permanent === true) {
    return { permanent: true, code, reason: 'checkpoint_source_missing', detail };
  }
  if (/\bgit_worktree_busy\b/i.test(detail)) {
    return { permanent: false, code: 'git_worktree_busy', reason: 'git_worktree_busy', detail };
  }
  if (/\binvalid_recovery_snapshot\b/i.test(detail)) {
    return { permanent: true, code: 'invalid_recovery_snapshot', reason: 'invalid_recovery_snapshot', detail };
  }
  if (/\brecovery_snapshot_mismatch\b/i.test(detail)) {
    return { permanent: true, code: 'recovery_snapshot_mismatch', reason: 'checkpoint_snapshot_mismatch', detail };
  }
  if (/\binvalid_recovery_source\b|does not appear to be a git repository|not a git repository/i.test(detail)) {
    return { permanent: true, code: 'invalid_recovery_source', reason: 'checkpoint_source_missing', detail };
  }
  if (/\brecovery_commit_missing\b|not our ref|couldn't find remote ref|unadvertised object|not a valid object name|\bbad object\b|unknown revision|unable to read tree/i.test(detail)) {
    return { permanent: true, code: 'recovery_commit_missing', reason: 'checkpoint_commit_missing', detail };
  }
  return { permanent: false, code, reason: code, detail };
}

async function executeWorkspaceRestore(
  workspace: Workspace,
  key: string,
  params: { source_workspace_id: string; sha: string; tree_sha: string },
): Promise<{ ok: true; result: any } | { ok: false; classification: RestoreClassification }> {
  if (!validRecoveryParams(params.source_workspace_id, params.sha, params.tree_sha)) {
    return {
      ok: false,
      classification: {
        permanent: true,
        code: 'invalid_recovery_snapshot',
        reason: 'invalid_recovery_snapshot',
        detail: 'invalid_recovery_snapshot: malformed source_workspace_id, sha, or tree_sha',
      },
    };
  }
  let restored: any;
  try {
    restored = await workspace.call(key, {
      type: 'workspace_restore',
      source_workspace_id: params.source_workspace_id,
      sha: params.sha,
      tree_sha: params.tree_sha,
    });
  } catch (error) {
    if (error instanceof TaskError && error.code === 'execution_interrupted') {
      const detail = String(error.detail || error.message || 'execution_interrupted');
      const nested = /\(([a-z0-9_]+)\)\s*$/i.exec(detail)?.[1] || 'execution_interrupted';
      return {
        ok: false,
        classification: { permanent: false, code: nested, reason: nested, detail },
      };
    }
    if (error instanceof TaskError && error.code === 'invalid_runner_request') {
      return {
        ok: false,
        classification: {
          permanent: true,
          code: 'invalid_runner_request',
          reason: 'invalid_recovery_snapshot',
          detail: String(error.detail || error.message || 'invalid_runner_request'),
        },
      };
    }
    throw error;
  }
  if (!restored?.error) return { ok: true, result: restored };
  return { ok: false, classification: classifyRestoreError(restored) };
}

/** A progress checkpoint retains unpublished code/artifacts without pretending they passed acceptance. */
export async function checkpoint(store:Store,task:Row,workspace:Workspace){
  // A task that holds no worktree yet (#769) has changed nothing to save: finalizing would bind one only to find it empty,
  // for example when its Manager stops before delegating.
  const plan=await workspace.plannedWorktree?.();if(plan&&plan.state!=='bound')return null;
  const input=taskInput(store, (await readTask(store,String(task.id)))!.input),records=new TaskRecords(store);
  const revision=(await records.get(task.id)).revision;
  const snapshot=await workspace.artifact('checkpoint:'+randomId());
  const recovery={source_workspace_id:task.workspace_id,base_sha:input.snapshot_sha||task.head_sha,revision,
    sha:snapshot.local_sha,tree_sha:snapshot.tree_sha,base_tree:input.source_tree||input.snapshot_tree,created_at:new Date().toISOString()};
  await records.atomic(async()=>{
    await records.assertClaim(task.id,task.claim_token);
    const current=await lockedTask(store,task);
    if((await records.get(task.id)).revision!==revision||current.workspace_id!==task.workspace_id)return stop('checkpoint_context_changed','retry_wait','保存进度时需求版本或工作区已变化。');
    const saved=taskInput(store,current.input);
    const integration=saved.integration&&recovery.base_tree?{...saved.integration,state:'pending',source_workspace_id:recovery.source_workspace_id,sha:recovery.sha,tree_sha:recovery.tree_sha,base_tree:recovery.base_tree,previous_base:recovery.base_sha}:saved.integration;
    await updateTask(store,String(task.id),{input:await storedInput(store,{...saved,recovery,...(integration?{integration}:{})},String(task.repository_id)),updated_at:new Date().toISOString()});
    await records.history(task.id,'artifact_checkpoint',recovery);
  });return recovery;
}

export async function restoreCheckpoint(store:Store,task:Row,workspace:Workspace,baseSha:string):Promise<RestoreCheckpointResult>{
  const input=taskInput(store, (await readTask(store,String(task.id)))!.input),saved=input.recovery;
  if(!saved||saved.source_workspace_id===task.workspace_id)return {restored:false};
  if(saved.restored_workspace_id&&saved.restored_workspace_id===task.workspace_id)return {restored:true,alreadyRestored:true};
  const records=new TaskRecords(store);
  const owned=(await store.pg.sql`SELECT 1 FROM task_history WHERE task_id=${String(task.id)} AND type='artifact_checkpoint' AND task_history_field(data,'source_workspace_id')=${saved.source_workspace_id??null}::text
    AND task_history_field(data,'sha')=${saved.sha??null}::text AND task_history_field(data,'tree_sha')=${saved.tree_sha??null}::text LIMIT 1`).length>0;
  if(!owned){await records.history(task.id,'checkpoint_not_restored',{reason:'checkpoint_ownership_unverified'});return {restored:false,reason:'checkpoint_ownership_unverified'};}
  if(saved.revision!==(await records.get(task.id)).revision||saved.base_sha!==baseSha){await records.history(task.id,'checkpoint_not_restored',{reason:'contract_or_base_changed',checkpoint:checkpointSummary(saved)});return {restored:false,reason:'contract_or_base_changed'};}

  const priorFailures=Number.isSafeInteger(saved.restore_failures)&&saved.restore_failures>0?saved.restore_failures:0;
  const priorAttempts=Number.isSafeInteger(saved.restore_attempts)&&saved.restore_attempts>0?saved.restore_attempts:priorFailures;
  const opKey=priorAttempts===0?'restore:'+saved.sha:`restore:${saved.sha}:retry:${priorAttempts}`;
  const outcome=await executeWorkspaceRestore(workspace,opKey,{
    source_workspace_id:String(saved.source_workspace_id||''),
    sha:String(saved.sha||''),
    tree_sha:String(saved.tree_sha||''),
  });

  if(outcome.ok){
    await records.atomic(async()=>{
      await records.assertClaim(task.id,task.claim_token);
      const current=await lockedTask(store,task);
      const latest=taskInput(store,current.input);
      if(sameRecovery(latest.recovery,saved)){
        const nextRecovery={...latest.recovery,restored_workspace_id:task.workspace_id,restore_failures:0,restore_attempts:priorAttempts+1};
        delete nextRecovery.last_restore_error;
        await saveTaskInput(store,task,{...latest,recovery:nextRecovery});
      }
      await records.history(task.id,'checkpoint_restored',{...checkpointSummary(saved),workspace_id:task.workspace_id});
    });
    return {restored:true};
  }

  const {classification}=outcome;
  const failures=priorFailures+1;
  const attempts=priorAttempts+1;
  const exhausted=!classification.permanent&&failures>=MAX_CHECKPOINT_RESTORE_ATTEMPTS;

  if(classification.permanent||exhausted){
    const reason=classification.permanent?classification.reason:'checkpoint_restore_exhausted';
    let clearedIntegration=false;
    await records.atomic(async()=>{
      await records.assertClaim(task.id,task.claim_token);
      const current=await lockedTask(store,task);
      const latest=taskInput(store,current.input);
      const next={...latest};
      if(sameRecovery(next.recovery,saved))delete next.recovery;
      if(next.integration&&next.integration.state==='pending'&&next.integration.source_workspace_id===saved.source_workspace_id){
        delete next.integration;
        clearedIntegration=true;
        await store.pg.sql`UPDATE task_merge_requests SET state='blocked',error=${'integration_source_missing'},updated_at=now() WHERE task_id=${String(task.id)} AND state='integrating'`;
      }
      await saveTaskInput(store,task,next);
      await records.history(task.id,'checkpoint_not_restored',{
        reason,
        error:classification.code,
        detail:classification.detail,
        permanent:classification.permanent,
        failures,
        max_attempts:MAX_CHECKPOINT_RESTORE_ATTEMPTS,
        cleared_integration:clearedIntegration,
        base_sha:baseSha,
        checkpoint:checkpointSummary(saved),
      });
    });
    workspace.log?.({
      type:'checkpoint_fallback',
      reason,
      error:classification.code,
      permanent:classification.permanent,
      failures,
      max_attempts:MAX_CHECKPOINT_RESTORE_ATTEMPTS,
      base_sha:baseSha,
      source_workspace_id:saved.source_workspace_id,
      checkpoint_sha:saved.sha,
      cleared_integration:clearedIntegration,
      detail:`已保存的进度检查点（工作区 ${String(saved.source_workspace_id).slice(0,12)}，提交 ${String(saved.sha).slice(0,7)}）${classification.permanent?'已永久不可恢复':`连续 ${failures} 次恢复失败已达上限`}（${reason}：${classification.detail||classification.code}），已自动放弃不可恢复的旧进度${clearedIntegration?'及关联待集成指针':''}，改从干净的基准提交 ${String(baseSha).slice(0,7)} 重新执行。`,
    });
    return {restored:false,cleared:true,clearedIntegration,reason};
  }

  await records.atomic(async()=>{
    await records.assertClaim(task.id,task.claim_token);
    const current=await lockedTask(store,task);
    const latest=taskInput(store,current.input);
    if(sameRecovery(latest.recovery,saved)){
      await saveTaskInput(store,task,{
        ...latest,
        recovery:{...latest.recovery,restore_failures:failures,restore_attempts:attempts,last_restore_error:classification.code},
      });
    }
    await records.history(task.id,'checkpoint_restore_failed',{
      reason:classification.reason,
      error:classification.code,
      detail:classification.detail,
      permanent:false,
      failures,
      max_attempts:MAX_CHECKPOINT_RESTORE_ATTEMPTS,
      checkpoint:checkpointSummary(saved),
    });
  });
  return stop(
    'checkpoint_unavailable',
    'waiting_environment',
    `已保存的进度成果暂时不可恢复（第 ${failures}/${MAX_CHECKPOINT_RESTORE_ATTEMPTS} 次尝试：${classification.detail||classification.code}），未覆盖新工作区，稍后自动重试。`,
  );
}

/**
 * Restores a legacy follow-up task's inherited local artifact from its parent workspace.
 * Distinguishes permanent source loss from transient failures: permanent misses and exhausted retries converge
 * cleanly to `failed` (`inherited_artifact_unavailable`) instead of looping forever in `waiting_environment`.
 */
export async function restoreInheritedArtifact(
  store: Store,
  task: Row,
  workspace: Workspace,
  params: InheritedArtifactParams,
): Promise<{ restored: boolean; alreadyRestored?: boolean }> {
  const targetKey = `${params.sourceWorkspaceId}:${params.sha}:${params.treeSha}`;
  const input = taskInput(store, (await readTask(store, String(task.id)))!.input);
  if (input.inherited_artifact_restored?.workspace_id === task.workspace_id && input.inherited_artifact_restored?.key === targetKey) {
    return { restored: true, alreadyRestored: true };
  }
  const records = new TaskRecords(store);
  const failureState = input.inherit_restore_failures?.key === targetKey ? input.inherit_restore_failures : null;
  const priorFailures = Number.isSafeInteger(failureState?.count) && failureState.count > 0 ? failureState.count : 0;
  const priorAttempts = Number.isSafeInteger(failureState?.attempts) && failureState.attempts > 0 ? failureState.attempts : priorFailures;
  const opKey = priorAttempts === 0 ? 'inherit:' + params.candidateId : `inherit:${params.candidateId}:retry:${priorAttempts}`;
  const outcome = await executeWorkspaceRestore(workspace, opKey, {
    source_workspace_id: params.sourceWorkspaceId,
    sha: params.sha,
    tree_sha: params.treeSha,
  });

  if (outcome.ok) {
    await records.atomic(async () => {
      await records.assertClaim(task.id, task.claim_token);
      const current = await lockedTask(store, task);
      const latest = taskInput(store, current.input);
      const next = {
        ...latest,
        inherited_artifact_restored: { workspace_id: task.workspace_id, key: targetKey },
        ...(latest.inherit_restore_failures?.key === targetKey
          ? { inherit_restore_failures: { key: targetKey, count: 0, attempts: priorAttempts + 1 } }
          : {}),
      };
      await saveTaskInput(store, task, next);
      await records.history(task.id, 'inherited_artifact', {
        parent_task: params.parentTaskId,
        candidate_id: params.candidateId,
        source_tree: params.treeSha,
      });
    });
    return { restored: true };
  }

  const { classification } = outcome;
  const failures = priorFailures + 1;
  const attempts = priorAttempts + 1;
  const exhausted = !classification.permanent && failures >= MAX_CHECKPOINT_RESTORE_ATTEMPTS;

  if (classification.permanent || exhausted) {
    const reason = classification.permanent ? classification.reason : 'checkpoint_restore_exhausted';
    await records.atomic(async () => {
      await records.assertClaim(task.id, task.claim_token);
      const current = await lockedTask(store, task);
      const latest = taskInput(store, current.input);
      // Reset consecutive count while preserving monotonic `attempts` so a later manual retry gets a fresh budget and fresh operation key.
      const next = {
        ...latest,
        inherit_restore_failures: { key: targetKey, count: 0, attempts, last_error: classification.code },
      };
      await saveTaskInput(store, task, next);
      await records.history(task.id, 'inherited_artifact_not_restored', {
        reason,
        error: classification.code,
        detail: classification.detail,
        permanent: classification.permanent,
        failures,
        max_attempts: MAX_CHECKPOINT_RESTORE_ATTEMPTS,
        parent_task: params.parentTaskId,
        candidate_id: params.candidateId,
        source_workspace_id: params.sourceWorkspaceId,
        sha: params.sha,
        tree_sha: params.treeSha,
      });
    });
    const detail = `遗留任务无法读取父任务 ${params.parentTaskId} 的本地未推送成果（工作区 ${params.sourceWorkspaceId.slice(0, 12)}，提交 ${params.sha.slice(0, 7)}）：${classification.permanent ? '来源成果已永久缺失或校验不匹配' : `连续 ${failures} 次读取失败已达上限`}（${reason}：${classification.detail || classification.code}），已停止自动重试。请检查父任务成果状态，或基于最新基线重新发起任务。`;
    workspace.log?.({
      type: 'inherited_artifact_unavailable',
      reason,
      error: classification.code,
      permanent: classification.permanent,
      failures,
      max_attempts: MAX_CHECKPOINT_RESTORE_ATTEMPTS,
      parent_task: params.parentTaskId,
      candidate_id: params.candidateId,
      source_workspace_id: params.sourceWorkspaceId,
      sha: params.sha,
      detail,
    });
    return stop('inherited_artifact_unavailable', 'failed', detail);
  }

  await records.atomic(async () => {
    await records.assertClaim(task.id, task.claim_token);
    const current = await lockedTask(store, task);
    const latest = taskInput(store, current.input);
    await saveTaskInput(store, task, {
      ...latest,
      inherit_restore_failures: { key: targetKey, count: failures, attempts, last_error: classification.code },
    });
    await records.history(task.id, 'inherited_artifact_restore_failed', {
      reason: classification.reason,
      error: classification.code,
      detail: classification.detail,
      permanent: false,
      failures,
      max_attempts: MAX_CHECKPOINT_RESTORE_ATTEMPTS,
      parent_task: params.parentTaskId,
      candidate_id: params.candidateId,
      source_workspace_id: params.sourceWorkspaceId,
      sha: params.sha,
      tree_sha: params.treeSha,
    });
  });
  return stop(
    'checkpoint_unavailable',
    'waiting_environment',
    `遗留任务暂时无法读取已验收的来源成果（第 ${failures}/${MAX_CHECKPOINT_RESTORE_ATTEMPTS} 次尝试：${classification.detail || classification.code}），稍后自动重试。`,
  );
}
