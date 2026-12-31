import http from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createDisabledSpoolStats,
  DEFAULT_WEBHOOK_SPOOL_CONFIG,
  isGithubWebhookPath,
  parseSpoolConfigFromEnv,
  validateGithubWebhookHeaders,
  WebhookSpool,
} from './spool.mjs';

// Strict allowlist of upgrade paths permitted from the public edge gateway to the control plane (#1443, #340).
export const ALLOWED_UPGRADE_ROUTES = Object.freeze({
  '/cluster/nodes/ws': 'websocket',
  '/cluster/nodes/ssh-tunnel': 'bot-ssh-tunnel',
  '/api/agent/v1/events/ws': 'websocket',
});

const TRANSIENT_UPSTREAM_STATUSES = new Set([502, 503, 504]);

function hasConnectionUpgrade(header) {
  return String(header || '')
    .split(',')
    .some(token => token.trim().toLowerCase() === 'upgrade');
}

function sanitizeHeaderValue(value) {
  return String(value ?? '').replace(/[\r\n]/g, '');
}

function writeRawHttpError(socket, status, reason, errorCode) {
  if (socket.destroyed) return;
  const body = JSON.stringify({ error: errorCode });
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\n`
    + 'Content-Type: application/json; charset=utf-8\r\n'
    + `Content-Length: ${Buffer.byteLength(body)}\r\n`
    + 'Connection: close\r\n'
    + '\r\n'
    + body,
  );
}

function writeJsonResponse(res, status, payload, extraHeaders = {}) {
  if (res.destroyed || res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
    ...extraHeaders,
  });
  res.end(body);
}

function formatRawResponseHead(res) {
  const status = res.statusCode || 101;
  const message = sanitizeHeaderValue(res.statusMessage || (status === 101 ? 'Switching Protocols' : http.STATUS_CODES[status] || ''));
  let head = `HTTP/1.1 ${status} ${message}\r\n`;
  if (Array.isArray(res.rawHeaders) && res.rawHeaders.length >= 2) {
    for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
      const name = sanitizeHeaderValue(res.rawHeaders[i]);
      const val = sanitizeHeaderValue(res.rawHeaders[i + 1]);
      if (name) head += `${name}: ${val}\r\n`;
    }
  } else {
    for (const [k, v] of Object.entries(res.headers || {})) {
      if (v === undefined) continue;
      const vals = Array.isArray(v) ? v : [v];
      for (const item of vals) {
        head += `${sanitizeHeaderValue(k)}: ${sanitizeHeaderValue(item)}\r\n`;
      }
    }
  }
  return head + '\r\n';
}

function readBoundedBody(req, maxBytes) {
  return new Promise(resolveBody => {
    const contentLengthHeader = req.headers['content-length'];
    if (typeof contentLengthHeader === 'string' && /^\d+$/.test(contentLengthHeader.trim())) {
      const declared = Number(contentLengthHeader.trim());
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.pause?.();
        resolveBody({ status: 'too_large' });
        return;
      }
    }

    const chunks = [];
    let total = 0;
    let settled = false;

    const finish = result => {
      if (settled) return;
      settled = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('aborted', onAbort);
      req.off('error', onAbort);
      resolveBody(result);
    };

    const onData = chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        req.pause?.();
        finish({ status: 'too_large' });
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => finish({ status: 'ok', body: Buffer.concat(chunks, total) });
    const onAbort = () => finish({ status: 'aborted' });

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('aborted', onAbort);
    req.on('error', onAbort);
  });
}

/**
 * The edge network has this fixed gateway to the bot's single business listener, never the manager or other bot ports.
 * Neither the request URL nor Host header can select the upstream. The whole public entry passes here: the console waits
 * on GitHub and model calls, so an upstream may stay silent longer than a webhook delivery would.
 * WebSocket / tunnel upgrades are strictly allowlisted to cluster node paths and forwarded transparently to `bot:8791`.
 * Validated GitHub webhook deliveries (`POST /hooks/github/<48-hex>/<48-hex>`) attempt direct forwarding first and fall
 * back to bounded disk spooling with FIFO replay only on transient upstream failures (connection/timeout or 502/503/504).
 */
export function createWebhookProxy({
  upstreamHost = 'bot',
  upstreamPort = 8791,
  httpImpl = http,
  spool = null,
  maxPayloadBytes = spool?.maxPayloadBytes ?? DEFAULT_WEBHOOK_SPOOL_CONFIG.maxPayloadBytes,
  upstreamTimeoutMs = DEFAULT_WEBHOOK_SPOOL_CONFIG.upstreamTimeoutMs,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  const activeUpgrades = new Set();

  function forwardStreamingRequest(req, res) {
    let upstreamRes = null;
    let clientAborted = false;
    const upstream = httpImpl.request(
      { host: upstreamHost, port: upstreamPort, method: req.method, path: req.url, headers: req.headers, timeout: 120000 },
      response => {
        upstreamRes = response;
        if (clientAborted || res.destroyed) {
          response.destroy();
          return;
        }
        response.on('error', () => {
          if (clientAborted || res.destroyed) return;
          if (!res.headersSent) {
            res.writeHead(502);
            res.end();
          } else {
            res.destroy();
          }
        });
        const contentType = String(response.headers['content-type'] || '').toLowerCase();
        if (contentType.startsWith('text/event-stream')) {
          upstream.setTimeout(0);
          req.setTimeout?.(0);
          res.setTimeout?.(0);
        }
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      },
    );
    const abortUpstream = () => {
      if (clientAborted) return;
      clientAborted = true;
      if (upstreamRes && !upstreamRes.destroyed) upstreamRes.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', () => {
      if (clientAborted || res.destroyed) return;
      if (!res.headersSent) {
        res.writeHead(502);
        res.end();
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
    req.on('aborted', abortUpstream);
    res.on('error', abortUpstream);
    res.on('close', () => {
      if (!res.writableEnded || !res.writableFinished) abortUpstream();
    });
    req.pipe(upstream);
  }

  function attemptDirectWebhookForward(req, res, body) {
    return new Promise(resolveAttempt => {
      let settled = false;
      let clientAborted = false;
      let upstreamRes = null;

      const forwardHeaders = { ...req.headers };
      delete forwardHeaders['transfer-encoding'];
      delete forwardHeaders.expect;
      forwardHeaders['content-length'] = String(body.length);

      let firstByteTimer = null;
      const clearFirstByteTimer = () => {
        if (firstByteTimer) {
          clearTimeoutImpl(firstByteTimer);
          firstByteTimer = null;
        }
      };

      const finish = result => {
        if (settled) return;
        settled = true;
        clearFirstByteTimer();
        res.off('error', onClientAbort);
        res.off('close', onClientClose);
        resolveAttempt(result);
      };

      const upstream = httpImpl.request(
        {
          host: upstreamHost,
          port: upstreamPort,
          method: 'POST',
          path: req.url,
          headers: forwardHeaders,
        },
        response => {
          upstreamRes = response;
          clearFirstByteTimer();
          if (clientAborted || res.destroyed) {
            response.destroy();
            finish({ outcome: 'client_aborted' });
            return;
          }

          const status = response.statusCode || 502;
          if (TRANSIENT_UPSTREAM_STATUSES.has(status)) {
            response.destroy();
            finish({ outcome: 'transient', reason: `http_${status}` });
            return;
          }

          // Upstream answered cleanly with a non-transient status (2xx/3xx/4xx/500): pass through verbatim
          // and immediately wake any backed-off spool replayer.
          if (spool?.hasQueued?.()) {
            spool.wake({ force: true });
          }

          finish({ outcome: 'passed', status });
          const abortPassedResponse = () => {
            if (!response.destroyed) response.destroy();
            if (!upstream.destroyed) upstream.destroy();
          };
          upstream.setTimeout(30_000, abortPassedResponse);
          res.on('error', abortPassedResponse);
          res.on('close', () => {
            if (!res.writableEnded || !res.writableFinished) abortPassedResponse();
          });
          response.on('error', () => {
            if (res.destroyed) return;
            if (!res.headersSent) {
              res.writeHead(502);
              res.end();
            } else {
              res.destroy();
            }
          });
          res.writeHead(status, response.headers);
          response.pipe(res);
        },
      );

      const onClientAbort = () => {
        if (clientAborted) return;
        clientAborted = true;
        if (upstreamRes && !upstreamRes.destroyed) upstreamRes.destroy();
        if (!upstream.destroyed) upstream.destroy();
        finish({ outcome: 'client_aborted' });
      };
      const onClientClose = () => {
        if (!res.writableEnded || !res.writableFinished) onClientAbort();
      };

      res.on('error', onClientAbort);
      res.on('close', onClientClose);

      firstByteTimer = setTimeoutImpl(() => {
        upstream.destroy();
        finish({ outcome: 'transient', reason: 'upstream_timeout' });
      }, upstreamTimeoutMs);
      firstByteTimer.unref?.();

      upstream.on('error', err => {
        if (clientAborted || res.destroyed) {
          finish({ outcome: 'client_aborted' });
          return;
        }
        finish({ outcome: 'transient', reason: err?.code || 'upstream_error' });
      });

      upstream.end(body);
    });
  }

  async function handleGithubWebhookRequest(req, res, headerCheck) {
    const read = await readBoundedBody(req, maxPayloadBytes);
    if (read.status === 'aborted') {
      if (!res.destroyed && !res.headersSent) res.end();
      return;
    }
    if (read.status === 'too_large') {
      writeJsonResponse(res, 413, { ok: false, error: 'payload_too_large' }, { Connection: 'close' });
      return;
    }

    const forwardResult = await attemptDirectWebhookForward(req, res, read.body);
    if (forwardResult.outcome === 'passed' || res.headersSent) {
      return;
    }
    // Both transient upstream errors and a client disconnect that happens AFTER the full body has been read (e.g.
    // GitHub's 10s timeout firing while upstream is stalled) fall back to spooling; control-plane deduplication
    // makes any overlapping replay safe.
    if (forwardResult.outcome !== 'transient' && forwardResult.outcome !== 'client_aborted') {
      return;
    }

    if (!spool) {
      writeJsonResponse(res, 503, { ok: false, error: 'spool_unavailable' });
      return;
    }

    const enqueued = await spool.enqueue({
      path: req.url,
      headers: headerCheck.replayHeaders,
      deliveryId: headerCheck.deliveryId,
      event: headerCheck.event,
      body: read.body,
    });
    if (res.destroyed || res.headersSent) {
      return;
    }
    if (enqueued.ok) {
      writeJsonResponse(res, 202, {
        ok: true,
        buffered: true,
        delivery_id: headerCheck.deliveryId,
      });
      return;
    }

    writeJsonResponse(res, 503, {
      ok: false,
      error: enqueued.reason || 'spool_unavailable',
    });
  }

  const proxy = httpImpl.createServer((req, res) => {
    if (String(req.method || '').toUpperCase() === 'POST' && isGithubWebhookPath(req.url)) {
      const headerCheck = validateGithubWebhookHeaders(req.headers);
      if (headerCheck.ok) {
        void handleGithubWebhookRequest(req, res, headerCheck).catch(() => {
          writeJsonResponse(res, 503, { ok: false, error: 'spool_internal_error' });
        });
        return;
      }
    }
    forwardStreamingRequest(req, res);
  });

  proxy.on?.('upgrade', (req, socket, head) => {
    socket.on('error', () => {});

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'http://localhost');
    } catch {
      writeRawHttpError(socket, 400, 'Bad Request', 'invalid_upgrade_request');
      return;
    }

    const expectedUpgrade = Object.hasOwn(ALLOWED_UPGRADE_ROUTES, parsedUrl.pathname)
      ? ALLOWED_UPGRADE_ROUTES[parsedUrl.pathname]
      : null;
    if (!expectedUpgrade) {
      writeRawHttpError(socket, 403, 'Forbidden', 'upgrade_path_forbidden');
      return;
    }

    const method = String(req.method || 'GET').toUpperCase();
    const upgradeHeader = String(req.headers.upgrade || '').trim().toLowerCase();
    if (method !== 'GET' || upgradeHeader !== expectedUpgrade || !hasConnectionUpgrade(req.headers.connection)) {
      writeRawHttpError(socket, 400, 'Bad Request', 'invalid_upgrade_request');
      return;
    }
    if (expectedUpgrade === 'websocket') {
      const wsVersion = String(req.headers['sec-websocket-version'] || '').trim();
      const wsKey = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : '';
      if (wsVersion !== '13' || !wsKey || /[\r\n]/.test(wsKey)) {
        writeRawHttpError(socket, 400, 'Bad Request', 'invalid_upgrade_request');
        return;
      }
    }

    const upstream = httpImpl.request({
      host: upstreamHost,
      port: upstreamPort,
      method: 'GET',
      path: req.url,
      headers: req.headers,
      timeout: 30_000,
    });

    let settled = false;
    const cleanupClientEarly = () => {
      if (!settled) {
        settled = true;
        upstream.destroy();
      }
    };
    socket.once('close', cleanupClientEarly);
    socket.once('error', cleanupClientEarly);

    upstream.on('timeout', () => {
      if (settled) return;
      settled = true;
      upstream.destroy();
      writeRawHttpError(socket, 504, 'Gateway Timeout', 'upstream_timeout');
    });

    upstream.on('error', () => {
      if (settled) return;
      settled = true;
      writeRawHttpError(socket, 502, 'Bad Gateway', 'upstream_unavailable');
    });

    upstream.on('response', upstreamRes => {
      if (settled) {
        upstreamRes.resume();
        return;
      }
      settled = true;
      socket.off('close', cleanupClientEarly);
      socket.off('error', cleanupClientEarly);
      if (socket.destroyed) {
        upstreamRes.resume();
        return;
      }
      socket.write(formatRawResponseHead(upstreamRes));
      upstreamRes.pipe(socket);
      upstreamRes.on('error', () => socket.destroy());
      socket.on('error', () => upstreamRes.destroy());
    });

    upstream.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
      if (settled || socket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      settled = true;
      socket.off('close', cleanupClientEarly);
      socket.off('error', cleanupClientEarly);

      // Clear idle timeouts on both sides for long-lived bidirectional WebSocket / tunnel streams.
      socket.setTimeout(0);
      upstreamSocket.setTimeout(0);
      try { socket.setNoDelay?.(true); } catch {}
      try { upstreamSocket.setNoDelay?.(true); } catch {}

      const pair = { client: socket, upstream: upstreamSocket };
      activeUpgrades.add(pair);
      let tornDown = false;
      const teardown = () => {
        if (tornDown) return;
        tornDown = true;
        activeUpgrades.delete(pair);
        if (!socket.destroyed) socket.destroy();
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
      };

      socket.once('error', teardown);
      socket.once('close', teardown);
      upstreamSocket.once('error', teardown);
      upstreamSocket.once('close', teardown);

      socket.write(formatRawResponseHead(upstreamRes));
      if (upstreamHead && upstreamHead.length) socket.write(upstreamHead);
      if (head && head.length) upstreamSocket.write(head);

      socket.pipe(upstreamSocket);
      upstreamSocket.pipe(socket);
    });

    upstream.end();
  });

  // Time for a whole request body, the same as the control plane's (src/server.ts): a 5 MiB image upload can take most of a
  // minute through a slow tunnel (#476).
  proxy.requestTimeout = 120000;
  proxy.headersTimeout = 10000;

  const closeUpgrades = () => {
    for (const pair of [...activeUpgrades]) {
      activeUpgrades.delete(pair);
      try { pair.client.destroy(); } catch {}
      try { pair.upstream.destroy(); } catch {}
    }
  };

  return { proxy, closeUpgrades, spool };
}

export function startWebhookGateway({
  upstreamHost = 'bot',
  upstreamPort = 8791,
  proxyHost = '0.0.0.0',
  proxyPort = 8791,
  metricsHost = '0.0.0.0',
  metricsPort = 8794,
  httpImpl = http,
  processImpl = process,
  fetchImpl = fetch,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  env,
  spoolOptions = null,
} = {}) {
  const resolvedEnv = env ?? (processImpl === process ? process.env : (processImpl.env ?? {}));
  const envConfig = parseSpoolConfigFromEnv(resolvedEnv);
  const mergedSpoolConfig = {
    ...envConfig,
    ...(spoolOptions || {}),
  };

  let spool = null;
  if (mergedSpoolConfig.spoolDir) {
    spool = new WebhookSpool({
      ...mergedSpoolConfig,
      upstreamHost,
      upstreamPort,
      httpImpl,
      setTimeoutImpl,
      clearTimeoutImpl,
    });
    spool.start();
  }

  const { proxy, closeUpgrades } = createWebhookProxy({
    upstreamHost,
    upstreamPort,
    httpImpl,
    spool,
    maxPayloadBytes: mergedSpoolConfig.maxPayloadBytes,
    upstreamTimeoutMs: mergedSpoolConfig.upstreamTimeoutMs,
    setTimeoutImpl,
    clearTimeoutImpl,
  });
  proxy.listen(proxyPort, proxyHost);

  // The control plane reads non-sensitive tunnel readiness/routes and edge spool counts through this bridge.
  // No token, headers, payload contents or other cloudflared configuration is returned.
  const metrics = httpImpl.createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/spool') {
        const stats = spool ? spool.stats() : createDisabledSpoolStats();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(stats));
        return;
      }
      if (!['/ready', '/config'].includes(req.url) || req.method !== 'GET') { res.writeHead(404); res.end(); return; }
      const response = await fetchImpl('http://tunnel:2000' + req.url, { signal: AbortSignal.timeout(2500), redirect: 'error' });
      if (req.url === '/ready') { res.writeHead(response.ok ? 200 : 503); res.end(); return; }
      const config = await response.json();
      const ingress = (config.config?.ingress || []).filter(r => r.hostname == null || typeof r.hostname === 'string').map(r => {
        let service = 'unsupported service';
        if (typeof r.service === 'string' && /^http_status:\d{3}$/.test(r.service)) service = r.service;
        else try { const url = new URL(r.service); if (['http:', 'https:'].includes(url.protocol)) service = url.origin; } catch {}
        return { hostname: r.hostname || '', service };
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ config: { ingress } }));
    } catch {
      res.writeHead(503);
      res.end();
    }
  }).listen(metricsPort, metricsHost);

  // Exit before Docker's default 10s stop_grace_period so deployments do not escalate to SIGKILL.
  let stopping = false;
  for (const signal of ['SIGTERM', 'SIGINT']) processImpl.on(signal, () => {
    if (stopping) return;
    stopping = true;
    spool?.stop();
    closeUpgrades();
    const servers = [proxy, metrics];
    let remaining = servers.length;
    const forceConnections = setTimeoutImpl(() => { for (const server of servers) server.closeAllConnections?.(); }, 3_000);
    forceConnections.unref?.();
    const forceExit = setTimeoutImpl(() => processImpl.exit(0), 5_000);
    forceExit.unref?.();
    const done = () => { if (--remaining === 0) { clearTimeoutImpl(forceConnections); clearTimeoutImpl(forceExit); processImpl.exit(0); } };
    for (const server of servers) { server.close(done); server.closeIdleConnections?.(); }
  });
  return { proxy, metrics, closeUpgrades, spool };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startWebhookGateway();
}
