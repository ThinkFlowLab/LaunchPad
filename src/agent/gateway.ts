import { traceSnapshot } from '../tasks/trace.js';
import { scrubProfileData } from '../identity/profile/isolation.js';
import type { Store, Row } from '../storage/database.js';
import { beginModelRequest, finishModelRequest, pricingFor } from '../metrics/accounting.js';
import { updateModelRequest } from '../models/repo.js';
import { groupAssistant, modelGaps } from '../service-roles/roles.js';
import { scopeProjects } from '../channels/service-bindings.js';
import { DEFAULT_MAX_OUTPUT_TOKENS } from '../models/catalog.js';
import {
  CACHE_TTL_MS,
  effectiveOutputTokenCap,
  GUESSED_CAP_CACHE_TTL_MS,
  MAX_OUTPUT_LIMIT_DOWNGRADES,
  outputLimitCacheKey,
  parseOutputTokenLimitError,
  recordDiscoveredOutputTokenCap,
} from '../models/output-limit.js';
import { errorBody, networkReason, type Redactor, stop, TaskError } from './common.js';
import { modelEndpoints, readVisibleModel, servesProject, type RuntimeModel } from './model.js';
import { readModel } from '../models/repo.js';
import { oldRow } from '../tasks/repo/shape.js';
import { modelIdleMs, readModelResponse, type ModelDelta } from './model-stream.js';
import { hasImageContent, imageRequestLimit, requestLimit, textRequestBytes } from './tool-context.js';
import { measured } from '../db/query-stats.js';

/**
 * The model row a memory consolidation may use now, by its scope, from PostgreSQL. A group's projects and grants are
 * still checked by the channel and service-role helpers (src/channels/service-bindings.ts, src/service-roles/roles.ts).
 */
export async function consolidationModel(store: Store, task: Row, modelId: string): Promise<Row | undefined> {
  const sql = store.pg.sql;
  if (task.consolidation_scope === 'project') {
    if (!task.repository_id) return undefined;
    return readVisibleModel(store, String(task.repository_id), modelId);
  }
  if (task.consolidation_scope === 'group_assistant') {
    if (!task.consolidation_scope_id) return undefined;
    const [binding] = await sql`SELECT principal_id,scope FROM channel_service_bindings WHERE chat_id=${String(task.consolidation_scope_id)} AND enabled=1`;
    if (!binding) return undefined;
    const projects = scopeProjects(store, String(binding.principal_id));
    if (!projects.length) return undefined;
    const row = await readModel(sql, modelId);
    if (!row) return undefined;
    if (binding.scope === 'organization' && row.repository_id !== null) return undefined;
    return modelGaps(store, String(row.id), projects).length === 0 ? row : undefined;
  }
  if (task.consolidation_scope === 'personal_assistant') {
    const [row] = await sql`SELECT m.* FROM models m WHERE m.id=${modelId} AND m.repository_id IS NULL`;
    return row ? oldRow(row) as Row : undefined;
  }
  return undefined;
}

/**
 * The model row a request of `task` may use right now (one PostgreSQL read), with `task_exists`: whether the task has a
 * row the ledger may reference (release and inspection runs have a domain record instead).
 */
async function currentModelRow(store: Store, task: Row, modelId: string, role: Row | undefined, usesBinding: boolean, billedOnly: boolean): Promise<Row | undefined> {
  const sql = store.pg.sql, taskId = task.id ? String(task.id) : null, repositoryId = String(task.repository_id ?? '');
  const exists = sql`EXISTS(SELECT 1 FROM tasks WHERE id=${taskId}) AS task_exists`;
  const scoped = billedOnly ? sql`m.repository_id IS NULL` : servesProject(sql, repositoryId);
  if (task.kind === 'memory.consolidation') {
    const row = await consolidationModel(store, task, modelId);
    return row && { ...row, task_exists: taskId ? (await sql`SELECT 1 FROM tasks WHERE id=${taskId}`).length > 0 : false };
  }
  const [row] = task.service_role_id && task.trusted_owner
    ? role?.enabled ? await sql`SELECT m.*, ${exists} FROM models m JOIN trusted_organizations o ON o.model_id=m.id
        WHERE m.id=${modelId} AND o.owner_id=${String(task.trusted_owner)} AND m.repository_id IS NULL` : []
    : usesBinding
    ? await sql`SELECT m.*, ${exists} FROM models m JOIN channel_service_bindings b ON b.model_id=m.id
        WHERE m.id=${modelId} AND b.chat_id=${String(task.conversation_id)} AND b.enabled=1 AND ${scoped}`
    : task.service_role_id
    ? role?.enabled && role.model_id === modelId ? await sql`SELECT m.*, ${exists} FROM models m WHERE m.id=${modelId} AND ${scoped}` : []
    : await sql`SELECT m.*, ${exists} FROM models m WHERE m.id=${modelId} AND ${servesProject(sql, repositoryId)}`;
  return row ? { ...oldRow(row), task_exists: row.task_exists === true } as Row : undefined;
}

export type AgentModel = RuntimeModel;
/** An explicit role allowance stays authoritative; otherwise use the selected model's metadata. */
export const modelOutputTokens = (model: AgentModel, explicit?: number) => explicit ?? model.capabilities?.max_output_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
export interface ModelRequest {
  store: Store;
  task: Row;
  model: AgentModel;
  redactor: Redactor;
  body: Record<string, any>;
  requestId: string;
  guard?: () => Promise<void>;
  maxOutputTokens?: number;
  onToken?: (delta?: ModelDelta) => Promise<void>;
  onFinish?: (reason: string) => Promise<void>;
  executionSignal?: AbortSignal;
}

/** The single provider boundary. Credentials stay here, never in task tools or prompts.
 * Returns provider data to the trusted adapter, which validates/redacts its domain output.
 */
export function requestModel(input: ModelRequest): Promise<{ value: any; status: number; model: AgentModel; request_log_id: string }> {
  return measured('model_request', () => modelRequest(input));
}
async function modelRequest(input: ModelRequest): Promise<{ value: any; status: number; model: AgentModel; request_log_id: string }> {
  const { store, task, redactor, body, requestId } = input;
  let model = input.model;
  await input.guard?.();
  redactor.add(model.key);
  // A service role run may only use the model its role is configured with right now: a shared one, or for a group scoped to
  // one project (#849, billed to it) one that project owns or was granted. A project run uses a model the project owns or was granted.
  // An onboarding turn (#930) runs on a shared model whether or not the repository is started yet: the default model of
  // its trusted organization, else the assistant's own. The repository only carries the usage.
  const billedOnly = Boolean(task.onboarding) || !task.repository_id;
  // The current role grant, the model and whether the task row exists are read from PostgreSQL.
  const usesBinding = (task.kind === 'channel.service' || task.kind === 'channel.topic_summary' || (task.kind === 'channel.event_filter' && task.service_role_id === groupAssistant)) && task.conversation_id;
  const role = task.service_role_id && task.kind !== 'memory.consolidation' && (task.trusted_owner || !usesBinding)
    ? (await store.pg.sql`SELECT enabled,model_id FROM service_roles WHERE id=${String(task.service_role_id)}`)[0] : undefined;
  const current = await currentModelRow(store, task, model.id, role, Boolean(usesBinding), billedOnly);
  if (!current) return stop('model_not_available', 'waiting_configuration', task.kind === 'memory.consolidation' ? '夜间记忆整理所选模型已被更换、删除或不再授权给当前范围。' : (task.kind === 'channel.service' || task.kind === 'channel.topic_summary' || (task.kind === 'channel.event_filter' && task.service_role_id === groupAssistant)) ? '本群聊助手的模型已被更换、删除或不再授权给这个项目。' : task.service_role_id ? '管理助手的模型已被更换、删除或不再授权给这个项目。' : '任务模型已被删除或撤销项目访问权限。');
  if (!current.api_key) return stop('model_not_configured', 'waiting_configuration', '固定模型的凭据已撤销；重新设置 Key 后可以继续。');
  const currentKey = String(store.secrets.open(current.api_key, `model:${current.id}`).value || '');
  if (Number(current.version) !== model.version || String(current.api_url) !== model.url || String(current.model_name) !== model.model)
    return stop('model_configuration_changed', 'waiting_configuration', '任务运行期间模型配置已变化，请重新启动任务。');
  // Runs pin the provider contract; every request uses its current credential, including retries after a rotation.
  model = { ...model, key: currentKey, pricing:pricingFor(store,model.id) }; redactor.add(currentKey);
  const hasImages = hasImageContent(body);
  const maxRequestBytes = hasImages ? imageRequestLimit : requestLimit;
  if (!body || !Array.isArray(body.messages) || Buffer.byteLength(JSON.stringify(body)) > maxRequestBytes || (hasImages && textRequestBytes(body) > requestLimit))
    return stop('model_request_invalid', undefined, hasImages
      ? `模型请求缺少 messages 数组，文本超过 2 MiB 上限，或含图请求内容超过 ${Math.round(imageRequestLimit / (1024 * 1024))} MiB 上限。`
      : '模型请求缺少 messages 数组，或请求内容超过 2 MiB 上限。');
  const configuredOutputTokens=modelOutputTokens(model,input.maxOutputTokens);
  if(!Number.isSafeInteger(configuredOutputTokens)||configuredOutputTokens<1||configuredOutputTokens>16000000||configuredOutputTokens>Math.max(DEFAULT_MAX_OUTPUT_TOKENS,model.capabilities?.max_output_tokens??DEFAULT_MAX_OUTPUT_TOKENS))return stop('agent_limits_invalid','waiting_configuration','模型输出预算配置无效。');
  const capKey=outputLimitCacheKey({id:model.id,version:model.version,url:model.url,model:model.model,configuredMaxOutputTokens:configuredOutputTokens});
  let outputTokens=effectiveOutputTokenCap(capKey,configuredOutputTokens);
  const endpoint = modelEndpoints(model.url).chat_url;
  const target = `模型 ${model.model}（${(() => { try { return new URL(endpoint).host; } catch { return '地址无效'; } })()}）`;
  const { stream_options: _streamOptions, max_tokens: _maxTokens, max_completion_tokens: _maxCompletionTokens, ...requestBody } = body;
  const limit = 'max_tokens' in body && !('max_completion_tokens' in body) ? 'max_tokens' : 'max_completion_tokens';
  // Release/inspection runs may have a domain record rather than a tasks FK. They still
  // enter the same repository/model ledger; the request identity retains their provenance.
  const ledgerTask = { ...task, id: task.id && current.task_exists ? task.id : null };
  const requestLog = await beginModelRequest(store, ledgerTask, `${task.kind}:${task.id ?? 'run'}:${requestId}`, model);
  // Bodies go to the trajectory file of the run (or conversation turn, or dispatch): a request as the messages added
  // since the previous one. The row keeps refs. Without a file to put them in, the row keeps snapshots as before.
  const scope=store.trajectories.scopeOf(task);
  const snapshot=(value:unknown,part:string)=>(task.conversation_id||task.kind==='personal.delegate')?store.secrets.seal({snapshot:traceSnapshot(value)},'conversation-model-'+part+':'+requestLog):traceSnapshot(value);
  // A conversation that was deleted (#56) takes its trajectory files with it: a request that starts or answers after the
  // deletion keeps its facts in the ledger and leaves no file behind. Both ends are checked, because the deletion can come
  // while the request is in flight; an id that names no management conversation is not held back.
  const conversationLive=async()=>{
    if(!task.conversation_id)return true;
    const [row]=await store.pg.sql`SELECT deleted_at FROM management_conversations WHERE id=${task.conversation_id}`;
    return !row?.deleted_at;
  };
  // A ref is saved once its file's entry is committed.
  const recordRequest=async(value:Record<string,any>)=>{
    value=scrubProfileData(value);
    if(!scope)return await updateModelRequest(store,requestLog,{run_id:task.trace_run_id??null,request_snapshot:snapshot(value,'request')});
    if(!(await conversationLive()))return await updateModelRequest(store,requestLog,{run_id:task.trace_run_id??null});
    const ref=store.trajectories.appendModelRequest(scope,requestLog,value);await store.trajectories.indexed(ref);await updateModelRequest(store,requestLog,{run_id:task.trace_run_id??null,request_ref:ref});
  };
  const respond=async(value:unknown)=>{
    value=scrubProfileData(value);
    if(!scope)return await updateModelRequest(store,requestLog,{response_snapshot:snapshot(value,'response')});
    if(!(await conversationLive()))return;
    const ref=store.trajectories.appendModelResponse(scope,requestLog,value);await store.trajectories.indexed(ref);await updateModelRequest(store,requestLog,{response_ref:ref});
  };
  await recordRequest(redactor.clean(scrubProfileData({ ...requestBody, model: model.model, [limit]: outputTokens, stream: true, stream_options: { include_usage: true } })));
  const controller = new AbortController();
  const abort=()=>controller.abort();
  input.executionSignal?.addEventListener('abort',abort,{once:true});
  if(input.executionSignal?.aborted)controller.abort();
  let callbackFailed = false;
  let lastGuard = -Infinity;
  let idle = false, timer: ReturnType<typeof setTimeout> | undefined, response: Response | undefined, value: any, streamed = false;
  const reset = () => { clearTimeout(timer); timer = setTimeout(() => { idle = true; controller.abort(); }, modelIdleMs); };
  reset();
  let discoveredCap: { cap: number; explicit: boolean } | null = null;
  try {
    for (let downgrade = 0; ; downgrade++) {
      idle = false;
      streamed = false;
      lastGuard = -Infinity;
      reset();
      const wireBody = redactor.clean({ ...requestBody, model: model.model, [limit]: outputTokens, stream: true, stream_options: { include_usage: true } });
      if (downgrade > 0) await recordRequest(wireBody);
      response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: { Authorization: 'Bearer ' + model.key, 'Content-Type': 'application/json' },
        body: JSON.stringify(wireBody)
      });
      value = response.ok ? await readModelResponse(response, async delta => {
        reset(); streamed = true;
        try {
          // Full guards can call the workspace manager. Check the first token and
          // then at most once a second, while retaining per-token idle/progress updates.
          const now = Date.now();
          if (now - lastGuard >= 1000) { lastGuard = now; await input.guard?.(); }
          await input.onToken?.(delta);
        }
        catch (error) { callbackFailed = true; throw error; }
      }, async reason => {
        try { await input.onFinish?.(reason); }
        catch (error) { callbackFailed = true; throw error; }
      }) : await errorBody(response);
      if (response.ok) {
        if (discoveredCap) {
          recordDiscoveredOutputTokenCap(
            capKey,
            discoveredCap.cap,
            Date.now(),
            discoveredCap.explicit ? CACHE_TTL_MS : GUESSED_CAP_CACHE_TTL_MS,
          );
        }
        break;
      }
      if ((response.status === 400 || response.status === 422) && downgrade < MAX_OUTPUT_LIMIT_DOWNGRADES && !controller.signal.aborted) {
        const error = value?.error, found = [error?.message, error, value?.message, value?.detail, value?.msg].find(item => typeof item === 'string' && item.trim());
        const next = parseOutputTokenLimitError(response.status, String(found ?? JSON.stringify(value ?? '')), outputTokens);
        if (next && next.nextMaxOutputTokens < outputTokens) {
          discoveredCap = { cap: next.nextMaxOutputTokens, explicit: next.providerCap !== null };
          outputTokens = next.nextMaxOutputTokens;
          try { await input.guard?.(); } catch (error) { callbackFailed = true; throw error; }
          continue;
        }
      }
      break;
    }
  } catch (error) {
    // The reason stays with the request record, so a failure can be explained after the process that saw it is gone.
    const reason = callbackFailed ? undefined : error instanceof TaskError ? error.detail : idle ? `连续 ${modelIdleMs / 1000} 秒没有 token 输出` : networkReason(error, modelIdleMs);
    await respond({error:callbackFailed?'guard_failed':error instanceof TaskError?error.code:'transport_error',...(reason?{detail:redactor.text(reason)}:{})});
    await finishModelRequest(store, requestLog, null, response?.status ?? null, callbackFailed ? 'guard_failed' : error instanceof TaskError ? 'invalid_response' : 'transport_error', streamed);
    if (callbackFailed || error instanceof TaskError) throw error;
    return stop('model_unavailable', 'retry_wait', redactor.text(`${target}请求失败：${reason}。`));
  } finally { clearTimeout(timer); input.executionSignal?.removeEventListener('abort',abort); }
  try { await input.guard?.(); }
  catch(error){
    await respond({error:'guard_failed'});
    await finishModelRequest(store,requestLog,value?.usage,response.status,'guard_failed');throw error;
  }
  await respond(redactor.clean(scrubProfileData(value)));
  if (!response.ok) {
    await finishModelRequest(store, requestLog, null, response.status, 'http_error', false);
    const error = value?.error, found = [error?.message, error, value?.message, value?.detail, value?.msg].find(item => typeof item === 'string' && item.trim());
    const said = found ? '：' + redactor.text(found).replace(/\s+/g, ' ').trim().slice(0, 320) : '';
    if ([401, 403].includes(response.status)) return stop('model_authentication_failed', 'waiting_configuration', `${target}拒绝认证或访问，HTTP ${response.status}${said}。请检查模型 API Key 和权限。`);
    return stop('model_http_' + response.status, response.status === 429 || response.status >= 500 ? 'retry_wait' : 'failed', `${target}返回 HTTP ${response.status}${said}`);
  }
  if (Buffer.byteLength(JSON.stringify(value)) > 2 * 1024 * 1024) {
    await finishModelRequest(store, requestLog, value?.usage, response.status, 'invalid_response');
    return stop('model_response_too_large', undefined, '模型响应超过 2 MiB 上限。');
  }
  // Billable usage is durable even if a subsequent guard or domain validator rejects the result.
  await finishModelRequest(store, requestLog, value?.usage, response.status);
  await input.guard?.();
  return { value, status: response.status, model, request_log_id: requestLog };
}
