import { randomBytes } from 'node:crypto';
import { accessSync, constants as fsConstants, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';

export const GITHUB_WEBHOOK_PATH_RE = /^\/hooks\/github\/([a-f0-9]{48})\/([a-f0-9]{48})$/;
const GITHUB_EVENT_RE = /^[a-z_]+$/;
const GITHUB_SIGNATURE_RE = /^sha256=[a-f0-9]{64}$/i;
const SPOOL_FILE_RE = /^(\d{16})-(\d{9})-[a-f0-9]{8}\.wh$/;
const SPOOL_MAGIC = Buffer.from('LPWH1\n', 'ascii');
const MAX_META_BYTES = 16 * 1024;
const MAX_HEADER_VALUE_BYTES = 512;
const RATE_WINDOW_MS = 60_000;

export const REPLAY_HEADER_ALLOWLIST = Object.freeze([
  'content-type',
  'x-github-delivery',
  'x-github-event',
  'x-hub-signature-256',
  'x-github-hook-id',
  'x-github-hook-installation-target-id',
  'x-github-hook-installation-target-type',
  'user-agent',
]);

export const DEFAULT_WEBHOOK_SPOOL_CONFIG = Object.freeze({
  maxBytes: 64 * 1024 * 1024,
  maxItems: 2000,
  maxPayloadBytes: 2 * 1024 * 1024,
  maxPerMinute: 600,
  maxAgeMs: 24 * 60 * 60 * 1000,
  // Must stay well below GitHub's 10s webhook delivery timeout to leave room for tunnel RTT, disk fsync, and 202 reply.
  upstreamTimeoutMs: 6_000,
  retryBaseMs: 1_000,
  retryMaxMs: 15_000,
  replayTimeoutMs: 15_000,
  poisonRotateThreshold: 5,
});

function parsePositiveInt(value, fallback, name, logger) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  logger?.warn?.(`[webhook-spool] ignoring invalid ${name}=${JSON.stringify(value)}; using default ${fallback}`);
  return fallback;
}

export function parseSpoolConfigFromEnv(env = {}, logger = console) {
  const rawDir = typeof env.BOT_WEBHOOK_SPOOL_DIR === 'string' ? env.BOT_WEBHOOK_SPOOL_DIR.trim() : '';
  return {
    spoolDir: rawDir,
    maxBytes: parsePositiveInt(env.BOT_WEBHOOK_SPOOL_MAX_BYTES, DEFAULT_WEBHOOK_SPOOL_CONFIG.maxBytes, 'BOT_WEBHOOK_SPOOL_MAX_BYTES', logger),
    maxItems: parsePositiveInt(env.BOT_WEBHOOK_SPOOL_MAX_ITEMS, DEFAULT_WEBHOOK_SPOOL_CONFIG.maxItems, 'BOT_WEBHOOK_SPOOL_MAX_ITEMS', logger),
    maxPayloadBytes: parsePositiveInt(env.BOT_WEBHOOK_SPOOL_MAX_PAYLOAD_BYTES, DEFAULT_WEBHOOK_SPOOL_CONFIG.maxPayloadBytes, 'BOT_WEBHOOK_SPOOL_MAX_PAYLOAD_BYTES', logger),
    maxPerMinute: parsePositiveInt(env.BOT_WEBHOOK_SPOOL_MAX_PER_MINUTE, DEFAULT_WEBHOOK_SPOOL_CONFIG.maxPerMinute, 'BOT_WEBHOOK_SPOOL_MAX_PER_MINUTE', logger),
    maxAgeMs: parsePositiveInt(env.BOT_WEBHOOK_SPOOL_MAX_AGE_MS, DEFAULT_WEBHOOK_SPOOL_CONFIG.maxAgeMs, 'BOT_WEBHOOK_SPOOL_MAX_AGE_MS', logger),
    upstreamTimeoutMs: parsePositiveInt(env.BOT_WEBHOOK_UPSTREAM_TIMEOUT_MS, DEFAULT_WEBHOOK_SPOOL_CONFIG.upstreamTimeoutMs, 'BOT_WEBHOOK_UPSTREAM_TIMEOUT_MS', logger),
  };
}

export function isGithubWebhookPath(url) {
  return typeof url === 'string' && GITHUB_WEBHOOK_PATH_RE.test(url);
}

function getSingleHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return null;
  const value = headers[name];
  return typeof value === 'string' ? value : null;
}

export function validateGithubWebhookHeaders(headers) {
  const deliveryId = getSingleHeader(headers, 'x-github-delivery');
  if (!deliveryId || deliveryId.length > 200 || deliveryId.trim().length === 0 || /[\r\n\0]/.test(deliveryId)) {
    return { ok: false, reason: 'invalid_delivery_header' };
  }

  const event = getSingleHeader(headers, 'x-github-event');
  if (!event || event.length > 100 || !GITHUB_EVENT_RE.test(event)) {
    return { ok: false, reason: 'invalid_event_header' };
  }

  const signature = getSingleHeader(headers, 'x-hub-signature-256');
  if (!signature || !GITHUB_SIGNATURE_RE.test(signature)) {
    return { ok: false, reason: 'invalid_signature_header' };
  }

  const replayHeaders = {};
  for (const name of REPLAY_HEADER_ALLOWLIST) {
    const raw = getSingleHeader(headers, name);
    if (raw === null) continue;
    const sanitized = raw.replace(/[\r\n\0]/g, '');
    if (!sanitized || Buffer.byteLength(sanitized, 'utf8') > MAX_HEADER_VALUE_BYTES) continue;
    replayHeaders[name] = sanitized;
  }
  replayHeaders['x-github-delivery'] = deliveryId;
  replayHeaders['x-github-event'] = event;
  replayHeaders['x-hub-signature-256'] = signature;

  return {
    ok: true,
    deliveryId,
    event,
    signature,
    replayHeaders,
  };
}

export function createDisabledSpoolStats() {
  return {
    enabled: false,
    queued: 0,
    bytes: 0,
    replayed: 0,
    dropped: 0,
    rejected: 0,
    last_error_at: null,
  };
}

export function encodeSpoolEntry(meta, body) {
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  if (metaBuf.length === 0 || metaBuf.length > MAX_META_BYTES) {
    throw new Error(`Invalid spool metadata length: ${metaBuf.length}`);
  }
  const prefix = Buffer.alloc(SPOOL_MAGIC.length + 4);
  SPOOL_MAGIC.copy(prefix, 0);
  prefix.writeUInt32BE(metaBuf.length, SPOOL_MAGIC.length);
  return { headerBuf: Buffer.concat([prefix, metaBuf]), totalBytes: prefix.length + metaBuf.length + body.length };
}

export function decodeSpoolEntry(buf, maxPayloadBytes = DEFAULT_WEBHOOK_SPOOL_CONFIG.maxPayloadBytes) {
  const headerMin = SPOOL_MAGIC.length + 4;
  if (!Buffer.isBuffer(buf) || buf.length < headerMin) {
    throw new Error('Truncated spool file');
  }
  if (!buf.subarray(0, SPOOL_MAGIC.length).equals(SPOOL_MAGIC)) {
    throw new Error('Invalid spool file magic');
  }
  const metaLen = buf.readUInt32BE(SPOOL_MAGIC.length);
  if (metaLen === 0 || metaLen > MAX_META_BYTES || headerMin + metaLen > buf.length) {
    throw new Error('Invalid spool metadata length');
  }
  const meta = JSON.parse(buf.subarray(headerMin, headerMin + metaLen).toString('utf8'));
  if (!meta || typeof meta !== 'object' || meta.v !== 1) {
    throw new Error('Unsupported spool metadata version');
  }
  if (!isGithubWebhookPath(meta.path)) {
    throw new Error('Invalid spool path');
  }
  if (!Number.isSafeInteger(meta.createdAt) || meta.createdAt < 0) {
    throw new Error('Invalid spool timestamp');
  }
  if (!Number.isSafeInteger(meta.bodyBytes) || meta.bodyBytes < 0 || meta.bodyBytes > maxPayloadBytes) {
    throw new Error('Invalid spool body size');
  }
  const headerCheck = validateGithubWebhookHeaders(meta.headers);
  if (!headerCheck.ok) {
    throw new Error(`Invalid spool headers: ${headerCheck.reason}`);
  }
  const body = buf.subarray(headerMin + metaLen);
  if (body.length !== meta.bodyBytes) {
    throw new Error('Spool body length mismatch');
  }
  return {
    createdAt: meta.createdAt,
    path: meta.path,
    deliveryId: headerCheck.deliveryId,
    event: headerCheck.event,
    headers: headerCheck.replayHeaders,
    body,
  };
}

function compareFilenames(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareQueueEntries(a, b) {
  if (a.deferredCount !== b.deferredCount) return a.deferredCount - b.deferredCount;
  return compareFilenames(a.filename, b.filename);
}

export class WebhookSpool {
  constructor({
    spoolDir = '',
    upstreamHost = 'bot',
    upstreamPort = 8791,
    maxBytes = DEFAULT_WEBHOOK_SPOOL_CONFIG.maxBytes,
    maxItems = DEFAULT_WEBHOOK_SPOOL_CONFIG.maxItems,
    maxPayloadBytes = DEFAULT_WEBHOOK_SPOOL_CONFIG.maxPayloadBytes,
    maxPerMinute = DEFAULT_WEBHOOK_SPOOL_CONFIG.maxPerMinute,
    maxAgeMs = DEFAULT_WEBHOOK_SPOOL_CONFIG.maxAgeMs,
    retryBaseMs = DEFAULT_WEBHOOK_SPOOL_CONFIG.retryBaseMs,
    retryMaxMs = DEFAULT_WEBHOOK_SPOOL_CONFIG.retryMaxMs,
    replayTimeoutMs = DEFAULT_WEBHOOK_SPOOL_CONFIG.replayTimeoutMs,
    poisonRotateThreshold = DEFAULT_WEBHOOK_SPOOL_CONFIG.poisonRotateThreshold,
    httpImpl = http,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
    now = () => Date.now(),
    logger = console,
  } = {}) {
    this.spoolDir = typeof spoolDir === 'string' ? spoolDir.trim() : '';
    this.upstreamHost = upstreamHost;
    this.upstreamPort = upstreamPort;
    this.maxBytes = maxBytes;
    this.maxItems = maxItems;
    this.maxPayloadBytes = maxPayloadBytes;
    this.maxPerMinute = maxPerMinute;
    this.maxAgeMs = maxAgeMs;
    this.retryBaseMs = retryBaseMs;
    this.retryMaxMs = retryMaxMs;
    this.replayTimeoutMs = replayTimeoutMs;
    this.poisonRotateThreshold = poisonRotateThreshold;
    this.httpImpl = httpImpl;
    this.setTimeoutImpl = setTimeoutImpl;
    this.clearTimeoutImpl = clearTimeoutImpl;
    this.now = now;
    this.logger = logger;

    this.enabled = false;
    this.stopped = false;
    this.queue = [];
    this.totalBytes = 0;
    this.reservedItems = 0;
    this.reservedBytes = 0;
    this.recentEnqueues = [];
    this.replayed = 0;
    this.dropped = 0;
    this.rejected = 0;
    this.lastErrorAt = null;
    this.lastTimestampMs = 0;
    this.seq = 0;

    this.replaying = false;
    this.wakeRequested = false;
    this.forceWake = false;
    this.backoffAttempts = 0;
    this.retryTimer = null;
    this.activeReplayReq = null;
    this.activeReplayTimeout = null;
  }

  start() {
    if (!this.spoolDir) {
      this.enabled = false;
      return false;
    }
    try {
      mkdirSync(this.spoolDir, { recursive: true });
      accessSync(this.spoolDir, fsConstants.R_OK | fsConstants.W_OK);

      const entries = readdirSync(this.spoolDir, { withFileTypes: true });
      const recovered = [];
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const fullPath = join(this.spoolDir, entry.name);
        if (entry.name.startsWith('.tmp-')) {
          try { unlinkSync(fullPath); } catch {}
          continue;
        }
        const match = SPOOL_FILE_RE.exec(entry.name);
        if (!match) continue;
        try {
          const st = statSync(fullPath);
          if (!st.isFile()) continue;
          const createdAt = Number(match[1]);
          recovered.push({
            filename: entry.name,
            filePath: fullPath,
            sizeBytes: st.size,
            createdAt: Number.isSafeInteger(createdAt) ? createdAt : Math.trunc(st.mtimeMs),
            deferredCount: 0,
            consecutiveServerErrors: 0,
          });
        } catch {}
      }

      recovered.sort(compareQueueEntries);
      this.queue = recovered;
      this.totalBytes = recovered.reduce((sum, item) => sum + item.sizeBytes, 0);
      if (recovered.length > 0) {
        const last = recovered[recovered.length - 1];
        this.lastTimestampMs = Math.max(this.lastTimestampMs, last.createdAt);
      }

      this.enabled = true;
      if (this.queue.length > 0 && !this.stopped) {
        this.wake();
      }
      return true;
    } catch (err) {
      this.enabled = false;
      this.recordError();
      this.logger?.error?.(`[webhook-spool] failed to initialize spool directory: ${err?.message || err}`);
      return false;
    }
  }

  recordError() {
    this.lastErrorAt = new Date(this.now()).toISOString();
  }

  hasQueued() {
    return this.queue.length > 0;
  }

  stats() {
    return {
      enabled: this.enabled,
      queued: this.queue.length,
      bytes: this.totalBytes,
      replayed: this.replayed,
      dropped: this.dropped,
      rejected: this.rejected,
      last_error_at: this.lastErrorAt,
    };
  }

  checkRateLimit(currentNow) {
    const cutoff = currentNow - RATE_WINDOW_MS;
    let keepFrom = 0;
    while (keepFrom < this.recentEnqueues.length && this.recentEnqueues[keepFrom] <= cutoff) {
      keepFrom += 1;
    }
    if (keepFrom > 0) {
      this.recentEnqueues.splice(0, keepFrom);
    }
    if (this.recentEnqueues.length >= this.maxPerMinute) {
      return false;
    }
    this.recentEnqueues.push(currentNow);
    return true;
  }

  allocateFileMeta(currentNow) {
    const ts = Math.max(currentNow, this.lastTimestampMs);
    this.lastTimestampMs = ts;
    this.seq = (this.seq + 1) % 1_000_000_000;
    if (this.seq === 0) {
      this.lastTimestampMs += 1;
      this.seq = 1;
    }
    const tsPart = String(this.lastTimestampMs).padStart(16, '0');
    const seqPart = String(this.seq).padStart(9, '0');
    const randPart = randomBytes(4).toString('hex');
    const filename = `${tsPart}-${seqPart}-${randPart}.wh`;
    const tmpName = `.tmp-${process.pid}-${seqPart}-${randPart}`;
    return {
      createdAt: currentNow,
      filename,
      filePath: join(this.spoolDir, filename),
      tmpPath: join(this.spoolDir, tmpName),
    };
  }

  insertSorted(item) {
    let i = this.queue.length;
    while (i > 0 && compareQueueEntries(item, this.queue[i - 1]) < 0) {
      i -= 1;
    }
    this.queue.splice(i, 0, item);
    this.totalBytes += item.sizeBytes;
  }

  deferEntry(filename) {
    const idx = this.queue.findIndex(item => item.filename === filename);
    if (idx === -1 || this.queue.length <= 1) return false;
    const [entry] = this.queue.splice(idx, 1);
    entry.deferredCount += 1;
    entry.consecutiveServerErrors = 0;
    let i = this.queue.length;
    while (i > 0 && compareQueueEntries(entry, this.queue[i - 1]) < 0) {
      i -= 1;
    }
    this.queue.splice(i, 0, entry);
    return true;
  }

  async enqueue({ path, headers, deliveryId, event, body }) {
    if (!this.enabled || this.stopped) {
      this.rejected += 1;
      this.recordError();
      return { ok: false, reason: 'spool_unavailable' };
    }
    if (!isGithubWebhookPath(path)) {
      this.rejected += 1;
      return { ok: false, reason: 'invalid_webhook_path' };
    }
    const headerCheck = validateGithubWebhookHeaders(headers);
    if (!headerCheck.ok) {
      this.rejected += 1;
      return { ok: false, reason: headerCheck.reason };
    }
    if (!Buffer.isBuffer(body) || body.length > this.maxPayloadBytes) {
      this.rejected += 1;
      return { ok: false, reason: 'payload_too_large' };
    }

    const currentNow = this.now();
    if (!this.checkRateLimit(currentNow)) {
      this.rejected += 1;
      this.recordError();
      return { ok: false, reason: 'spool_rate_limited' };
    }

    const meta = {
      v: 1,
      createdAt: currentNow,
      path,
      deliveryId: deliveryId || headerCheck.deliveryId,
      event: event || headerCheck.event,
      headers: headerCheck.replayHeaders,
      bodyBytes: body.length,
    };

    let encoded;
    try {
      encoded = encodeSpoolEntry(meta, body);
    } catch {
      this.rejected += 1;
      this.recordError();
      return { ok: false, reason: 'spool_encode_failed' };
    }

    const entryBytes = encoded.totalBytes;
    if (this.queue.length + this.reservedItems + 1 > this.maxItems) {
      this.rejected += 1;
      this.recordError();
      return { ok: false, reason: 'spool_items_limit_exceeded' };
    }
    if (this.totalBytes + this.reservedBytes + entryBytes > this.maxBytes) {
      this.rejected += 1;
      this.recordError();
      return { ok: false, reason: 'spool_bytes_limit_exceeded' };
    }

    this.reservedItems += 1;
    this.reservedBytes += entryBytes;
    const allocated = this.allocateFileMeta(currentNow);

    let handle = null;
    try {
      handle = await open(allocated.tmpPath, 'wx', 0o600);
      await handle.writeFile(encoded.headerBuf);
      if (body.length > 0) {
        await handle.writeFile(body);
      }
      await handle.sync();
      await handle.close();
      handle = null;

      await rename(allocated.tmpPath, allocated.filePath);
    } catch {
      if (handle) {
        try { await handle.close(); } catch {}
      }
      try { await unlink(allocated.tmpPath); } catch {}
      this.rejected += 1;
      this.recordError();
      return { ok: false, reason: 'spool_write_failed' };
    } finally {
      this.reservedItems -= 1;
      this.reservedBytes -= entryBytes;
    }

    this.insertSorted({
      filename: allocated.filename,
      filePath: allocated.filePath,
      sizeBytes: entryBytes,
      createdAt: allocated.createdAt,
      deferredCount: 0,
      consecutiveServerErrors: 0,
    });

    if (!this.stopped) {
      this.wake();
    }
    return { ok: true, filename: allocated.filename, bytes: entryBytes };
  }

  wake({ force = false } = {}) {
    if (this.stopped || !this.enabled || this.queue.length === 0) return;
    if (force) {
      if (this.retryTimer) {
        this.clearTimeoutImpl(this.retryTimer);
        this.retryTimer = null;
      }
      this.backoffAttempts = 0;
    }
    if (this.replaying) {
      this.wakeRequested = true;
      if (force) this.forceWake = true;
      return;
    }
    if (this.retryTimer) return;
    this.scheduleRetry(0);
  }

  scheduleRetry(delayMs) {
    if (this.stopped || !this.enabled) return;
    if (this.retryTimer) {
      this.clearTimeoutImpl(this.retryTimer);
      this.retryTimer = null;
    }
    const timer = this.setTimeoutImpl(() => {
      this.retryTimer = null;
      void this.drainLoop();
    }, delayMs);
    timer.unref?.();
    this.retryTimer = timer;
  }

  async removeEntry(filename, { replayed = false, dropped = false, dropReason = null } = {}) {
    const target = this.queue.find(item => item.filename === filename);
    if (target?.filePath) {
      try {
        await unlink(target.filePath);
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          this.recordError();
        }
      }
    }
    // Apply all in-memory accounting changes synchronously after unlink finishes so stats() and disk stay consistent.
    const idx = this.queue.findIndex(item => item.filename === filename);
    if (idx !== -1) {
      const [removed] = this.queue.splice(idx, 1);
      this.totalBytes = Math.max(0, this.totalBytes - removed.sizeBytes);
    }
    if (replayed) this.replayed += 1;
    if (dropped) {
      this.dropped += 1;
      if (dropReason) {
        this.logger?.warn?.(`[webhook-spool] dropped spooled delivery (reason=${dropReason}, queued=${this.queue.length})`);
      }
    }
  }

  sendReplay(record) {
    return new Promise(resolve => {
      let settled = false;
      const finish = result => {
        if (settled) return;
        settled = true;
        if (this.activeReplayTimeout) {
          this.clearTimeoutImpl(this.activeReplayTimeout);
          this.activeReplayTimeout = null;
        }
        if (this.activeReplayReq === req) {
          this.activeReplayReq = null;
        }
        resolve(result);
      };

      const headers = {
        ...record.headers,
        'content-length': String(record.body.length),
        'x-launchpad-edge-replay': '1',
      };

      const req = this.httpImpl.request(
        {
          host: this.upstreamHost,
          port: this.upstreamPort,
          method: 'POST',
          path: record.path,
          headers,
        },
        res => {
          const status = res.statusCode || 0;
          res.resume();
          res.on('error', () => {
            if (this.stopped) finish({ kind: 'aborted' });
            else finish({ kind: 'retry', reason: 'response_error', status });
          });
          res.on('end', () => {
            if (status >= 200 && status < 300) {
              finish({ kind: 'ok', status });
            } else if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
              finish({ kind: 'terminal_client_error', status });
            } else {
              finish({ kind: 'retry', reason: `http_${status}`, status });
            }
          });
          res.on('close', () => {
            if (!settled) {
              if (this.stopped) finish({ kind: 'aborted' });
              else finish({ kind: 'retry', reason: 'response_closed', status });
            }
          });
        },
      );

      this.activeReplayReq = req;
      const timer = this.setTimeoutImpl(() => {
        req.destroy();
        finish({ kind: 'retry', reason: 'timeout' });
      }, this.replayTimeoutMs);
      timer.unref?.();
      this.activeReplayTimeout = timer;

      req.on('error', err => {
        if (this.stopped) finish({ kind: 'aborted' });
        else finish({ kind: 'retry', reason: err?.code || 'network_error' });
      });

      req.end(record.body);
    });
  }

  checkUpstreamHealthy() {
    return new Promise(resolve => {
      if (this.stopped) {
        resolve(false);
        return;
      }
      let settled = false;
      const finish = healthy => {
        if (settled) return;
        settled = true;
        if (this.activeReplayTimeout) {
          this.clearTimeoutImpl(this.activeReplayTimeout);
          this.activeReplayTimeout = null;
        }
        if (this.activeReplayReq === req) {
          this.activeReplayReq = null;
        }
        resolve(healthy);
      };

      const req = this.httpImpl.request(
        {
          host: this.upstreamHost,
          port: this.upstreamPort,
          method: 'GET',
          path: '/readyz',
        },
        res => {
          const status = res.statusCode || 0;
          if (status === 200) {
            res.resume();
            res.on('error', () => finish(false));
            res.on('end', () => finish(true));
            res.on('close', () => { if (!settled) finish(false); });
            return;
          }
          // /readyz returns 503 with `{ ok: false, notes_volumes: ... }` when PostgreSQL `SELECT 1` succeeded
          // but orphan notes volumes are over threshold; treat that as database-healthy for webhook ingestion.
          if (status === 503) {
            const chunks = [];
            let size = 0;
            res.on('data', chunk => {
              if (size < 4096) {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                chunks.push(buf.subarray(0, 4096 - size));
                size += buf.length;
              }
            });
            res.on('error', () => finish(false));
            res.on('end', () => {
              try {
                const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                finish(Boolean(parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'notes_volumes')));
              } catch {
                finish(false);
              }
            });
            res.on('close', () => { if (!settled) finish(false); });
            return;
          }
          res.resume();
          res.on('error', () => finish(false));
          res.on('end', () => finish(false));
          res.on('close', () => { if (!settled) finish(false); });
        },
      );

      this.activeReplayReq = req;
      const probeTimeoutMs = Math.min(2_000, this.replayTimeoutMs);
      const timer = this.setTimeoutImpl(() => {
        req.destroy();
        finish(false);
      }, probeTimeoutMs);
      timer.unref?.();
      this.activeReplayTimeout = timer;

      req.on('error', () => finish(false));
      req.end();
    });
  }

  async drainLoop() {
    if (this.replaying || this.stopped || !this.enabled) return;
    this.replaying = true;
    try {
      while (!this.stopped && this.queue.length > 0) {
        this.wakeRequested = false;
        const head = this.queue[0];

        if (this.now() - head.createdAt > this.maxAgeMs) {
          await this.removeEntry(head.filename, { dropped: true, dropReason: 'expired' });
          this.backoffAttempts = 0;
          continue;
        }

        let record;
        try {
          const buf = await readFile(head.filePath);
          record = decodeSpoolEntry(buf, this.maxPayloadBytes);
        } catch (err) {
          if (err?.code === 'ENOENT') {
            await this.removeEntry(head.filename);
          } else {
            this.recordError();
            await this.removeEntry(head.filename, { dropped: true, dropReason: 'corrupt' });
          }
          this.backoffAttempts = 0;
          continue;
        }

        if (this.now() - record.createdAt > this.maxAgeMs) {
          await this.removeEntry(head.filename, { dropped: true, dropReason: 'expired' });
          this.backoffAttempts = 0;
          continue;
        }

        if (this.stopped) break;

        const outcome = await this.sendReplay(record);
        if (outcome.kind === 'aborted') {
          break;
        }
        if (outcome.kind === 'ok') {
          await this.removeEntry(head.filename, { replayed: true });
          this.backoffAttempts = 0;
          continue;
        }
        if (outcome.kind === 'terminal_client_error') {
          await this.removeEntry(head.filename, { dropped: true, dropReason: `http_${outcome.status}` });
          this.backoffAttempts = 0;
          continue;
        }

        if (this.stopped) break;

        this.recordError();
        // When a single head delivery repeatedly returns HTTP 5xx (including control-plane 503 on uncaught per-delivery
        // errors) while other items wait behind it, probe upstream /readyz first: if upstream and its database are
        // healthy, defer the poison head behind other entries so healthy deliveries are not starved; if upstream is
        // genuinely unhealthy, keep strict FIFO across the outage window.
        if (typeof outcome.status === 'number' && outcome.status >= 500 && outcome.status < 600) {
          head.consecutiveServerErrors += 1;
          if (this.poisonRotateThreshold > 0 && head.consecutiveServerErrors >= this.poisonRotateThreshold && this.queue.length > 1) {
            const upstreamHealthy = await this.checkUpstreamHealthy();
            if (this.stopped) break;
            if (upstreamHealthy) {
              if (this.deferEntry(head.filename)) {
                this.logger?.warn?.(`[webhook-spool] deferred head delivery after ${this.poisonRotateThreshold} consecutive HTTP ${outcome.status} responses while upstream /readyz is healthy (queued=${this.queue.length})`);
              }
            } else {
              head.consecutiveServerErrors = 0;
            }
          }
        } else {
          head.consecutiveServerErrors = 0;
        }
        if (this.forceWake) {
          this.forceWake = false;
          this.backoffAttempts = 0;
          this.scheduleRetry(0);
          break;
        }
        this.backoffAttempts += 1;
        const delayMs = Math.min(
          this.retryMaxMs,
          this.retryBaseMs * (2 ** Math.min(this.backoffAttempts - 1, 10)),
        );
        this.scheduleRetry(delayMs);
        break;
      }
    } finally {
      this.replaying = false;
      if (!this.stopped && this.wakeRequested && this.queue.length > 0 && !this.retryTimer) {
        this.wakeRequested = false;
        this.forceWake = false;
        this.scheduleRetry(0);
      }
    }
  }

  stop() {
    this.stopped = true;
    this.wakeRequested = false;
    this.forceWake = false;
    if (this.retryTimer) {
      this.clearTimeoutImpl(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.activeReplayTimeout) {
      this.clearTimeoutImpl(this.activeReplayTimeout);
      this.activeReplayTimeout = null;
    }
    if (this.activeReplayReq) {
      try { this.activeReplayReq.destroy(); } catch {}
      this.activeReplayReq = null;
    }
  }
}
