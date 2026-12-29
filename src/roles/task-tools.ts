import { boundedResult, batchBytes } from '../agent/tool-context.js';
import {submissionFeedback} from './submission-feedback.js';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { HttpError, randomId } from '../core/security.js';
import { stop, TaskError, type Redactor } from '../agent/common.js';
import {
  abortableDelay,
  abortablePromise,
  createManagerRetry,
  isManagerUnavailable,
  retryManagerUnavailable,
  type ManagerRetryOptions,
} from '../agent/manager-retry.js';
import type { AgentSpec, ToolImageBlock } from '../agent/runtime.js';
import { traceEvent } from '../tasks/trace.js';
import { guardStates } from '../tasks/guard-state.js';
import { RUNNER_TRANSFER_CHUNK_BYTES } from '../../runner/command-policy.mjs';

export interface TaskToolCallInput {
  id: string;
  /** Original harness tool-call id when the transport generated a separate mailbox request id. */
  call_id?: string;
  name: string;
  arguments: Record<string, any>;
  transport: 'http' | 'mailbox';
}

export interface TaskToolDispatcherOptions {
  /** Retained for adapter compatibility; correctable submissions now report every third rejection. */
  maxRepairs?: number;
  includeSubmissionDetails?: boolean;
  skipScreen?: boolean;
}

export interface TaskToolDispatcher<T> {
  readonly token: string;
  readonly active: boolean;
  readonly submitted: boolean;
  readonly result: T | undefined;
  checkToken(presented: unknown): void;
  call(presented: unknown, input: TaskToolCallInput): Promise<{ observation: any; isError: boolean; submitted: boolean; images?: ToolImageBlock[] }>;
  rpc(presented: unknown, request: any, transport?: 'http' | 'mailbox'): Promise<any>;
  halt(): void;
  close(): Promise<void>;
}

/**
 * Transport-agnostic platform tool handler shared by HTTP (`taskToolServer`) and container mailbox transports.
 * Enforces offered-tool allowlists, run token & lease verification, live project enabled checks, single-submission
 * semantics (while allowing non-submission tools to run in parallel), and linked trajectory recording.
 */
export function createTaskToolDispatcher<T>(spec: AgentSpec<T>, options: TaskToolDispatcherOptions = {}): TaskToolDispatcher<T> {
  const fallbackToken = randomId();
  const currentToken = () => spec.runAccess?.token ?? fallbackToken;
  let submitted = false, result: T | undefined, active = true;
  let submissionInFlight: Promise<void> | null = null;
  const inFlight = new Set<Promise<unknown>>(), nonFinishInFlight = new Set<Promise<unknown>>();

  const deny = async (tool: string | null, reason: string) => {
    if (spec.onDenied) spec.onDenied(tool ?? '', reason);
    else if (spec.task?.id) await traceEvent(spec.store, String(spec.task.id), 'capability_denied', { tool, reason }, spec.task.trace_run_id, 'framework');
  };

  const assertProjectEnabled = async (tool: string | null = null) => {
    // The held task's project facts (guardStates: reread after a policy change), else PostgreSQL now.
    const policy = spec.task?.repository_id ? (await guardStates(spec.store).project(String(spec.task.id), String(spec.task.repository_id))).policy : undefined;
    if (policy && !policy.enabled) {
      await deny(tool, 'repository_policy_disabled');
      stop('repository_policy_disabled', 'cancelled', '项目已停用，平台工具调用已被拒绝。');
    }
  };

  const checkToken = (presented: unknown) => {
    if (typeof presented !== 'string' || !presented || presented !== currentToken()) throw new TaskError('run_token_invalid', 'failed');
    spec.runAccess?.check(presented, 'tools:invoke');
  };

  const isFinishTool = (name: string) => !!spec.finish && (spec.finish.names ?? [spec.finish.name]).includes(name);

  const track = <V>(work: Promise<V>): Promise<V> => {
    inFlight.add(work);
    return work.finally(() => { inFlight.delete(work); });
  };

  const call = (presented: unknown, input: TaskToolCallInput) => {
    const name = String(input.name ?? ''), finishCall = isFinishTool(name);
    const historyCallId = typeof input.call_id === 'string' && /^[!-~]{1,128}$/.test(input.call_id)
      ? input.call_id : String(input.id);
    return track((async () => {
      if (!active) throw new TaskError('harness_run_closed', 'cancelled');
      try { checkToken(presented); }
      catch (error) {
        const code = String((error as any)?.code ?? 'run_token_invalid');
        await deny(name || null, code);
        throw error instanceof TaskError ? error : new TaskError(code, 'failed');
      }
      await spec.guard();
      await assertProjectEnabled(name || null);
      if (!active) throw new TaskError('harness_run_closed', 'cancelled');
      checkToken(presented);

      const args = input.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments) ? input.arguments : {};
      const offered = (spec.tools ?? []).some(t => t.function.name === name);
      if (!offered) {
        await deny(name, 'not_offered');
        return { observation: { error: 'tool_not_allowed' }, isError: true, submitted: false };
      }

      // The policy check awaits (a refusal is traced in PostgreSQL), so a submission may begin meanwhile: wait for it
      // again, so that the claim below follows the last check without a pause.
      do {
        while (submissionInFlight !== null) await submissionInFlight;
        if (!active) throw new TaskError('harness_run_closed', 'cancelled');
        checkToken(presented);
        await assertProjectEnabled(name);
      } while (submissionInFlight !== null);
      if (submitted) return { observation: { error: 'execution_already_submitted' }, isError: true, submitted: false };

      if (finishCall) {
        let releaseSubmission!: () => void;
        submissionInFlight = new Promise<void>(resolve => { releaseSubmission = resolve; });
        try {
          if (nonFinishInFlight.size) {
            await Promise.allSettled([...nonFinishInFlight]);
            await spec.guard();
            await assertProjectEnabled(name);
            if (!active) throw new TaskError('harness_run_closed', 'cancelled');
            checkToken(presented);
          }
          if (!options.skipScreen) spec.screen?.(name, args);
          const started = await traceEvent(spec.store, String(spec.task.id), 'tool_started', {
            name,
            call_id: historyCallId,
            arguments: spec.redactor.clean(args),
            transport: input.transport === 'http' ? 'mcp' : 'mailbox'
          }, spec.task.trace_run_id, 'harness');
          let observation: any, didSubmit = false;
          try {
            const validated = await spec.finish!.validate(args, name);
            await spec.guard();
            await assertProjectEnabled(name);
            checkToken(presented);
            if (!active) throw new TaskError('harness_run_closed', 'cancelled');
            result = validated;
            submitted = true;
            didSubmit = true;
            observation = options.includeSubmissionDetails ? { submitted: true, submission: args, submission_name: name } : { submitted: true };
          } catch (error) {
            const feedback = await submissionFeedback(spec,error);
            if (!feedback) throw error;
            observation = feedback;
          }
          const clean = spec.redactor.clean(observation ?? null);
          await traceEvent(spec.store, String(spec.task.id), 'tool_observation', { name, call_id: historyCallId, observation: clean }, spec.task.trace_run_id, 'tool', [started]);
          return { observation: clean, isError: !!(clean && typeof clean === 'object' && 'error' in clean && clean.error), submitted: didSubmit };
        } finally {
          submissionInFlight = null;
          releaseSubmission();
        }
      }

      const work = (async () => {
        if (!options.skipScreen) spec.screen?.(name, args);
        const started = await traceEvent(spec.store, String(spec.task.id), 'tool_started', {
          name,
          call_id: historyCallId,
          arguments: spec.redactor.clean(args),
          transport: input.transport === 'http' ? 'mcp' : 'mailbox'
        }, spec.task.trace_run_id, 'harness');
        let observation: any;
        try {
          observation = spec.execute ? await spec.execute(name, args) : { error: 'tool_not_allowed' };
        } catch (error) {
          await spec.guard();
          // detail carries the facts needed to correct the call (such as a conflict's current revision); redacted below.
          if(error instanceof HttpError&&[400,403,404,409,413,415].includes(error.status))observation={error:error.code,...(error.field?{field:error.field}:{}),...(error.detail!==undefined?{detail:error.detail}:{}),instruction:'Correct this call or choose another authorized action. The session remains active.'};
          else{const feedback = await submissionFeedback(spec,error);
          if (!feedback) throw error;
          observation = feedback;}
        }
        const clean = await boundedResult(spec.redactor.clean(observation ?? null),batchBytes,value=>spec.resultSession?.preserve(value,name));
        const images = spec.takeToolImages ? spec.takeToolImages(name, clean) : [];
        await traceEvent(spec.store, String(spec.task.id), 'tool_observation', { name, call_id: historyCallId, observation: clean, ...(images.length ? { image_count: images.length } : {}) }, spec.task.trace_run_id, 'tool', [started]);
        return { observation: clean, isError: !!(clean && typeof clean === 'object' && 'error' in clean && clean.error), submitted: false, ...(images.length ? { images } : {}) };
      })();
      nonFinishInFlight.add(work);
      return work.finally(() => { nonFinishInFlight.delete(work); });
    })());
  };

  const rpc = async (presented: unknown, request: any, transport: 'http' | 'mailbox' = 'http') => {
    if (!active) throw new TaskError('harness_run_closed', 'cancelled');
    checkToken(presented);
    await assertProjectEnabled(request?.params?.name ? String(request.params.name) : null);
    const { id, method, params } = request ?? {};
    if (id === undefined) return null;
    if (method === 'initialize') {
      return { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'bot', version: '1' } } };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: (spec.tools ?? []).map(t => ({ name: t.function.name, description: t.function.description, inputSchema: t.function.parameters })) } };
    }
    if (method === 'tools/call') {
      const out = await call(presented, { id: String(id), name: String(params?.name ?? ''), arguments: params?.arguments ?? {}, transport });
      const content: any[] = [{ type: 'text', text: JSON.stringify(out.observation ?? null) }];
      if (out.images?.length) {
        for (const img of out.images) content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
      }
      return { jsonrpc: '2.0', id, result: { content, isError: out.isError } };
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'method_not_found' } };
  };

  return {
    get token() { return currentToken(); },
    get active() { return active; },
    get submitted() { return submitted; },
    get result() { return result; },
    checkToken,
    call,
    rpc,
    halt() { active = false; },
    async close() { active = false; if (inFlight.size) await Promise.allSettled([...inFlight]); }
  };
}

export type MailboxToolChunk = {
  type: 'workspace_agent_tool';
  request_id: string;
  base64: string;
  offset: number;
  final: boolean;
};

export type MailboxTokenRequest = {
  type: 'workspace_agent_token';
  request_id: string;
  base64: string;
};

export const abandonedToolReply = (sent: { error?: string; detail?: string } | null | undefined) =>
  sent?.error === 'agent_request_changed' || (sent?.error === 'runner_operation_failed' && sent?.detail === 'workspace_agent_tool: agent_request_changed');

export const abandonedTokenReply = (sent: { error?: string; detail?: string } | null | undefined) =>
  sent?.error === 'agent_request_changed' || (sent?.error === 'runner_operation_failed' && sent?.detail === 'workspace_agent_token: agent_request_changed');

const isRetryableToolReplyOffsetRace = (sent: { error?: string; detail?: string } | null | undefined) =>
  sent?.error === 'agent_reply_offset'
  || (sent?.error === 'runner_operation_failed' && typeof sent?.detail === 'string'
    && (sent.detail === 'workspace_agent_tool: agent_reply_offset' || /^workspace_agent_tool: ENOENT\b/.test(sent.detail)));

/**
 * Delivers an idempotent `workspace_agent_tool` mailbox reply in chunks, tolerating transient `manager_unavailable`
 * within `managerReadRetry` (#505). When an unanswered call occurs at `offset > 0` (where the runner may already have
 * appended or finalized `.tmp`), the next attempt restarts from `offset = 0` (which opens `.tmp` with `'w'` in
 * `runner/agent.mjs`) with an incremented `attempt` index so callers using `Workspace.call` issue fresh operation keys
 * without replaying stale chunk-0 receipts or hitting `tool_operation_conflict` / `agent_reply_offset`.
 */
export async function deliverMailboxToolReply(
  value: unknown,
  requestId: string,
  sendChunk: (chunk: MailboxToolChunk, attempt: number) => Promise<{ error?: string; detail?: string }>,
  failureDetail = '发送工具结果时中断。',
  retryOptions?: ManagerRetryOptions | false,
): Promise<boolean> {
  const bytes = Buffer.from(JSON.stringify(value ?? null));
  const retries = retryOptions === false ? null : createManagerRetry('workspace_agent_tool', retryOptions);
  const signal = retryOptions ? retryOptions.signal : undefined;
  const guard = retryOptions ? retryOptions.guard : undefined;
  const wait = retryOptions && retryOptions.wait ? retryOptions.wait : (ms: number) => abortableDelay(ms, signal);
  const checkLive = async () => {
    if (signal?.aborted) throw signal.reason ?? new TaskError('harness_cancelled', 'cancelled');
    await guard?.();
    if (signal?.aborted) throw signal.reason ?? new TaskError('harness_cancelled', 'cancelled');
  };

  let attempt = 0;
  for (;;) {
    let restart = false;
    for (let at = 0; at < bytes.length || at === 0; at += RUNNER_TRANSFER_CHUNK_BYTES) {
      if (retryOptions !== false) await checkLive();
      const part = bytes.subarray(at, at + RUNNER_TRANSFER_CHUNK_BYTES);
      const sent = await abortablePromise(
        sendChunk({
          type: 'workspace_agent_tool',
          request_id: requestId,
          base64: part.toString('base64'),
          offset: at,
          final: at + RUNNER_TRANSFER_CHUNK_BYTES >= bytes.length,
        }, attempt),
        signal,
      );
      if (abandonedToolReply(sent)) return false;
      const retryableUnavailable = retries !== null && isManagerUnavailable(sent);
      const retryableOffsetRace = retries !== null && attempt > 0 && at > 0 && isRetryableToolReplyOffsetRace(sent);
      if (retryableUnavailable || retryableOffsetRace) {
        await checkLive();
        const delay = retries.next({
          request_id: requestId,
          offset: at,
          ...(at > 0 ? { restart_from_offset: 0 } : {}),
          ...(retryableOffsetRace ? { reason: 'agent_reply_offset' } : {}),
        });
        if (delay === null) {
          return stop('execution_interrupted', 'waiting_environment', `${failureDetail}manager 连续 ${retries.failures} 次没有回答（${retries.seconds()} 秒），offset=${at}。`);
        }
        await wait(delay);
        attempt++;
        restart = true;
        break;
      }
      if (sent?.error) stop('execution_interrupted', 'waiting_environment', failureDetail);
      if (bytes.length === 0) break;
    }
    if (!restart) return true;
  }
}

/**
 * Delivers an idempotent `workspace_agent_token` mailbox reply (single atomic `.tmp` -> `.json` write in
 * `runner/agent.mjs`), retrying transient `manager_unavailable` within `managerReadRetry` (#505). Stops immediately on
 * success, `agent_request_changed`, any other manager/runner error, or abort/guard failure.
 */
export async function deliverMailboxTokenReply(
  value: unknown,
  requestId: string,
  send: (request: MailboxTokenRequest) => Promise<{ error?: string; detail?: string }>,
  retryOptions?: ManagerRetryOptions | false,
): Promise<{ error?: string; detail?: string; written?: boolean }> {
  const request: MailboxTokenRequest = {
    type: 'workspace_agent_token',
    request_id: requestId,
    base64: Buffer.from(JSON.stringify(value ?? null)).toString('base64'),
  };
  if (retryOptions === false) return send(request);
  const { result } = await retryManagerUnavailable(
    'workspace_agent_token',
    () => send(request),
    { ...retryOptions, extra: { request_id: requestId } },
  );
  return result;
}

export async function handleMailboxToolRequest<T>(
  dispatcher: TaskToolDispatcher<T>,
  redactor: Redactor,
  request: { id: string; name: string; arguments?: any; token?: unknown },
  sendChunk: (chunk: MailboxToolChunk, attempt: number) => Promise<{ error?: string; detail?: string }>,
  retryOptions?: ManagerRetryOptions | false,
): Promise<{ delivered: boolean; observation: any; submitted: boolean }> {
  if (typeof request?.id !== 'string' || !/^[a-f0-9]{48}$/.test(request.id)) stop('model_request_invalid');
  const rawCallId = (request as any)?.call_id;
  if (rawCallId !== undefined && (typeof rawCallId !== 'string' || !/^[!-~]{1,128}$/.test(rawCallId))) stop('model_request_invalid');
  try {
    const out = await dispatcher.call(request.token, { id: request.id, ...(rawCallId ? { call_id: rawCallId } : {}), name: String(request.name ?? ''), arguments: request.arguments ?? {}, transport: 'mailbox' });
    const cleanedObservation = redactor.clean(out.observation);
    const wireReply = out.images?.length
      ? {
          __bot_tool_content: true,
          observation: cleanedObservation,
          content: [
            { type: 'text', text: JSON.stringify(cleanedObservation ?? null) },
            ...out.images.map(img => ({ type: 'image', data: img.data, mimeType: img.mimeType })),
          ],
          isError: out.isError,
        }
      : cleanedObservation;
    const delivered = await deliverMailboxToolReply(wireReply, request.id, sendChunk, '发送工具结果时中断。', retryOptions);
    return { delivered, observation: out.observation, submitted: out.submitted };
  } catch (error) {
    const code = String((error as any)?.code ?? '');
    if (code === 'harness_run_closed') {
      const observation = { error: code };
      const delivered = await deliverMailboxToolReply(observation, request.id, sendChunk, '发送工具结果时中断。', false).catch(() => false);
      return { delivered, observation, submitted: false };
    }
    if (/^(?:run_token_|lease_epoch_stale$)/.test(code)) {
      const observation = { error: code };
      const delivered = await deliverMailboxToolReply(
        observation,
        request.id,
        sendChunk,
        '发送工具结果时中断。',
        request.token === dispatcher.token ? false : retryOptions,
      ).catch(() => false);
      if (request.token === dispatcher.token) throw error;
      return { delivered, observation, submitted: false };
    }
    throw error;
  }
}

/**
 * Run-local loopback HTTP MCP bridge over `createTaskToolDispatcher`.
 * Only a loopback endpoint is given to the external agent, never model or GitHub credentials.
 */
export async function taskToolServer<T>(spec: AgentSpec<T>) {
  const dispatcher = createTaskToolDispatcher(spec);
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url !== '/' + dispatcher.token || !dispatcher.active) { res.writeHead(404); res.end('{}'); return; }
    try { dispatcher.checkToken(dispatcher.token); }
    catch (error) { res.writeHead(401); res.end(JSON.stringify({ error: (error as any).code ?? 'run_token_invalid' })); return; }
    if (req.method !== 'POST') { res.writeHead(405); res.end('{}'); return; }
    let requestId: unknown = null;
    try {
      const chunks: Buffer[] = []; let bytes = 0;
      for await (const chunk of req) { bytes += chunk.length; if (bytes > 2 * 1024 * 1024) throw new Error('mcp_input_too_large'); chunks.push(chunk); }
      const request = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
      requestId = request?.id ?? null;
      const reply = await dispatcher.rpc(dispatcher.token, request, 'http');
      if (reply === null) { res.writeHead(202); res.end(); return; }
      res.end(JSON.stringify(reply));
    } catch (error) {
      res.end(JSON.stringify({ jsonrpc: '2.0', id: requestId, error: { code: -32603, message: spec.redactor.text(String((error as any).code ?? 'task_tool_error')) } }));
    }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${(server.address() as any).port}/${dispatcher.token}`,
    get submitted() { return dispatcher.submitted; },
    get result() { return dispatcher.result as T; },
    halt() { dispatcher.halt(); },
    async close() {
      dispatcher.halt();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await dispatcher.close();
    }
  };
}
