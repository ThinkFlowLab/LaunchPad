import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { Row, Store } from '../storage/database.js';
import type { AgentSpec } from '../agent/runtime.js';
import { networkReason, TaskError, type Redactor } from '../agent/common.js';
import { normalizeResponseFraming } from '../harness/response-framing.js';
import { beginModelRequest, finishModelRequest } from '../metrics/accounting.js';
import { updateModelRequest } from '../models/repo.js';
import { measured } from '../db/query-stats.js';
import { CliSubscriptionService } from './service.js';

export const ANTIGRAVITY_CLOUD_CODE_ORIGIN = 'https://daily-cloudcode-pa.googleapis.com';
export const MAX_ANTIGRAVITY_REQUEST_BYTES = 20 * 1024 * 1024;
export const MAX_ANTIGRAVITY_RESPONSE_BYTES = 32 * 1024 * 1024;

// Explicit method allowlist for the control-plane Antigravity Cloud Code Private API relay.
// Containers (including untrusted external PRs) can read the run token in HOME, so the relay MUST
// reject all account-mutating RPCs (setUserSettings, setCodeAssistGlobalUserSetting, claimBankedQuotaReset,
// deleteInstance, revokeAuthorizedDevice, streamProxyCommand, writeTrajectoryAcls, etc.) and all alternate
// unmetered generation RPCs (generateChat, streamGenerateChat, internalAtomicAgenticChat, generateVideo, etc.).
export const ANTIGRAVITY_ALLOWED_READONLY_PATHS = new Set<string>([
  '/v1internal:loadCodeAssist',
  '/v1internal:listExperiments',
  '/v1internal:fetchAdminControls',
  '/v1internal:retrieveUserQuotaSummary',
  '/v1internal:retrieveUserQuota',
  '/v1internal:fetchAvailableModels',
  '/v1internal:fetchUserInfo',
  '/v1internal:listModelConfigs',
  '/v1internal:getCodeAssistGlobalUserSetting',
  '/v1internal:fetchCodeCustomizationState',
  '/v1internal:countTokens',
]);

// Every generation method allowed through the relay is metered via beforeModel (role budgets)
// and recorded in model_requests.
export const ANTIGRAVITY_ALLOWED_GENERATION_PATHS = new Set<string>([
  '/v1internal:streamGenerateContent',
  '/v1internal:generateContent',
]);

const ALLOWED_QUERY_KEYS = new Set(['alt', '$alt']);
const ALLOWED_QUERY_VALUE_RE = /^[A-Za-z0-9._-]{1,32}$/;

const FORWARDED_REQUEST_HEADERS = new Set([
  'accept',
  'content-type',
  'user-agent',
  'x-goog-api-client',
]);

const digest = (token: string) => createHash('sha256').update(token).digest('hex');

export interface ParsedAntigravityRoute {
  pathname: string;
  query: string;
  isGeneration: boolean;
}

/**
 * Strict path & query whitelist for Antigravity CLI Cloud Code Private API relay.
 * Only `POST /v1internal:<method>` with optional `?alt=sse` is permitted; all other paths,
 * traversal segments, encoded slashes, and non-POST methods are rejected fail-closed.
 */
export function parseAntigravityRelayRoute(rawUrl: string | undefined, method: string | undefined): ParsedAntigravityRoute | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  if ((method || '').toUpperCase() !== 'POST') return null;
  if (!rawUrl.startsWith('/v1internal:')) return null;
  if (rawUrl.length > 512) return null;
  if (/[\x00-\x1f\x7f\\@]/.test(rawUrl)) return null;
  if (rawUrl.includes('..') || /%2f/i.test(rawUrl) || /%5c/i.test(rawUrl)) return null;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl, 'http://localhost');
  } catch {
    return null;
  }
  const isGeneration = ANTIGRAVITY_ALLOWED_GENERATION_PATHS.has(parsed.pathname);
  if (!isGeneration && !ANTIGRAVITY_ALLOWED_READONLY_PATHS.has(parsed.pathname)) return null;

  const cleanParams = new URLSearchParams();
  for (const [k, v] of parsed.searchParams.entries()) {
    if (!ALLOWED_QUERY_KEYS.has(k) || !ALLOWED_QUERY_VALUE_RE.test(v)) return null;
    cleanParams.append(k, v);
  }
  const queryStr = cleanParams.toString();
  return {
    pathname: parsed.pathname,
    query: queryStr ? `?${queryStr}` : '',
    isGeneration,
  };
}

function extractBearerToken(headers: IncomingMessage['headers']): string {
  const raw = headers.authorization;
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed.length <= 7 || trimmed.slice(0, 6).toLowerCase() !== 'bearer' || (trimmed[6] !== ' ' && trimmed[6] !== '\t')) {
    return '';
  }
  const token = trimmed.slice(7).trim();
  if (!token || token.includes('\n') || token.includes('\r')) return '';
  return token;
}

function scrubSecrets(text: string, redactor: Redactor, secret: string): string {
  let out = secret ? text.split(secret).join('[REDACTED]') : text;
  out = redactor.text(out);
  return out;
}

function maxSecretLength(redactor: Redactor, secret: string): number {
  let maxLen = secret ? secret.length : 0;
  for (const s of redactor.values) {
    if (typeof s === 'string' && s.length > maxLen) maxLen = s.length;
  }
  return maxLen;
}

async function writeChunk(res: ServerResponse, chunk: Buffer | string): Promise<void> {
  if (res.writableEnded || res.destroyed) return;
  if (!res.write(chunk)) {
    await new Promise<void>(resolve => {
      const done = () => {
        res.off('drain', done);
        res.off('close', done);
        res.off('error', done);
        resolve();
      };
      res.once('drain', done);
      res.once('close', done);
      res.once('error', done);
    });
  }
}

interface ExtractedGeminiUsage {
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
}

function extractUsageFromPayload(parsed: any, into: ExtractedGeminiUsage): void {
  if (!parsed || typeof parsed !== 'object') return;
  const meta = parsed.response?.usageMetadata ?? parsed.usageMetadata ?? parsed.usage_metadata ?? parsed.response?.usage_metadata;
  if (!meta || typeof meta !== 'object') return;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null);
  const prompt = num(meta.promptTokenCount ?? meta.prompt_token_count);
  const candidates = num(meta.candidatesTokenCount ?? meta.candidates_token_count);
  const thoughts = num(meta.thoughtsTokenCount ?? meta.thoughts_token_count) ?? 0;
  const cached = num(meta.cachedContentTokenCount ?? meta.cached_content_token_count);
  if (prompt !== null) into.input_tokens = prompt;
  if (candidates !== null) into.output_tokens = candidates + thoughts;
  if (cached !== null) into.cached_input_tokens = cached;
}

function createUsageTap(isSse: boolean) {
  const usage: ExtractedGeminiUsage = { input_tokens: null, output_tokens: null, cached_input_tokens: null };
  let buf = '';
  return {
    usage,
    push(chunk: Buffer) {
      if (buf.length > 2 * 1024 * 1024) {
        if (!isSse) return;
        buf = buf.slice(-128 * 1024);
      }
      buf += chunk.toString('utf8');
      if (isSse) {
        let idx: number;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try { extractUsageFromPayload(JSON.parse(payload), usage); } catch {}
        }
      }
    },
    end() {
      const trimmed = buf.trim();
      buf = '';
      if (!trimmed) return;
      if (isSse) {
        for (const rawLine of trimmed.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try { extractUsageFromPayload(JSON.parse(payload), usage); } catch {}
        }
      } else {
        try { extractUsageFromPayload(JSON.parse(trimmed), usage); } catch {}
      }
    },
  };
}

export interface AntigravityRelaySessionOptions {
  store: Store;
  subscriptionService: CliSubscriptionService;
  accountId: string;
  task: Row;
  runId: string;
  runAccess: NonNullable<AgentSpec<any>['runAccess']>;
  redactor: Redactor;
  configuredModel?: string;
  guard?: () => Promise<void>;
  beforeModel?: () => Promise<void>;
  signal?: AbortSignal;
  timing?: { firstByteMs: number; idleMs: number };
  upstreamOrigin?: string;
  fetcher?: typeof fetch;
}

export interface AntigravityRelaySessionHandle {
  readonly activeCount: number;
  drain(): Promise<void>;
  close(): Promise<void>;
}

interface RegisteredAntigravitySession {
  readonly key: string;
  readonly accountId: string;
  readonly handleHttp: (
    req: IncomingMessage,
    res: ServerResponse,
    route: ParsedAntigravityRoute,
    presentedToken: string,
  ) => Promise<void>;
  readonly activeCount: () => number;
  readonly drain: () => Promise<void>;
  readonly close: () => Promise<void>;
}

const storeServices = new WeakMap<Store, CliSubscriptionService>();

export function registerStoreSubscriptionService(store: Store, service: CliSubscriptionService): void {
  storeServices.set(store, service);
}

export function getStoreSubscriptionService(store: Store): CliSubscriptionService {
  let svc = storeServices.get(store);
  if (!svc) {
    svc = new CliSubscriptionService({
      store,
      onAccountDisabledOrDeleted: accountId => {
        void antigravityAccess.revokeAccount(accountId);
      },
    });
    storeServices.set(store, svc);
  }
  return svc;
}

/**
 * Control-plane UDS passthrough relay for Antigravity CLI (`/v1internal:*`).
 * Containers authenticate using their short-lived `rrt_...` run token inside a placeholder
 * `antigravity-oauth-token` file; this handler verifies the live run token & subscription account,
 * swaps in a freshly refreshed Google OAuth Bearer token, and streams to the fixed upstream origin
 * `https://daily-cloudcode-pa.googleapis.com`. Real OAuth credentials never leave the control plane.
 */
export class AntigravityRelayAccess {
  private readonly sessions = new Map<string, RegisteredAntigravitySession>();

  register(options: AntigravityRelaySessionOptions): AntigravityRelaySessionHandle {
    const token = options.runAccess?.token;
    if (!token || typeof token !== 'string') {
      throw new TaskError('run_token_invalid', 'failed', 'Antigravity 中转会话缺少运行令牌。');
    }
    const key = digest(token);
    const {
      store,
      subscriptionService,
      accountId,
      task,
      runId,
      runAccess,
      redactor,
      configuredModel,
      guard,
      beforeModel,
      signal,
      timing = { firstByteMs: 120_000, idleMs: 120_000 },
      upstreamOrigin = ANTIGRAVITY_CLOUD_CODE_ORIGIN,
      fetcher = fetch,
    } = options;

    const cleanOrigin = upstreamOrigin.replace(/\/+$/, '');
    const sessionAbort = new AbortController();
    const onParentAbort = () => sessionAbort.abort(signal?.reason ?? new Error('antigravity_relay_closed'));
    if (signal) {
      if (signal.aborted) sessionAbort.abort(signal.reason);
      else signal.addEventListener('abort', onParentAbort, { once: true });
    }

    let closed = false;
    let requestSeq = 0;
    const inFlight = new Set<Promise<void>>();
    let taskExists: boolean | undefined;

    const checkLiveAuthorization = async (presentedToken: string) => {
      if (closed || sessionAbort.signal.aborted) throw new TaskError('run_token_revoked', 'cancelled');
      if (runAccess.verify) await runAccess.verify(presentedToken, 'model:invoke');
      else runAccess.check(presentedToken, 'model:invoke');
      const [live] = await store.pg.sql`SELECT (SELECT enabled FROM policies WHERE repository_id=${String(task.repository_id ?? '')}) AS enabled,
        ${task.id ? store.pg.sql`EXISTS(SELECT 1 FROM tasks WHERE id=${String(task.id)})` : store.pg.sql`false`} AS task_exists`;
      taskExists = live?.task_exists === true;
      if (task.repository_id && live?.enabled !== null && live?.enabled !== undefined && !Number(live.enabled)) {
        throw new TaskError('repository_policy_disabled', 'cancelled', '项目已停用');
      }
      await guard?.();
    };

    const sendError = (res: ServerResponse, status: number, code: string, message: string) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: { code: status, status: code, message } }));
    };

    const handleHttp = async (
      req: IncomingMessage,
      res: ServerResponse,
      route: ParsedAntigravityRoute,
      presentedToken: string,
    ): Promise<void> => {
      const requestAbort = new AbortController();
      const combinedSignal = AbortSignal.any([sessionAbort.signal, requestAbort.signal]);
      let clientClosed = false;
      const onClientClose = () => {
        if (!res.writableEnded) {
          clientClosed = true;
          requestAbort.abort(new Error('client_cancelled'));
        }
      };
      req.once('aborted', onClientClose);
      res.once('close', onClientClose);

      let timer: ReturnType<typeof setTimeout> | undefined;
      const armTimeout = (ms: number) => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => requestAbort.abort(new Error('provider_timeout')), ms);
        timer.unref?.();
      };

      let requestLogId: string | null = null;
      let upstreamStatus: number | null = null;
      let streamedAny = false;
      let secretToScrub = '';
      let usageTap: ReturnType<typeof createUsageTap> | null = null;

      const work = measured(route.isGeneration ? 'model_request' : 'model_list', async () => {
        try {
          try {
            await checkLiveAuthorization(presentedToken);
          } catch (err) {
            const code = err instanceof TaskError ? err.code : 'authentication_error';
            const status = code === 'repository_policy_disabled' ? 403 : 401;
            sendError(res, status, code, err instanceof TaskError ? (err.detail ?? code) : code);
            return;
          }

          const chunks: Buffer[] = [];
          let rawBytes = 0;
          let tooLarge = false;
          for await (const part of req) {
            const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
            rawBytes += buf.length;
            if (rawBytes > MAX_ANTIGRAVITY_REQUEST_BYTES) {
              tooLarge = true;
              break;
            }
            chunks.push(buf);
          }
          if (tooLarge) {
            sendError(res, 413, 'request_too_large', 'Request payload exceeded the 20 MiB relay limit.');
            req.resume();
            return;
          }
          if (clientClosed || combinedSignal.aborted) return;
          const bodyBuf = Buffer.concat(chunks);
          chunks.length = 0;

          if (route.isGeneration && beforeModel) {
            try {
              await beforeModel();
            } catch (err) {
              const taskErr = err instanceof TaskError ? err : new TaskError('role_budget_exhausted', 'waiting_configuration', String(err));
              const status = taskErr.code === 'role_budget_exhausted' || taskErr.code === 'stage_budget_exhausted' ? 429 : 401;
              sendError(res, status, taskErr.code, taskErr.detail ?? taskErr.code);
              return;
            }
          }

          let requestedModelName = configuredModel || 'antigravity_cli';
          if (route.isGeneration && bodyBuf.length > 0 && bodyBuf.length <= 2 * 1024 * 1024) {
            try {
              const parsedReq = JSON.parse(bodyBuf.toString('utf8'));
              if (typeof parsedReq?.model === 'string' && parsedReq.model.trim()) {
                requestedModelName = parsedReq.model.trim();
              }
            } catch {}
          }

          let fresh: Awaited<ReturnType<CliSubscriptionService['getFreshAccessToken']>>;
          try {
            fresh = await subscriptionService.getFreshAccessToken(accountId);
          } catch (err) {
            const code = err instanceof TaskError ? err.code : 'subscription_account_unavailable';
            const status = code === 'subscription_account_unavailable' ? 403 : 503;
            sendError(res, status, code, err instanceof TaskError ? (err.detail ?? code) : code);
            return;
          }
          secretToScrub = fresh.accessToken;
          redactor.add(fresh.accessToken);

          if (route.isGeneration) {
            const clientRequestId = randomUUID();
            const ledgerTask = {
              ...task,
              id: task.id && (taskExists ?? (await store.pg.sql`SELECT 1 FROM tasks WHERE id=${String(task.id)}`).length > 0) ? task.id : null,
            };
            requestLogId = await beginModelRequest(
              store,
              ledgerTask,
              `${task.kind ?? 'role'}:${task.id ?? runId}:antigravity:${++requestSeq}:${clientRequestId}`,
              { id: `antigravity_cli:${accountId}`, model: requestedModelName, pricing: null },
            );
            const recordedRunId = task.trace_run_id ?? runId;
            await updateModelRequest(store, requestLogId, { run_id: recordedRunId });
          }

          const buildUpstreamHeaders = (accessToken: string): Record<string, string> => {
            const out: Record<string, string> = {
              'content-type': 'application/json',
              authorization: `Bearer ${accessToken}`,
            };
            for (const [k, v] of Object.entries(req.headers)) {
              const lk = k.toLowerCase();
              if (FORWARDED_REQUEST_HEADERS.has(lk) && typeof v === 'string' && v.trim()) {
                out[lk] = v;
              }
            }
            return out;
          };

          const wireUrl = `${cleanOrigin}${route.pathname}${route.query}`;
          let upstream!: Response;
          for (let attempt = 0; attempt < 2; attempt++) {
            armTimeout(timing.firstByteMs);
            const pendingFetch = fetcher(wireUrl, {
              method: 'POST',
              headers: buildUpstreamHeaders(fresh.accessToken),
              body: bodyBuf,
              redirect: 'error',
              signal: combinedSignal,
            });
            void pendingFetch.catch(() => {});
            upstream = await normalizeResponseFraming(await pendingFetch);
            upstreamStatus = upstream.status;
            armTimeout(timing.idleMs);

            if (upstream.status === 401 && attempt === 0 && !combinedSignal.aborted) {
              await upstream.body?.cancel().catch(() => {});
              try {
                fresh = await subscriptionService.getFreshAccessToken(accountId, { forceRefresh: true });
                secretToScrub = fresh.accessToken;
                redactor.add(fresh.accessToken);
                continue;
              } catch {
                // Fall through and surface the 401 cleanly.
              }
            }
            break;
          }

          await checkLiveAuthorization(presentedToken);

          const upstreamContentType = upstream.headers.get('content-type') || 'application/json';
          const upstreamIsSse = upstreamContentType.includes('text/event-stream');
          if (route.isGeneration) usageTap = createUsageTap(upstreamIsSse);

          const responseHeaders: Record<string, string> = {
            'content-type': upstreamContentType,
            ...(upstreamIsSse ? { 'cache-control': 'no-cache' } : {}),
          };
          const retryAfter = upstream.headers.get('retry-after');
          if (retryAfter) responseHeaders['retry-after'] = retryAfter;

          const emitChunk = async (chunk: Buffer | string) => {
            if (!chunk.length || clientClosed || res.destroyed) return;
            if (!res.headersSent) {
              res.writeHead(upstream.status, responseHeaders);
              res.flushHeaders?.();
            }
            streamedAny = true;
            await writeChunk(res, chunk);
          };

          const holdLimit = Math.max(0, maxSecretLength(redactor, secretToScrub) - 1);
          const textDecoder = holdLimit > 0 ? new TextDecoder('utf-8', { fatal: false }) : null;
          let scrubPending = '';
          let totalBytes = 0;
          let lastAuthCheck = Date.now();

          if (upstream.body) {
            const bodyStream = Readable.fromWeb(upstream.body as any);
            const onAbortStream = () => {
              bodyStream.destroy((combinedSignal.reason as Error) ?? new Error('aborted'));
            };
            if (combinedSignal.aborted) onAbortStream();
            else combinedSignal.addEventListener('abort', onAbortStream, { once: true });
            try {
              for await (const rawChunk of bodyStream) {
                armTimeout(timing.idleMs);
                const buf = Buffer.from(rawChunk);
                totalBytes += buf.length;
                if (totalBytes > MAX_ANTIGRAVITY_RESPONSE_BYTES) throw new Error('response_limit');
                if (clientClosed || combinedSignal.aborted) {
                  throw combinedSignal.reason ?? new Error('aborted');
                }
                if (Date.now() - lastAuthCheck >= 1000) {
                  lastAuthCheck = Date.now();
                  await checkLiveAuthorization(presentedToken);
                }
                usageTap?.push(buf);

                if (textDecoder) {
                  scrubPending += textDecoder.decode(buf, { stream: true });
                  if (upstreamIsSse) {
                    let m: RegExpExecArray | null;
                    let safeOut = '';
                    while ((m = /\r?\n\r?\n/.exec(scrubPending))) {
                      const endIdx = m.index + m[0].length;
                      safeOut += scrubSecrets(scrubPending.slice(0, endIdx), redactor, secretToScrub);
                      scrubPending = scrubPending.slice(endIdx);
                    }
                    if (safeOut) await emitChunk(safeOut);
                  } else {
                    scrubPending = scrubSecrets(scrubPending, redactor, secretToScrub);
                    if (scrubPending.length > holdLimit) {
                      let emitLen = scrubPending.length - holdLimit;
                      const lastUnit = scrubPending.charCodeAt(emitLen - 1);
                      if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) emitLen -= 1;
                      if (emitLen > 0) {
                        await emitChunk(scrubPending.slice(0, emitLen));
                        scrubPending = scrubPending.slice(emitLen);
                      }
                    }
                  }
                } else {
                  await emitChunk(buf);
                }
              }
            } finally {
              combinedSignal.removeEventListener('abort', onAbortStream);
            }
          }

          if (textDecoder) {
            const rest = scrubPending + textDecoder.decode();
            if (rest) await emitChunk(scrubSecrets(rest, redactor, secretToScrub));
          }
          usageTap?.end();

          if (!res.headersSent) {
            res.writeHead(upstream.status, responseHeaders);
          }
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }

          if (requestLogId) {
            const u = usageTap?.usage;
            const usagePayload = u && (u.input_tokens !== null || u.output_tokens !== null)
              ? {
                  input_tokens: u.input_tokens ?? 0,
                  output_tokens: u.output_tokens ?? 0,
                  ...(u.cached_input_tokens !== null ? { input_tokens_details: { cached_tokens: u.cached_input_tokens } } : {}),
                }
              : null;
            await finishModelRequest(
              store,
              requestLogId,
              usagePayload,
              upstream.status,
              upstream.ok ? 'received' : 'http_error',
              upstream.ok,
            );
          }
        } catch (err: any) {
          const isTimeout = err?.message === 'provider_timeout'
            || (combinedSignal.aborted && (combinedSignal.reason as any)?.message === 'provider_timeout');
          if (requestLogId) {
            try {
              const errCode = clientClosed
                ? 'client_cancelled'
                : err instanceof TaskError
                  ? err.code
                  : isTimeout
                    ? 'provider_timeout'
                    : 'transport_error';
              const u = usageTap?.usage;
              const hasPartial = Boolean(u && (u.input_tokens !== null || u.output_tokens !== null));
              await finishModelRequest(
                store,
                requestLogId,
                hasPartial
                  ? {
                      input_tokens: u!.input_tokens ?? 0,
                      output_tokens: u!.output_tokens ?? 0,
                      ...(u!.cached_input_tokens !== null ? { input_tokens_details: { cached_tokens: u!.cached_input_tokens } } : {}),
                    }
                  : null,
                upstreamStatus,
                errCode === 'client_cancelled' ? 'cancelled' : err instanceof TaskError ? 'guard_failed' : 'transport_error',
                streamedAny || hasPartial,
              );
            } catch {}
          }
          if (!clientClosed && !res.writableEnded && !res.destroyed) {
            const code = err instanceof TaskError ? err.code : isTimeout ? 'provider_timeout' : 'antigravity_relay_error';
            const detail = redactor.text(
              err instanceof TaskError ? (err.detail ?? err.code) : isTimeout ? 'Upstream request timed out.' : networkReason(err, timing.idleMs),
            ).slice(0, 300);
            if (!res.headersSent) {
              sendError(res, err instanceof TaskError ? 401 : 502, code, detail);
            } else {
              res.end();
            }
          }
        } finally {
          if (timer) clearTimeout(timer);
          req.off('aborted', onClientClose);
          res.off('close', onClientClose);
          requestAbort.abort();
        }
      });

      inFlight.add(work);
      try {
        await work;
      } finally {
        inFlight.delete(work);
      }
    };

    const session: RegisteredAntigravitySession = {
      key,
      accountId,
      handleHttp,
      activeCount: () => inFlight.size,
      drain: async () => { await Promise.allSettled([...inFlight]); },
      close: async () => {
        closed = true;
        if (this.sessions.get(key) === session) this.sessions.delete(key);
        signal?.removeEventListener('abort', onParentAbort);
        sessionAbort.abort(new Error('antigravity_relay_closed'));
        await Promise.allSettled([...inFlight]);
      },
    };
    this.sessions.set(key, session);
    return {
      get activeCount() { return session.activeCount(); },
      drain: () => session.drain(),
      close: () => session.close(),
    };
  }

  /** Immediately tears down all active Antigravity relay sessions bound to a disabled or deleted account. */
  async revokeAccount(accountId: string): Promise<void> {
    const victims = [...this.sessions.values()].filter(s => s.accountId === accountId);
    await Promise.allSettled(victims.map(s => s.close()));
  }

  /** Handles `/v1internal:*` requests arriving on the shared ModelGatewayHub UDS/loopback server. */
  request(req: IncomingMessage, res: ServerResponse): boolean {
    const rawUrl = req.url ?? '';
    if (!rawUrl.startsWith('/v1internal:')) return false;

    const route = parseAntigravityRelayRoute(rawUrl, req.method);
    if (!route) {
      req.resume();
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: { code: 403, status: 'endpoint_not_allowed', message: 'Disallowed Antigravity relay path or method.' } }));
      return true;
    }

    const token = extractBearerToken(req.headers);
    const session = token ? this.sessions.get(digest(token)) : undefined;
    if (!session) {
      req.resume();
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: { code: 401, status: 'run_token_invalid', message: 'Invalid or expired Antigravity run token.' } }));
      return true;
    }

    void session.handleHttp(req, res, route, token).catch(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { code: 502, status: 'antigravity_relay_error', message: 'Antigravity relay error.' } }));
      }
    });
    return true;
  }

  async closeAll(): Promise<void> {
    const active = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(active.map(s => s.close()));
  }
}

export const antigravityAccess = new AntigravityRelayAccess();
