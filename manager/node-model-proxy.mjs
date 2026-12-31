import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const MAX_PROXY_REQUEST_BYTES = 16 * 1024 * 1024;
const SSH_TUNNEL_PATH_RE = /^\/v1\/ssh\/tunnel\/[a-f0-9]{48}$/;
const SSH_TUNNEL_CHUNK_BYTES = 64 * 1024;
const SSH_TUNNEL_WINDOW_BYTES = 512 * 1024;
const SSH_TUNNEL_ACK_THRESHOLD = 128 * 1024;
const SSH_TUNNEL_MAX_RECV_EXCESS = SSH_TUNNEL_WINDOW_BYTES * 2;
const MAX_SSH_TUNNEL_HEAD_BYTES = 256 * 1024;

function writeUpgradeRefusal(socket, status, error) {
  if (!socket || socket.destroyed) return;
  const reason = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'Refused';
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n` +
    JSON.stringify({ ok: false, error }),
  );
}

function extractRunToken(headers) {
  const auth = typeof headers.authorization === 'string' ? headers.authorization.trim() : '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const xApiKey = typeof headers['x-api-key'] === 'string' ? headers['x-api-key'].trim() : '';
  if (xApiKey) return xApiKey;
  const xGoog = typeof headers['x-goog-api-key'] === 'string' ? headers['x-goog-api-key'].trim() : '';
  if (xGoog) return xGoog;
  return '';
}

function readRequestBody(req, limit = MAX_PROXY_REQUEST_BYTES) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > limit) {
        rejectBody(Object.assign(new Error('gateway_request_too_large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', rejectBody);
  });
}

/**
 * Node-local UDS passthrough gateway (`/run/model-gateway/gateway.sock`).
 * Containers authenticate with their short-lived `rrt_...` run token (model requests), `rsg_...` SSH grant
 * (`/v1/ssh/{check,sign,tunnel}`), or `rsec_...` project secret grant (`/v1/secrets/{list,get,env,add}`),
 * never seeing long-term API keys, project secrets at rest, SSH private keys or real SSH addresses.
 * Requests and `Upgrade: bot-ssh-tunnel` streams are relayed to the control plane over the active authenticated
 * node WS connection, with HTTPS streaming fallback (`/cluster/nodes/model-proxy`, `/cluster/nodes/ssh-tunnel`).
 */
export class NodeModelProxy {
  constructor(options) {
    this.socketPath = resolve(options.socketPath || '/run/model-gateway/gateway.sock');
    this.baseUrl = String(options.baseUrl || '').replace(/\/+$/, '');
    this.getSessionToken = options.getSessionToken;
    this.sendWsFrame = options.sendWsFrame ?? null;
    this.isWsOpen = options.isWsOpen ?? (() => false);
    this.isWsBackpressured = options.isWsBackpressured ?? (() => false);
    this.onWsDrain = options.onWsDrain ?? (() => () => {});
    this.server = null;
    this._wsStreams = new Map(); // streamId -> { res, headSent }
    this._wsTunnels = new Map(); // streamId -> per-stream WS SSH tunnel state with credit window
    this._httpTunnels = new Set(); // active raw sockets for HTTP-upgrade fallback
  }

  async start() {
    if (this.server) return this.socketPath;
    await mkdir(dirname(this.socketPath), { recursive: true, mode: 0o755 });
    await unlink(this.socketPath).catch(() => {});

    const server = http.createServer((req, res) => {
      void this._handleRequest(req, res);
    });
    server.on('upgrade', (req, socket, head) => {
      void this._handleUpgrade(req, socket, head);
    });
    server.requestTimeout = 0;
    server.headersTimeout = 30_000;

    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(this.socketPath, () => {
        server.off('error', rejectListen);
        resolveListen();
      });
    });
    await chmod(this.socketPath, 0o660).catch(() => {});
    this.server = server;
    return this.socketPath;
  }

  /**
   * Routes incoming `model.response.*` and `ssh.tunnel.*` frames received on the node WebSocket to local UDS sockets.
   */
  handleWsFrame(msg) {
    const type = String(msg?.type || '');
    if (type.startsWith('ssh.tunnel.')) {
      return this._handleWsSshTunnelFrame(msg);
    }
    const streamId = String(msg?.stream_id || '');
    const entry = this._wsStreams.get(streamId);
    if (!entry) return false;
    const { res } = entry;

    if (type === 'model.response.head') {
      if (!entry.headSent && !res.headersSent && !res.destroyed) {
        entry.headSent = true;
        const status = Number.isSafeInteger(msg.status) ? msg.status : 200;
        const headers = msg.headers && typeof msg.headers === 'object' ? { ...msg.headers } : {};
        delete headers['transfer-encoding'];
        delete headers['connection'];
        res.writeHead(status, headers);
      }
      return true;
    }

    if (type === 'model.response.chunk') {
      if (!res.destroyed && !res.writableEnded) {
        if (!entry.headSent && !res.headersSent) {
          entry.headSent = true;
          res.writeHead(200);
        }
        const chunk = Buffer.from(String(msg.data_b64 || ''), 'base64');
        if (chunk.length) res.write(chunk);
      }
      return true;
    }

    if (type === 'model.response.end') {
      this._wsStreams.delete(streamId);
      if (!res.destroyed && !res.writableEnded) res.end();
      return true;
    }

    if (type === 'model.response.error') {
      this._wsStreams.delete(streamId);
      if (!res.headersSent && !res.destroyed) {
        const status = Number.isSafeInteger(msg.status) ? msg.status : 502;
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { message: String(msg.error || 'model_gateway_error') } }));
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
      return true;
    }

    return false;
  }

  _cleanupWsTunnel(streamId, entry) {
    this._wsTunnels.delete(streamId);
    entry.closed = true;
    entry.pendingChunks.length = 0;
    entry.pendingBytes = 0;
    entry.unsubWsDrain?.();
    entry.unsubWsDrain = null;
    if (entry.onSocketDrain) {
      entry.socket.off('drain', entry.onSocketDrain);
      entry.onSocketDrain = null;
    }
    entry.waitingSocketDrain = false;
  }

  _pumpWsTunnelOutbound(streamId, entry) {
    if (entry.closed || !entry.upgraded) return;
    entry.unsubWsDrain?.();
    entry.unsubWsDrain = null;
    const { socket } = entry;

    while (entry.pendingBytes > 0 && entry.sendWindow > 0) {
      if (this.isWsBackpressured()) {
        if (!entry.socketPaused) {
          entry.socketPaused = true;
          socket.pause();
        }
        entry.unsubWsDrain = this.onWsDrain(() => {
          entry.unsubWsDrain = null;
          this._pumpWsTunnelOutbound(streamId, entry);
        });
        return;
      }
      const head = entry.pendingChunks[0];
      const take = Math.min(head.length, entry.sendWindow, SSH_TUNNEL_CHUNK_BYTES);
      const slice = take === head.length ? entry.pendingChunks.shift() : head.subarray(0, take);
      if (take < head.length) entry.pendingChunks[0] = head.subarray(take);
      entry.pendingBytes -= take;
      entry.sendWindow -= take;

      const sent = this.sendWsFrame?.({
        type: 'ssh.tunnel.data',
        stream_id: streamId,
        data_b64: slice.toString('base64'),
      });
      if (!sent) {
        this._cleanupWsTunnel(streamId, entry);
        socket.destroy();
        return;
      }
    }

    if (entry.pendingBytes === 0 && entry.localEnded && !entry.eofSent) {
      entry.eofSent = true;
      this.sendWsFrame?.({ type: 'ssh.tunnel.eof', stream_id: streamId });
      return;
    }

    if (entry.pendingBytes > 0 || entry.sendWindow <= 0 || this.isWsBackpressured()) {
      if (!entry.socketPaused) {
        entry.socketPaused = true;
        socket.pause();
      }
      if (entry.sendWindow > 0 && this.isWsBackpressured()) {
        entry.unsubWsDrain = this.onWsDrain(() => {
          entry.unsubWsDrain = null;
          this._pumpWsTunnelOutbound(streamId, entry);
        });
      }
      return;
    }

    if (entry.socketPaused && !entry.localEnded) {
      entry.socketPaused = false;
      socket.resume();
    }
  }

  _handleWsSshTunnelFrame(msg) {
    const streamId = String(msg?.stream_id || '');
    const entry = this._wsTunnels.get(streamId);
    if (!entry) return false;
    const { socket } = entry;
    const type = String(msg.type || '');

    if (type === 'ssh.tunnel.opened') {
      if (entry.closed || entry.upgraded) return true;
      if (socket.destroyed) {
        this._cleanupWsTunnel(streamId, entry);
        this.sendWsFrame?.({ type: 'ssh.tunnel.close', stream_id: streamId, had_error: true });
        return true;
      }
      entry.upgraded = true;
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: bot-ssh-tunnel\r\n\r\n');
      socket.on('data', chunk => {
        if (entry.closed) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (!buf.length) return;
        entry.pendingChunks.push(buf);
        entry.pendingBytes += buf.length;
        this._pumpWsTunnelOutbound(streamId, entry);
      });
      socket.on('end', () => {
        if (entry.closed) return;
        entry.localEnded = true;
        this._pumpWsTunnelOutbound(streamId, entry);
      });
      entry.socketPaused = false;
      socket.resume();
      return true;
    }

    if (type === 'ssh.tunnel.window') {
      const bytes = Number(msg.bytes);
      if (!entry.closed && entry.upgraded && Number.isSafeInteger(bytes) && bytes > 0 && bytes <= SSH_TUNNEL_MAX_RECV_EXCESS) {
        entry.sendWindow = Math.min(SSH_TUNNEL_WINDOW_BYTES * 2, entry.sendWindow + bytes);
        this._pumpWsTunnelOutbound(streamId, entry);
      }
      return true;
    }

    if (type === 'ssh.tunnel.refused') {
      this._cleanupWsTunnel(streamId, entry);
      const status = Number.isSafeInteger(msg.status) && msg.status >= 400 && msg.status < 600 ? msg.status : 502;
      const error = typeof msg.error === 'string' && /^[a-z0-9_]{1,64}$/.test(msg.error) ? msg.error : 'ssh_broker_unavailable';
      if (!entry.upgraded) writeUpgradeRefusal(socket, status, error);
      else socket.destroy();
      return true;
    }

    if (type === 'ssh.tunnel.data') {
      if (!entry.closed && entry.upgraded && !socket.destroyed && !socket.writableEnded) {
        const chunk = Buffer.from(String(msg.data_b64 || ''), 'base64');
        if (!chunk.length) return true;
        if (entry.heldAck + chunk.length > SSH_TUNNEL_MAX_RECV_EXCESS) {
          this._cleanupWsTunnel(streamId, entry);
          this.sendWsFrame?.({ type: 'ssh.tunnel.close', stream_id: streamId, had_error: true });
          socket.destroy();
          return true;
        }
        const ok = socket.write(chunk);
        if (ok && !entry.waitingSocketDrain) {
          entry.pendingAck += chunk.length;
          if (entry.pendingAck >= SSH_TUNNEL_ACK_THRESHOLD) {
            const ack = entry.pendingAck;
            entry.pendingAck = 0;
            this.sendWsFrame?.({ type: 'ssh.tunnel.window', stream_id: streamId, bytes: ack });
          }
        } else {
          entry.heldAck += chunk.length;
          if (!entry.waitingSocketDrain) {
            entry.waitingSocketDrain = true;
            entry.onSocketDrain = () => {
              entry.waitingSocketDrain = false;
              entry.onSocketDrain = null;
              if (entry.closed) return;
              const ack = entry.heldAck + entry.pendingAck;
              entry.heldAck = 0;
              entry.pendingAck = 0;
              if (ack > 0) this.sendWsFrame?.({ type: 'ssh.tunnel.window', stream_id: streamId, bytes: ack });
            };
            socket.once('drain', entry.onSocketDrain);
          }
        }
      }
      return true;
    }

    if (type === 'ssh.tunnel.eof') {
      if (!entry.closed && entry.upgraded && !socket.destroyed && !socket.writableEnded) {
        socket.end();
      }
      return true;
    }

    if (type === 'ssh.tunnel.close') {
      const wasUpgraded = entry.upgraded;
      this._cleanupWsTunnel(streamId, entry);
      if (!wasUpgraded) {
        writeUpgradeRefusal(socket, 502, 'ssh_broker_unavailable');
      } else if (msg.had_error) {
        socket.destroy();
      } else if (!socket.destroyed && !socket.writableEnded) {
        socket.end();
      }
      return true;
    }

    return false;
  }

  failAllWsStreams(reason = 'node_ws_disconnected') {
    for (const [streamId, entry] of [...this._wsStreams.entries()]) {
      this._wsStreams.delete(streamId);
      if (!entry.res.headersSent && !entry.res.destroyed) {
        entry.res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        entry.res.end(JSON.stringify({ error: { message: reason } }));
      } else if (!entry.res.destroyed && !entry.res.writableEnded) {
        entry.res.end();
      }
    }
    for (const [streamId, entry] of [...this._wsTunnels.entries()]) {
      const wasUpgraded = entry.upgraded;
      this._cleanupWsTunnel(streamId, entry);
      if (!wasUpgraded) writeUpgradeRefusal(entry.socket, 502, 'ssh_broker_unavailable');
      else entry.socket.destroy();
    }
  }

  async _handleUpgrade(req, socket, head) {
    socket.on('error', () => {});
    socket.setTimeout(0);
    const reqPath = req.url || '';
    if (req.method !== 'GET' || String(req.headers.upgrade || '').toLowerCase() !== 'bot-ssh-tunnel' || !SSH_TUNNEL_PATH_RE.test(reqPath)) {
      writeUpgradeRefusal(socket, 400, 'invalid_request');
      return;
    }
    if (head && head.length > MAX_SSH_TUNNEL_HEAD_BYTES) {
      writeUpgradeRefusal(socket, 413, 'invalid_request');
      return;
    }
    const runToken = extractRunToken(req.headers);
    if (!runToken) {
      writeUpgradeRefusal(socket, 401, 'ssh_grant_invalid');
      return;
    }

    // Prefer multiplexing over active authenticated node WS; fallback to authenticated HTTP Upgrade `/cluster/nodes/ssh-tunnel`.
    if (this.sendWsFrame && this.isWsOpen()) {
      const streamId = randomBytes(12).toString('hex');
      const entry = {
        socket,
        upgraded: false,
        closed: false,
        sendWindow: SSH_TUNNEL_WINDOW_BYTES,
        pendingChunks: [],
        pendingBytes: 0,
        localEnded: false,
        eofSent: false,
        socketPaused: true,
        unsubWsDrain: null,
        pendingAck: 0,
        heldAck: 0,
        waitingSocketDrain: false,
        onSocketDrain: null,
      };
      socket.pause();
      this._wsTunnels.set(streamId, entry);
      const onClose = hadError => {
        if (this._wsTunnels.has(streamId)) {
          const wasUpgraded = entry.upgraded;
          this._cleanupWsTunnel(streamId, entry);
          this.sendWsFrame({
            type: 'ssh.tunnel.close',
            stream_id: streamId,
            had_error: Boolean(hadError || !wasUpgraded || !socket.readableEnded),
          });
        }
      };
      const onError = () => {
        if (this._wsTunnels.has(streamId)) {
          this._cleanupWsTunnel(streamId, entry);
          this.sendWsFrame({ type: 'ssh.tunnel.close', stream_id: streamId, had_error: true });
        }
        socket.destroy();
      };
      socket.once('close', onClose);
      socket.on('error', onError);
      const sent = this.sendWsFrame({
        type: 'ssh.tunnel.open',
        stream_id: streamId,
        path: reqPath,
        headers: {
          authorization: String(req.headers.authorization || `Bearer ${runToken}`),
          upgrade: 'bot-ssh-tunnel',
          connection: 'Upgrade',
        },
        ...(head?.length ? { head_b64: Buffer.from(head).toString('base64') } : {}),
      });
      if (sent) return;
      this._cleanupWsTunnel(streamId, entry);
      socket.off('close', onClose);
      socket.off('error', onError);
      socket.resume();
    }

    const sessionToken = this.getSessionToken?.();
    if (!sessionToken || !this.baseUrl) {
      writeUpgradeRefusal(socket, 503, 'ssh_broker_unavailable');
      return;
    }

    const tunnelUrl = new URL('/cluster/nodes/ssh-tunnel', this.baseUrl);
    tunnelUrl.searchParams.set('path', reqPath);
    const transport = tunnelUrl.protocol === 'https:' ? https : http;
    const upstream = transport.request(tunnelUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${sessionToken}`,
        'x-bot-ssh-grant': runToken,
        Connection: 'Upgrade',
        Upgrade: 'bot-ssh-tunnel',
      },
    });
    upstream.setTimeout(0);

    let settled = false;
    socket.once('close', () => {
      if (!settled) {
        settled = true;
        upstream.destroy();
      }
    });

    upstream.on('upgrade', (upRes, upSock, upHead) => {
      upSock.on('error', () => {});
      if (settled || socket.destroyed || upRes.statusCode !== 101) {
        upSock.destroy();
        if (!settled) {
          settled = true;
          writeUpgradeRefusal(socket, 502, 'ssh_broker_unavailable');
        }
        return;
      }
      settled = true;
      upSock.setTimeout(0);
      this._httpTunnels.add(socket);
      this._httpTunnels.add(upSock);
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: bot-ssh-tunnel\r\n\r\n');
      if (upHead?.length) socket.write(upHead);
      if (head?.length) upSock.write(head);
      socket.pipe(upSock);
      upSock.pipe(socket);
      const cleanup = () => {
        this._httpTunnels.delete(socket);
        this._httpTunnels.delete(upSock);
      };
      socket.on('close', hadError => {
        this._httpTunnels.delete(socket);
        if (hadError || !socket.readableEnded) upSock.destroy();
      });
      upSock.on('close', hadError => {
        this._httpTunnels.delete(upSock);
        if (hadError || !upSock.readableEnded) socket.destroy();
      });
      socket.on('error', () => { cleanup(); upSock.destroy(); socket.destroy(); });
      upSock.on('error', () => { cleanup(); socket.destroy(); upSock.destroy(); });
    });

    upstream.on('response', upRes => {
      let body = '';
      upRes.on('data', chunk => { if (body.length < 4096) body += chunk; });
      upRes.on('end', () => {
        if (settled) return;
        settled = true;
        let error = 'ssh_broker_unavailable';
        try {
          const parsed = JSON.parse(body);
          if (typeof parsed?.error === 'string' && /^[a-z0-9_]{1,64}$/.test(parsed.error)) error = parsed.error;
        } catch {}
        writeUpgradeRefusal(socket, upRes.statusCode || 502, error);
      });
      upRes.on('error', () => {
        if (!settled) {
          settled = true;
          writeUpgradeRefusal(socket, 502, 'ssh_broker_unavailable');
        }
      });
    });

    upstream.on('error', () => {
      if (!settled) {
        settled = true;
        writeUpgradeRefusal(socket, 502, 'ssh_broker_unavailable');
      }
    });
    upstream.end();
  }

  async _handleRequest(req, res) {
    req.setTimeout(0);
    res.setTimeout(0);
    const runToken = extractRunToken(req.headers);
    if (!runToken) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'missing_run_token' } }));
      return;
    }

    let bodyBuf;
    try {
      bodyBuf = await readRequestBody(req);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(err?.status || 400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { message: err?.message || 'invalid_request' } }));
      }
      return;
    }

    const reqPath = req.url || '/v1/chat/completions';
    const method = req.method || 'POST';

    // Prefer multiplexing over active authenticated node WS; fallback to streaming HTTP `/cluster/nodes/model-proxy`.
    if (this.sendWsFrame && this.isWsOpen()) {
      const streamId = randomBytes(12).toString('hex');
      const forwardHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) {
        const lk = k.toLowerCase();
        if (['host', 'connection', 'transfer-encoding', 'content-length'].includes(lk)) continue;
        if (v !== undefined) forwardHeaders[lk] = Array.isArray(v) ? v.join(', ') : String(v);
      }
      this._wsStreams.set(streamId, { res, headSent: false });
      res.once('close', () => {
        if (this._wsStreams.delete(streamId)) {
          this.sendWsFrame({ type: 'model.abort', stream_id: streamId });
        }
      });
      const sent = this.sendWsFrame({
        type: 'model.request',
        stream_id: streamId,
        method,
        path: reqPath,
        headers: forwardHeaders,
        body_b64: bodyBuf.toString('base64'),
      });
      if (sent) return;
      this._wsStreams.delete(streamId);
    }

    const sessionToken = this.getSessionToken?.();
    if (!sessionToken || !this.baseUrl) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: 'node_model_gateway_disconnected' } }));
      return;
    }

    const proxyUrl = new URL('/cluster/nodes/model-proxy', this.baseUrl);
    proxyUrl.searchParams.set('path', reqPath);
    proxyUrl.searchParams.set('method', method);

    const headers = {
      Authorization: `Bearer ${sessionToken}`,
      'x-bot-run-token': runToken,
      'Content-Type': String(req.headers['content-type'] || 'application/json'),
      'Content-Length': String(bodyBuf.length),
    };
    if (typeof req.headers.accept === 'string') headers.Accept = req.headers.accept;
    if (typeof req.headers['user-agent'] === 'string') headers['user-agent'] = req.headers['user-agent'];
    if (typeof req.headers['x-goog-api-client'] === 'string') headers['x-goog-api-client'] = req.headers['x-goog-api-client'];
    if (typeof req.headers['if-none-match'] === 'string') headers['if-none-match'] = req.headers['if-none-match'];
    if (typeof req.headers['if-modified-since'] === 'string') headers['if-modified-since'] = req.headers['if-modified-since'];
    if (typeof req.headers['x-bot-github-proxy-origin'] === 'string') headers['x-bot-github-proxy-origin'] = req.headers['x-bot-github-proxy-origin'];
    if (typeof req.headers['anthropic-version'] === 'string') headers['anthropic-version'] = req.headers['anthropic-version'];
    if (typeof req.headers['anthropic-beta'] === 'string') headers['anthropic-beta'] = req.headers['anthropic-beta'];

    const transport = proxyUrl.protocol === 'https:' ? https : http;
    const upstream = transport.request(proxyUrl, { method: 'POST', headers }, upRes => {
      const respHeaders = { ...upRes.headers };
      delete respHeaders['transfer-encoding'];
      delete respHeaders['connection'];
      if (!res.headersSent) {
        res.writeHead(upRes.statusCode || 502, respHeaders);
      }
      upRes.pipe(res);
    });
    upstream.setTimeout(0);
    upstream.on('error', err => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { message: err?.code || 'model_proxy_failed' } }));
      } else if (!res.writableEnded) {
        res.end();
      }
    });
    res.once('close', () => {
      if (!upstream.destroyed) upstream.destroy();
    });
    upstream.end(bodyBuf);
  }

  async close() {
    this.failAllWsStreams('node_model_proxy_closed');
    for (const sock of [...this._httpTunnels]) {
      this._httpTunnels.delete(sock);
      try { sock.destroy(); } catch {}
    }
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise(resolveClose => {
        srv.close(() => resolveClose());
        srv.closeAllConnections?.();
      });
    }
    await unlink(this.socketPath).catch(() => {});
  }
}
