import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { upgradeHttpToWs, type WsConnection } from '../../runner/wire-protocol.mjs';
import { fail, HttpError, type Json } from '../core/security.js';
import { assertCurrent } from '../identity/authorization.js';
import { directoryChannel } from '../identity/directory.js';
import { safeShutdown } from '../maintenance/safe-shutdown.js';
import type { Store, Row } from '../storage/database.js';
import {
  AGENT_EVENT_INBOX_NOTIFY_CHANNEL,
  AGENT_EVENT_LIMITS,
  PersonalAgentEventsService,
} from './events-service.js';
import {
  AGENT_TOKEN_UPDATED_CHANNEL,
  authenticateAgentToken,
  buildLiveAgentTokenActor,
  toAgentTokenRecord,
  type AuthenticatedAgentToken,
} from './tokens.js';

const FORBIDDEN_QUERY_TOKEN_KEYS = new Set([
  'token',
  'access_token',
  'auth',
  'authorization',
  'api_key',
  'apikey',
  'bearer',
  'secret',
]);

const STREAM_BATCH_LIMIT = 100;
const MAX_INVALID_WS_FRAMES = 10;

export interface PersonalEventBrokerOptions {
  keepaliveMs?: number;
  maxConnectionsPerUser?: number;
  maxBufferedBytes?: number;
  maxWsFrameBytes?: number;
  clock?: () => number;
}

interface BaseStreamConnection {
  id: number;
  kind: 'ws' | 'sse';
  principalId: string;
  tokenId: string;
  tokenExpiresAtMs: number;
  auth: AuthenticatedAgentToken;
  consumerId: string | undefined;
  consumerKey: string;
  subscriptionId: string | null;
  projectId: string | null;
  lastSentSeq: number;
  closed: boolean;
  pumping: boolean;
  pumpAgain: boolean;
  keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  expiryTimer: ReturnType<typeof setTimeout> | undefined;
  closeWithAuthError: (wsCode: number, code: string) => void;
  closeWithMaintenance: (reason: string) => void;
  closeWithSlowConsumer: () => void;
  sendEvent: (item: Json, seq: number) => boolean;
  isBackpressured: () => boolean;
}

function writeRawHttpJson(
  socket: Duplex,
  status: number,
  reason: string,
  payload: Json,
  extraHeaders: Record<string, string> = {},
): void {
  if (socket.destroyed) return;
  const body = JSON.stringify(payload);
  let headerLines =
    `HTTP/1.1 ${status} ${reason}\r\n`
    + 'Content-Type: application/json; charset=utf-8\r\n'
    + 'Cache-Control: no-store\r\n'
    + `Content-Length: ${Buffer.byteLength(body)}\r\n`
    + 'Connection: close\r\n';
  for (const [k, v] of Object.entries(extraHeaders)) {
    headerLines += `${k}: ${v}\r\n`;
  }
  socket.end(`${headerLines}\r\n${body}`);
}

/**
 * Strictly rejects any query-string credential attempts (named keys or `bpat_...` values)
 * so tokens never appear in URLs, reverse proxy logs, or browser history.
 */
export function assertNoQueryToken(url: URL): void {
  for (const [key, value] of url.searchParams.entries()) {
    if (FORBIDDEN_QUERY_TOKEN_KEYS.has(key.toLowerCase()) || /^bpat_/i.test(value.trim())) {
      fail(400, 'query_token_forbidden', 'query', {
        message: 'Agent API tokens must be passed via the Authorization: Bearer header, never in URL query parameters.',
      });
    }
  }
}

function parseOptionalNonNegInt(raw: string | null, field: string): number | undefined {
  if (raw === null || raw === '') return undefined;
  if (!/^\d+$/.test(raw)) fail(400, 'invalid_query_parameter', field);
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 0) fail(400, 'invalid_query_parameter', field);
  return num;
}

function parseLastEventIdHeader(req: IncomingMessage): number | undefined {
  const rawHeader = req.headers['last-event-id'];
  const val = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof val !== 'string' || !val.trim()) return undefined;
  const trimmed = val.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) && num >= 0 ? num : undefined;
}

/**
 * Shared real-time push broker for personal Agent event streams (`/api/agent/v1/events/ws` and
 * `/api/agent/v1/events/stream`).
 *
 * Security & correctness invariants:
 * - Bearer-only auth (strictly refuses URL query tokens).
 * - Enforces `read` scope, per-user concurrency ceiling (default 5 combined WS + SSE), and slow-consumer disconnect.
 * - Listens to PG `agent_event_inbox`, `agent_token_revoked`, and `identity`: immediately disconnects on token
 *   revocation/expiry or disabled user, and re-verifies live repository permissions + `token.project_ids` on every batch.
 * - Seamless backlog replay + real-time push via single-flight serialized `pump()` (zero gaps, zero duplicates).
 * - Graceful maintenance shutdown on `safeShutdown.onPause` and server close.
 */
export class PersonalEventBroker {
  private readonly keepaliveMs: number;
  private readonly maxConnectionsPerUser: number;
  private readonly maxBufferedBytes: number;
  private readonly maxWsFrameBytes: number;
  private readonly clock: () => number;

  private readonly connections = new Set<BaseStreamConnection>();
  private readonly byPrincipal = new Map<string, Set<BaseStreamConnection>>();
  private readonly byToken = new Map<string, Set<BaseStreamConnection>>();

  private nextConnId = 1;
  private started = false;
  private stopped = false;
  private unlistenInbox: (() => Promise<void>) | undefined;
  private unlistenRevoked: (() => Promise<void>) | undefined;
  private unlistenUpdated: (() => Promise<void>) | undefined;
  private unlistenIdentity: (() => Promise<void>) | undefined;
  private unfollowPause: (() => void) | undefined;

  constructor(
    readonly store: Store,
    readonly eventsService: PersonalAgentEventsService,
    options: PersonalEventBrokerOptions = {},
  ) {
    this.keepaliveMs = Math.max(250, options.keepaliveMs ?? AGENT_EVENT_LIMITS.sse_keepalive_ms);
    this.maxConnectionsPerUser = Math.max(1, options.maxConnectionsPerUser ?? AGENT_EVENT_LIMITS.max_connections_per_user);
    this.maxBufferedBytes = Math.max(4096, options.maxBufferedBytes ?? AGENT_EVENT_LIMITS.ws_max_buffered_bytes);
    this.maxWsFrameBytes = Math.max(1024, options.maxWsFrameBytes ?? AGENT_EVENT_LIMITS.ws_max_frame_bytes);
    this.clock = options.clock ?? Date.now;
  }

  get activeConnectionCount(): number {
    return this.connections.size;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;

    this.unfollowPause = safeShutdown.onPause(() => {
      this.closeAll('maintenance');
    });

    void this.store.notifications.listen(
      AGENT_EVENT_INBOX_NOTIFY_CHANNEL,
      payload => this.onInboxNotify(payload),
      () => {
        // After a PG LISTEN reconnect, wake every active stream to catch up missed notifications.
        for (const conn of [...this.connections]) {
          this.schedulePump(conn);
        }
      },
    ).then(unlisten => {
      if (this.stopped) void unlisten().catch(() => {});
      else this.unlistenInbox = unlisten;
    }).catch(error => {
      console.error('[agent-events] broker listen agent_event_inbox failed:', error instanceof Error ? error.message : String(error));
    });

    void this.store.notifications.listen(
      'agent_token_revoked',
      tokenId => this.onTokenRevoked(tokenId),
      () => {
        void this.recheckAllConnections().catch(() => {});
      },
    ).then(unlisten => {
      if (this.stopped) void unlisten().catch(() => {});
      else this.unlistenRevoked = unlisten;
    }).catch(error => {
      console.error('[agent-events] broker listen agent_token_revoked failed:', error instanceof Error ? error.message : String(error));
    });

    void this.store.notifications.listen(
      AGENT_TOKEN_UPDATED_CHANNEL,
      tokenId => {
        void this.onTokenUpdated(tokenId).catch(() => {});
      },
      () => {
        void this.recheckAllConnections().catch(() => {});
      },
    ).then(unlisten => {
      if (this.stopped) void unlisten().catch(() => {});
      else this.unlistenUpdated = unlisten;
    }).catch(error => {
      console.error('[agent-events] broker listen agent_token_updated failed:', error instanceof Error ? error.message : String(error));
    });

    void this.store.notifications.listen(
      directoryChannel,
      () => {
        void this.onIdentityChanged().catch(() => {});
      },
      () => {
        void this.onIdentityChanged().catch(() => {});
      },
    ).then(unlisten => {
      if (this.stopped) void unlisten().catch(() => {});
      else this.unlistenIdentity = unlisten;
    }).catch(error => {
      console.error('[agent-events] broker listen identity failed:', error instanceof Error ? error.message : String(error));
    });
  }

  private onInboxNotify(payload: string): void {
    if (this.stopped) return;
    let principalId = '';
    try {
      const parsed = JSON.parse(payload) as { principal_id?: unknown };
      if (typeof parsed?.principal_id === 'string') principalId = parsed.principal_id;
    } catch {
      principalId = payload.trim();
    }
    if (principalId) {
      const group = this.byPrincipal.get(principalId);
      if (!group) return;
      for (const conn of [...group]) {
        this.schedulePump(conn);
      }
      return;
    }
    for (const conn of [...this.connections]) {
      this.schedulePump(conn);
    }
  }

  private onTokenRevoked(tokenId: string): void {
    const group = this.byToken.get(tokenId);
    if (!group) return;
    for (const conn of [...group]) {
      conn.closeWithAuthError(4401, 'agent_token_revoked');
    }
  }

  private async onTokenUpdated(tokenId: string): Promise<void> {
    if (this.stopped || this.store.isClosed) return;
    const group = this.byToken.get(tokenId);
    if (!group?.size) return;
    const [row] = await this.store.pg.sql`
      SELECT *
      FROM agent_api_tokens
      WHERE id = ${tokenId} AND revoked_at IS NULL`;
    for (const conn of [...group]) {
      if (conn.closed) continue;
      const refreshed = this.applyLiveTokenRow(conn, row);
      if (refreshed && !conn.closed) {
        this.schedulePump(conn);
      }
    }
  }

  private rescheduleExpiryTimer(conn: BaseStreamConnection): void {
    if (conn.expiryTimer) {
      clearTimeout(conn.expiryTimer);
      conn.expiryTimer = undefined;
    }
    const remainingMs = conn.tokenExpiresAtMs - this.clock();
    if (remainingMs <= 0) {
      if (!conn.closed) conn.closeWithAuthError(4401, 'agent_token_expired');
      return;
    }
    if (remainingMs <= 24 * 3600_000) {
      conn.expiryTimer = setTimeout(() => {
        if (!conn.closed) conn.closeWithAuthError(4401, 'agent_token_expired');
      }, remainingMs);
      conn.expiryTimer.unref?.();
    }
  }

  private applyLiveTokenRow(conn: BaseStreamConnection, row: Row | undefined): AuthenticatedAgentToken | null {
    if (conn.closed) return null;
    if (!row) {
      conn.closeWithAuthError(4401, 'agent_token_revoked');
      return null;
    }
    const nowMs = this.clock();
    const record = toAgentTokenRecord(row, nowMs);
    const expiresAtMs = Date.parse(record.expires_at);
    if (expiresAtMs <= nowMs) {
      conn.closeWithAuthError(4401, 'agent_token_expired');
      return null;
    }
    if (!record.scopes.includes('read')) {
      conn.closeWithAuthError(4403, 'token_scope_forbidden');
      return null;
    }
    if (conn.projectId && record.project_ids && !record.project_ids.includes(conn.projectId)) {
      conn.closeWithAuthError(4403, 'token_project_forbidden');
      return null;
    }
    if (!this.store.directory.activePerson(conn.principalId)) {
      conn.closeWithAuthError(4403, 'principal_inactive');
      return null;
    }
    const liveAuth = this.rebuildTokenActor({ ...conn.auth, token: record });
    if (!liveAuth) {
      conn.closeWithAuthError(4403, 'principal_inactive');
      return null;
    }
    conn.auth = liveAuth;
    conn.tokenExpiresAtMs = expiresAtMs;
    this.rescheduleExpiryTimer(conn);
    return liveAuth;
  }

  private async onIdentityChanged(): Promise<void> {
    if (!this.connections.size || this.stopped || this.store.isClosed) return;
    // Wait for IdentityDirectory to ingest the committed identity change before checking live status.
    try {
      await this.store.directory.refresh(['users', 'principals', 'scoped_grants']);
    } catch {
      return;
    }
    for (const conn of [...this.connections]) {
      this.verifyConnectionAuthOrClose(conn);
    }
  }

  private async recheckAllConnections(): Promise<void> {
    if (!this.connections.size || this.stopped || this.store.isClosed) return;
    const tokenIds = [...this.byToken.keys()];
    if (!tokenIds.length) return;
    const rows = await this.store.pg.sql`
      SELECT *
      FROM agent_api_tokens
      WHERE id = ANY(${tokenIds}::text[]) AND revoked_at IS NULL`;
    const byId = new Map(rows.map(r => [String(r.id), r]));
    for (const conn of [...this.connections]) {
      if (conn.closed) continue;
      this.applyLiveTokenRow(conn, byId.get(conn.tokenId));
    }
  }

  private verifyConnectionAuthOrClose(conn: BaseStreamConnection): boolean {
    if (conn.closed) return false;
    if (this.clock() >= conn.tokenExpiresAtMs) {
      conn.closeWithAuthError(4401, 'agent_token_expired');
      return false;
    }
    if (!this.store.directory.activePerson(conn.principalId)) {
      conn.closeWithAuthError(4403, 'principal_inactive');
      return false;
    }
    try {
      assertCurrent(conn.auth.actor);
      return true;
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        conn.closeWithAuthError(4401, error.code);
        return false;
      }
      if (error instanceof HttpError && error.status === 409 && error.code === 'authorization_changed') {
        // Principal's grants changed while staying active: refresh live ActorContext if still an active human,
        // otherwise close immediately. Per-event delivery always re-checks live effectiveRepositories.
        if (!this.store.directory.activePerson(conn.principalId)) {
          conn.closeWithAuthError(4403, 'principal_inactive');
          return false;
        }
        return true;
      }
      conn.closeWithAuthError(4403, error instanceof HttpError ? error.code : 'unauthorized');
      return false;
    }
  }

  private registerConnection(conn: BaseStreamConnection): boolean {
    const existing = this.byPrincipal.get(conn.principalId);
    if (existing && existing.size >= this.maxConnectionsPerUser) {
      return false;
    }
    this.connections.add(conn);
    if (existing) existing.add(conn);
    else this.byPrincipal.set(conn.principalId, new Set([conn]));
    const tokGroup = this.byToken.get(conn.tokenId);
    if (tokGroup) tokGroup.add(conn);
    else this.byToken.set(conn.tokenId, new Set([conn]));

    this.rescheduleExpiryTimer(conn);
    return true;
  }

  private unregisterConnection(conn: BaseStreamConnection): void {
    conn.closed = true;
    if (conn.keepaliveTimer) {
      clearInterval(conn.keepaliveTimer);
      conn.keepaliveTimer = undefined;
    }
    if (conn.expiryTimer) {
      clearTimeout(conn.expiryTimer);
      conn.expiryTimer = undefined;
    }
    this.connections.delete(conn);
    const pGroup = this.byPrincipal.get(conn.principalId);
    if (pGroup) {
      pGroup.delete(conn);
      if (!pGroup.size) this.byPrincipal.delete(conn.principalId);
    }
    const tGroup = this.byToken.get(conn.tokenId);
    if (tGroup) {
      tGroup.delete(conn);
      if (!tGroup.size) this.byToken.delete(conn.tokenId);
    }
  }

  private schedulePump(conn: BaseStreamConnection): void {
    if (conn.closed || this.stopped || this.store.isClosed) return;
    if (conn.pumping) {
      conn.pumpAgain = true;
      return;
    }
    conn.pumping = true;
    void this.runPump(conn).finally(() => {
      conn.pumping = false;
      if (conn.pumpAgain && !conn.closed && !this.stopped && !this.store.isClosed) {
        conn.pumpAgain = false;
        this.schedulePump(conn);
      }
    });
  }

  private async runPump(conn: BaseStreamConnection): Promise<void> {
    while (!conn.closed && !this.stopped && !this.store.isClosed) {
      if (!this.verifyConnectionAuthOrClose(conn)) return;

      let batch: Awaited<ReturnType<PersonalAgentEventsService['fetchInboxBatch']>>;
      try {
        // Re-resolve live grants against current directory snapshot on every batch (even after grant updates).
        const liveAuth = await this.refreshLiveAuthIfNeeded(conn);
        if (!liveAuth) return;
        batch = await this.eventsService.fetchInboxBatch(liveAuth, {
          afterSeq: conn.lastSentSeq,
          projectId: conn.projectId,
          subscriptionId: conn.subscriptionId,
          limit: STREAM_BATCH_LIMIT,
        });
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) {
          conn.closeWithAuthError(4401, error.code);
          return;
        }
        if (error instanceof HttpError && error.status === 403) {
          conn.closeWithAuthError(4403, error.code);
          return;
        }
        return;
      }

      if (!batch.items.length) return;

      for (const item of batch.items) {
        if (conn.closed || this.stopped) return;
        if (conn.isBackpressured()) {
          conn.closeWithSlowConsumer();
          return;
        }
        if (!conn.sendEvent(item as unknown as Json, item.seq)) {
          return;
        }
        conn.lastSentSeq = item.seq;
      }

      if (!batch.hasMore) return;
      // Yield between pages so incoming ack/ping/close frames are processed without starvation.
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }

  /**
   * Keeps `conn.auth` aligned when the principal's `authorization_revision` advances while still active
   * (e.g. lost access to one repo while retaining access to another), while immediately failing closed
   * if the token was revoked/expired or the user was disabled.
   */
  private async refreshLiveAuthIfNeeded(conn: BaseStreamConnection): Promise<AuthenticatedAgentToken | null> {
    if (this.clock() >= conn.tokenExpiresAtMs) {
      conn.closeWithAuthError(4401, 'agent_token_expired');
      return null;
    }
    if (!this.store.directory.activePerson(conn.principalId)) {
      conn.closeWithAuthError(4403, 'principal_inactive');
      return null;
    }
    try {
      assertCurrent(conn.auth.actor);
      return conn.auth;
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        conn.closeWithAuthError(4401, error.code);
        return null;
      }
      if (error instanceof HttpError && error.status === 409 && error.code === 'authorization_changed') {
        // Re-verify token row (scopes, project_ids, expires_at) in PostgreSQL and re-resolve live attenuated actor.
        const [tok] = await this.store.pg.sql`
          SELECT * FROM agent_api_tokens
          WHERE id = ${conn.tokenId} AND revoked_at IS NULL`;
        return this.applyLiveTokenRow(conn, tok);
      }
      conn.closeWithAuthError(4403, error instanceof HttpError ? error.code : 'unauthorized');
      return null;
    }
  }

  private rebuildTokenActor(prev: AuthenticatedAgentToken): AuthenticatedAgentToken | null {
    try {
      const guarded = buildLiveAgentTokenActor(this.store, prev.token, this.clock);
      return { ...prev, actor: guarded };
    } catch {
      return null;
    }
  }

  /**
   * Handles incoming RFC 6455 WebSocket upgrades on `/api/agent/v1/events/ws`.
   * Returns `true` if the path matched (including auth/limit rejections), `false` otherwise.
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    let url: URL;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return false;
    }
    if (url.pathname !== '/api/agent/v1/events/ws') return false;
    socket.on('error', () => {});
    void this.upgradeWs(req, socket, head, url).catch(() => {
      if (!socket.destroyed) socket.destroy();
    });
    return true;
  }

  private async upgradeWs(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL): Promise<void> {
    if (this.stopped || safeShutdown.pausing) {
      writeRawHttpJson(socket, 503, 'Service Unavailable', { ok: false, error: 'maintenance_paused' });
      return;
    }

    try {
      assertNoQueryToken(url);
    } catch (error) {
      const err = error instanceof HttpError ? error : new HttpError(400, 'query_token_forbidden');
      writeRawHttpJson(socket, err.status, 'Bad Request', {
        ok: false,
        error: err.code,
        ...(err.detail !== undefined ? { detail: err.detail } : {}),
      });
      return;
    }

    let auth: AuthenticatedAgentToken;
    try {
      auth = await authenticateAgentToken(this.store, req.headers.authorization);
    } catch (error) {
      const err = error instanceof HttpError ? error : new HttpError(401, 'invalid_agent_token');
      writeRawHttpJson(
        socket,
        err.status,
        err.status === 401 ? 'Unauthorized' : 'Forbidden',
        { ok: false, error: err.code },
        { 'WWW-Authenticate': 'Bearer realm="launchpad-agent-api"' },
      );
      return;
    }

    if (!auth.token.scopes.includes('read')) {
      writeRawHttpJson(socket, 403, 'Forbidden', {
        ok: false,
        error: 'token_scope_forbidden',
        field: 'scopes',
        detail: { required_scope: 'read', granted_scopes: auth.token.scopes },
      });
      return;
    }

    let init: Awaited<ReturnType<PersonalAgentEventsService['getStreamInitialState']>>;
    const consumerIdRaw = url.searchParams.get('consumer_id') || undefined;
    try {
      const afterSeq = parseOptionalNonNegInt(url.searchParams.get('after_seq'), 'after_seq');
      init = await this.eventsService.getStreamInitialState(auth, {
        consumer_id: consumerIdRaw,
        after_seq: afterSeq,
        subscription_id: url.searchParams.get('subscription_id') || undefined,
        project: url.searchParams.get('project') || undefined,
      });
    } catch (error) {
      const err = error instanceof HttpError ? error : new HttpError(400, 'invalid_request');
      const reason = err.status === 403 ? 'Forbidden' : err.status === 404 ? 'Not Found' : 'Bad Request';
      writeRawHttpJson(socket, err.status, reason, {
        ok: false,
        error: err.code,
        ...(err.field ? { field: err.field } : {}),
        ...(err.detail !== undefined ? { detail: err.detail } : {}),
      });
      return;
    }

    const existing = this.byPrincipal.get(auth.actor.principal_id);
    if (existing && existing.size >= this.maxConnectionsPerUser) {
      writeRawHttpJson(socket, 429, 'Too Many Requests', {
        ok: false,
        error: 'agent_event_connection_limit_reached',
        detail: { max_connections_per_user: this.maxConnectionsPerUser },
      });
      return;
    }

    const ws: WsConnection | null = upgradeHttpToWs(req, socket, head, {
      maxMessageBytes: this.maxWsFrameBytes,
    });
    if (!ws) return;
    (socket as { setTimeout?: (ms: number) => void }).setTimeout?.(0);

    const conn: BaseStreamConnection = {
      id: this.nextConnId++,
      kind: 'ws',
      principalId: auth.actor.principal_id,
      tokenId: auth.token.id,
      tokenExpiresAtMs: Date.parse(auth.token.expires_at),
      auth,
      consumerId: consumerIdRaw,
      consumerKey: init.state.consumer_key,
      subscriptionId: init.subscriptionId,
      projectId: init.projectId,
      lastSentSeq: init.state.cursor_seq,
      closed: false,
      pumping: false,
      pumpAgain: false,
      keepaliveTimer: undefined,
      expiryTimer: undefined,
      closeWithAuthError: (wsCode, code) => {
        if (conn.closed) return;
        this.unregisterConnection(conn);
        if (ws.open) {
          ws.sendJson({ type: 'error', code });
          ws.close(wsCode, code);
        } else {
          ws.destroy();
        }
      },
      closeWithMaintenance: reason => {
        if (conn.closed) return;
        this.unregisterConnection(conn);
        if (ws.open) {
          ws.sendJson({ type: 'closing', reason });
          ws.close(1001, reason);
        } else {
          ws.destroy();
        }
      },
      closeWithSlowConsumer: () => {
        if (conn.closed) return;
        this.unregisterConnection(conn);
        if (ws.open) {
          ws.sendJson({ type: 'error', code: 'slow_consumer' });
          ws.close(4429, 'slow_consumer');
        } else {
          ws.destroy();
        }
      },
      sendEvent: (item, seq) => {
        if (conn.closed || !ws.open) return false;
        return ws.sendJson({ type: 'event', seq, event: item });
      },
      isBackpressured: () => ws.bufferedAmount > this.maxBufferedBytes,
    };

    if (!this.registerConnection(conn)) {
      ws.sendJson({ type: 'error', code: 'agent_event_connection_limit_reached' });
      ws.close(4429, 'connection_limit_reached');
      return;
    }

    ws.on('error', () => {
      this.unregisterConnection(conn);
    });
    ws.on('close', () => {
      this.unregisterConnection(conn);
    });

    let invalidFrames = 0;
    ws.on('text', (raw: string) => {
      if (conn.closed) return;
      let msg: Json;
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not_object');
        msg = parsed as Json;
      } catch {
        invalidFrames++;
        ws.sendJson({ type: 'error', code: 'invalid_frame' });
        if (invalidFrames >= MAX_INVALID_WS_FRAMES) ws.close(1008, 'too_many_invalid_frames');
        return;
      }

      const type = typeof msg.type === 'string' ? msg.type : '';
      if (type === 'ping') {
        if (!this.verifyConnectionAuthOrClose(conn)) return;
        ws.sendJson({ type: 'pong', ts: msg.ts !== undefined ? msg.ts : this.clock() });
        return;
      }
      if (type === 'ack') {
        void this.handleWsAck(conn, ws, msg).catch(() => {});
        return;
      }

      invalidFrames++;
      ws.sendJson({ type: 'error', code: 'unknown_frame_type' });
      if (invalidFrames >= MAX_INVALID_WS_FRAMES) ws.close(1008, 'too_many_invalid_frames');
    });

    conn.keepaliveTimer = setInterval(() => {
      if (conn.closed) return;
      if (!this.verifyConnectionAuthOrClose(conn)) return;
      if (ws.open) ws.ping();
    }, this.keepaliveMs);
    conn.keepaliveTimer.unref?.();

    // Send hello immediately, then replay backlog and seamlessly transition to live push.
    ws.sendJson({
      type: 'hello',
      consumer_key: init.state.consumer_key,
      cursor_seq: init.state.cursor_seq,
      last_acked_seq: init.state.last_acked_seq,
      latest_seq: init.state.latest_seq,
      retention_hours: init.state.retention_hours,
      expired_gap: init.state.expired_gap,
    });
    this.schedulePump(conn);
  }

  private async handleWsAck(conn: BaseStreamConnection, ws: WsConnection, msg: Json): Promise<void> {
    if (conn.closed) return;
    const liveAuth = await this.refreshLiveAuthIfNeeded(conn);
    if (!liveAuth) return;
    try {
      const ackArgs: Json = {
        seq: msg.seq,
        ...(typeof msg.consumer_id === 'string'
          ? { consumer_id: msg.consumer_id }
          : (conn.consumerId ? { consumer_id: conn.consumerId } : {})),
      };
      const result = await this.eventsService.ackCursor(liveAuth, ackArgs);
      if (!conn.closed && ws.open) {
        ws.sendJson({
          type: 'ack_ok',
          seq: result.last_acked_seq,
          consumer_key: result.consumer_key,
          advanced: result.advanced,
        });
      }
    } catch (error) {
      if (conn.closed || !ws.open) return;
      if (error instanceof HttpError && error.status === 401) {
        conn.closeWithAuthError(4401, error.code);
        return;
      }
      ws.sendJson({
        type: 'error',
        code: error instanceof HttpError ? error.code : 'ack_failed',
        ...(error instanceof HttpError && error.detail !== undefined ? { detail: error.detail } : {}),
      });
    }
  }

  /**
   * Handles SSE real-time streams on `GET /api/agent/v1/events/stream`.
   * Assumes Bearer authentication has already succeeded (query-string tokens must be rejected beforehand).
   */
  async handleSse(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    auth: AuthenticatedAgentToken,
  ): Promise<void> {
    if ((req.method || 'GET') !== 'GET') {
      fail(405, 'method_not_allowed');
    }
    if (this.stopped || safeShutdown.pausing) {
      fail(503, 'maintenance_paused');
    }
    if (!auth.token.scopes.includes('read')) {
      fail(403, 'token_scope_forbidden', 'scopes', {
        required_scope: 'read',
        granted_scopes: auth.token.scopes,
      });
    }

    const consumerIdRaw = url.searchParams.get('consumer_id') || undefined;
    const queryAfterSeq = parseOptionalNonNegInt(url.searchParams.get('after_seq'), 'after_seq');
    const afterSeq = queryAfterSeq !== undefined ? queryAfterSeq : parseLastEventIdHeader(req);
    const init = await this.eventsService.getStreamInitialState(auth, {
      consumer_id: consumerIdRaw,
      after_seq: afterSeq,
      subscription_id: url.searchParams.get('subscription_id') || undefined,
      project: url.searchParams.get('project') || undefined,
    });

    const existing = this.byPrincipal.get(auth.actor.principal_id);
    if (existing && existing.size >= this.maxConnectionsPerUser) {
      fail(429, 'agent_event_connection_limit_reached', undefined, {
        max_connections_per_user: this.maxConnectionsPerUser,
      });
    }

    req.setTimeout(0);
    res.setTimeout(0);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const writeSafe = (chunk: string): boolean => {
      if (res.destroyed || res.writableEnded) return false;
      try {
        res.write(chunk);
        return true;
      } catch {
        return false;
      }
    };

    const conn: BaseStreamConnection = {
      id: this.nextConnId++,
      kind: 'sse',
      principalId: auth.actor.principal_id,
      tokenId: auth.token.id,
      tokenExpiresAtMs: Date.parse(auth.token.expires_at),
      auth,
      consumerId: consumerIdRaw,
      consumerKey: init.state.consumer_key,
      subscriptionId: init.subscriptionId,
      projectId: init.projectId,
      lastSentSeq: init.state.cursor_seq,
      closed: false,
      pumping: false,
      pumpAgain: false,
      keepaliveTimer: undefined,
      expiryTimer: undefined,
      closeWithAuthError: (_wsCode, code) => {
        if (conn.closed) return;
        this.unregisterConnection(conn);
        writeSafe(`event: error\ndata: ${JSON.stringify({ code })}\n\n`);
        try { res.end(); } catch {}
      },
      closeWithMaintenance: reason => {
        if (conn.closed) return;
        this.unregisterConnection(conn);
        writeSafe(`event: closing\ndata: ${JSON.stringify({ reason })}\n\n`);
        try { res.end(); } catch {}
      },
      closeWithSlowConsumer: () => {
        if (conn.closed) return;
        this.unregisterConnection(conn);
        writeSafe(`event: error\ndata: ${JSON.stringify({ code: 'slow_consumer' })}\n\n`);
        try { res.end(); } catch {}
      },
      sendEvent: (item, seq) => {
        if (conn.closed) return false;
        return writeSafe(`id: ${seq}\nevent: message\ndata: ${JSON.stringify(item)}\n\n`);
      },
      isBackpressured: () => (res.writableLength ?? 0) > this.maxBufferedBytes,
    };

    if (!this.registerConnection(conn)) {
      writeSafe(`event: error\ndata: ${JSON.stringify({ code: 'agent_event_connection_limit_reached' })}\n\n`);
      try { res.end(); } catch {}
      return;
    }

    const cleanup = () => {
      this.unregisterConnection(conn);
    };
    req.once('close', cleanup);
    res.once('close', cleanup);
    res.once('error', cleanup);

    conn.keepaliveTimer = setInterval(() => {
      if (conn.closed) return;
      if (!this.verifyConnectionAuthOrClose(conn)) return;
      if (!writeSafe(': keepalive\n\n')) {
        cleanup();
      }
    }, this.keepaliveMs);
    conn.keepaliveTimer.unref?.();

    // Emit initial hello metadata frame then replay backlog and transition to live push.
    writeSafe(`event: hello\ndata: ${JSON.stringify(init.state)}\n\n`);
    this.schedulePump(conn);
  }

  closeAll(reason = 'maintenance'): void {
    for (const conn of [...this.connections]) {
      conn.closeWithMaintenance(reason);
    }
  }

  async close(reason = 'maintenance'): Promise<void> {
    this.stopped = true;
    this.closeAll(reason);
    this.unfollowPause?.();
    this.unfollowPause = undefined;
    const unlisteners = [this.unlistenInbox, this.unlistenRevoked, this.unlistenUpdated, this.unlistenIdentity];
    this.unlistenInbox = undefined;
    this.unlistenRevoked = undefined;
    this.unlistenUpdated = undefined;
    this.unlistenIdentity = undefined;
    await Promise.allSettled(unlisteners.map(fn => fn?.()));
  }
}
