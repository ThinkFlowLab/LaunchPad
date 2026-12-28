import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { Redactor } from '../agent/common.js';
import { configuredRedactor, configuredRedactorFingerprint, publicContent, publicText } from '../core/redaction.js';
import { fail } from '../core/security.js';
import type { Store, Row } from '../storage/database.js';
import { normalizeStoredBoardConfig } from './config.js';
import { getBoardExtensionRow, RESERVED_SLUGS } from './extensions.js';
import { serveEditorPreviewAsset } from './editor-preview.js';
import { PRECOMPRESS_MIN_BYTES } from './redaction-worker.js';
import {
  buildPublicBoardReportPayload,
  registerBoardReportCacheInvalidator,
} from './reports.js';
import {
  ACTIVE_WEB_CONTENT_EXTENSIONS,
  ALLOWED_APP_OUTPUT_EXTENSIONS,
  scanPublicBoardBuffer,
} from './security-scan.js';
import { independentBoardOrigin, publishedRepositories } from './state.js';
import {
  getRepositoryDeliverySnapshot,
  getRepositoryDeliveryTimeseries,
  parseDeliveryWindow,
  sanitizeDeliverySnapshotForPublicBoard,
} from '../pr-metrics/snapshot.js';
import type { DeliveryWindow } from '../pr-metrics/types.js';

const gzipAsync = promisify(gzip);

export interface ServeBoardOptions {
  independentHost?: boolean;
}

const MAX_ASSET_META_CACHE = 1024;
const DELIVERY_HEALTH_CACHE_TTL_MS = 30_000;
const MAX_DELIVERY_HEALTH_CACHE = 512;

interface ExportedAssetMeta {
  ino: number;
  size: number;
  mtimeMs: number;
  digest: string;
  rawEtag: string;
  gzipPath: string | null;
  gzipIno: number | null;
  gzipSize: number | null;
  gzipMtimeMs: number | null;
  gzipEtag: string | null;
  manifestBytes?: Buffer;
}

interface DeliveryHealthCacheEntry {
  body: Buffer;
  gzipBody: Buffer | null;
  rawEtag: string;
  gzipEtag: string | null;
  expiresAt: number;
}

const assetMetaCache = new Map<string, ExportedAssetMeta>();
const deliveryHealthCache = new WeakMap<Store, Map<string, DeliveryHealthCacheEntry>>();
const deliveryHealthInFlight = new WeakMap<Store, Map<string, Promise<DeliveryHealthCacheEntry>>>();
const boardReportCache = new WeakMap<Store, Map<string, DeliveryHealthCacheEntry>>();
const boardReportInFlight = new WeakMap<Store, Map<string, Promise<DeliveryHealthCacheEntry>>>();

const cacheStats = {
  metaHits: 0,
  metaMisses: 0,
  deliveryHits: 0,
  deliveryMisses: 0,
  reportHits: 0,
  reportMisses: 0,
};

function clearStoreReportCache(store: Store, repositoryId?: string): void {
  const storeCache = boardReportCache.get(store);
  const storeInFlight = boardReportInFlight.get(store);
  if (!repositoryId) {
    storeCache?.clear();
    storeInFlight?.clear();
    return;
  }
  const prefix = `${repositoryId}\0`;
  if (storeCache) {
    for (const key of storeCache.keys()) {
      if (key.startsWith(prefix)) storeCache.delete(key);
    }
  }
  if (storeInFlight) {
    for (const key of storeInFlight.keys()) {
      if (key.startsWith(prefix)) storeInFlight.delete(key);
    }
  }
}

registerBoardReportCacheInvalidator(clearStoreReportCache);

/** Diagnostic counters for verifying zero-read 304, delivery-health and report cache hits in tests. */
export function getPublicBoardServeCacheStats() {
  return { ...cacheStats };
}

/** Resets process-local public-board asset metadata cache (primarily for tests). */
export function clearPublicBoardServeCaches(store?: Store): void {
  assetMetaCache.clear();
  if (store) {
    deliveryHealthCache.delete(store);
    deliveryHealthInFlight.delete(store);
    boardReportCache.delete(store);
    boardReportInFlight.delete(store);
  }
  cacheStats.metaHits = 0;
  cacheStats.metaMisses = 0;
  cacheStats.deliveryHits = 0;
  cacheStats.deliveryMisses = 0;
  cacheStats.reportHits = 0;
  cacheStats.reportMisses = 0;
}

function computeContentDigest(body: Buffer): string {
  return createHash('sha256').update(body).digest('base64url').slice(0, 27);
}

function computeEtag(body: Buffer): string {
  return `"${computeContentDigest(body)}"`;
}

function hashFileDigest(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('base64url').slice(0, 27)));
  });
}

function acceptsGzip(header: string | string[] | undefined): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  for (const part of raw.split(',')) {
    const segments = part.split(';').map(s => s.trim().toLowerCase());
    const coding = segments[0];
    if (coding !== 'gzip' && coding !== 'x-gzip') continue;
    let q = 1;
    for (const param of segments.slice(1)) {
      if (param.startsWith('q=')) {
        const parsed = Number(param.slice(2));
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (q > 0) return true;
  }
  return false;
}

function etagMatches(ifNoneMatch: string | string[] | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const header = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch;
  for (const rawPart of header.split(',')) {
    const token = rawPart.trim();
    if (!token) continue;
    if (token === '*') return true;
    const normalized = token.startsWith('W/') ? token.slice(2).trim() : token;
    if (normalized === etag) return true;
  }
  return false;
}

function cacheControlForAsset(
  ext: string,
  status: number,
  options: { isManifest?: boolean; isVersionedImmutableJson?: boolean } = {},
): string {
  if (status !== 200) return 'no-store';
  if (options.isManifest) return 'no-cache';
  if (options.isVersionedImmutableJson) return 'public, max-age=300, s-maxage=300';
  if (ext === '.html' || ext === '.htm' || ext === '.json') return 'no-cache';
  return 'public, max-age=300';
}

function setMetaCacheEntry(key: string, entry: ExportedAssetMeta): void {
  assetMetaCache.delete(key);
  assetMetaCache.set(key, entry);
  if (assetMetaCache.size > MAX_ASSET_META_CACHE) {
    const oldest = assetMetaCache.keys().next().value;
    if (oldest !== undefined) assetMetaCache.delete(oldest);
  }
}

async function resolveExportedAssetMeta(
  file: string,
  fileExt: string,
  fingerprint: string,
  options: { isManifestAsset: boolean; isAppAsset: boolean; liveIndependentOrigin: boolean },
): Promise<ExportedAssetMeta | null> {
  const fileStat = await stat(file);
  if (!fileStat.isFile()) return null;

  const cacheKey = options.isManifestAsset
    ? `${file}\0${fingerprint}\0manifest:${options.liveIndependentOrigin ? '1' : '0'}`
    : `${file}\0${fingerprint}`;

  const cached = assetMetaCache.get(cacheKey);
  if (
    cached
    && cached.ino === fileStat.ino
    && cached.size === fileStat.size
    && cached.mtimeMs === fileStat.mtimeMs
  ) {
    let gzStillValid = true;
    if (cached.gzipPath) {
      const gzStat = await stat(cached.gzipPath).catch(() => null);
      gzStillValid = Boolean(
        gzStat?.isFile()
        && gzStat.ino === cached.gzipIno
        && gzStat.size === cached.gzipSize
        && gzStat.mtimeMs === cached.gzipMtimeMs,
      );
    }
    if (gzStillValid) {
      setMetaCacheEntry(cacheKey, cached);
      cacheStats.metaHits++;
      return cached;
    }
  }

  cacheStats.metaMisses++;
  if (options.isManifestAsset) {
    const bytes = await readFile(file);
    const parsed = JSON.parse(bytes.toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      (parsed as Record<string, unknown>).independent_origin = options.liveIndependentOrigin;
    }
    const manifestBytes = Buffer.from(JSON.stringify(parsed), 'utf8');
    const digest = computeContentDigest(manifestBytes);
    const entry: ExportedAssetMeta = {
      ino: fileStat.ino,
      size: fileStat.size,
      mtimeMs: fileStat.mtimeMs,
      digest,
      rawEtag: `"${digest}"`,
      gzipPath: null,
      gzipIno: null,
      gzipSize: null,
      gzipMtimeMs: null,
      gzipEtag: null,
      manifestBytes,
    };
    setMetaCacheEntry(cacheKey, entry);
    return entry;
  }

  const digest = await hashFileDigest(file);
  let gzipPath: string | null = null;
  let gzipIno: number | null = null;
  let gzipSize: number | null = null;
  let gzipMtimeMs: number | null = null;
  let gzipEtag: string | null = null;

  if (!options.isAppAsset && fileExt === '.json') {
    const candidate = `${file}.gz`;
    const gzStat = await stat(candidate).catch(() => null);
    if (gzStat?.isFile()) {
      gzipPath = candidate;
      gzipIno = gzStat.ino;
      gzipSize = gzStat.size;
      gzipMtimeMs = gzStat.mtimeMs;
      gzipEtag = `"${digest}-gz"`;
    }
  }

  const entry: ExportedAssetMeta = {
    ino: fileStat.ino,
    size: fileStat.size,
    mtimeMs: fileStat.mtimeMs,
    digest,
    rawEtag: `"${digest}"`,
    gzipPath,
    gzipIno,
    gzipSize,
    gzipMtimeMs,
    gzipEtag,
  };
  setMetaCacheEntry(cacheKey, entry);
  return entry;
}

function streamFileToResponse(
  filePath: string,
  res: ServerResponse,
  status: number,
  headers: Record<string, string>,
): Promise<void> {
  return new Promise((resolveStream, rejectStream) => {
    const stream = createReadStream(filePath);
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      res.off('close', onClose);
      res.off('finish', finish);
      resolveStream();
    };
    const onClose = () => {
      if (!res.writableFinished && !stream.destroyed) stream.destroy();
      finish();
    };
    res.once('finish', finish);
    res.once('close', onClose);
    stream.once('open', () => {
      if (res.destroyed) {
        stream.destroy();
        finish();
        return;
      }
      res.writeHead(status, headers);
      stream.pipe(res);
    });
    stream.once('error', err => {
      res.off('close', onClose);
      res.off('finish', finish);
      if (settled) return;
      settled = true;
      if (!res.headersSent) {
        rejectStream(err);
      } else {
        if (!res.destroyed) res.destroy();
        resolveStream();
      }
    });
  });
}

async function loadCachedDeliveryHealth(
  store: Store,
  repositoryId: string,
  boardRedactorForRepo: (store: Store, repositoryId: string) => Redactor,
  window: DeliveryWindow = '7d',
): Promise<DeliveryHealthCacheEntry> {
  const key = `${repositoryId}\0${window}\0${configuredRedactorFingerprint(store)}\0${configuredRedactorFingerprint(store, repositoryId)}`;
  let storeCache = deliveryHealthCache.get(store);
  if (!storeCache) {
    storeCache = new Map();
    deliveryHealthCache.set(store, storeCache);
  }
  const nowMs = Date.now();
  const cached = storeCache.get(key);
  if (cached && nowMs < cached.expiresAt) {
    storeCache.delete(key);
    storeCache.set(key, cached);
    cacheStats.deliveryHits++;
    return cached;
  }

  let storeInFlight = deliveryHealthInFlight.get(store);
  if (!storeInFlight) {
    storeInFlight = new Map();
    deliveryHealthInFlight.set(store, storeInFlight);
  }
  const existing = storeInFlight.get(key);
  if (existing) {
    cacheStats.deliveryHits++;
    return existing;
  }

  cacheStats.deliveryMisses++;
  const work = (async (): Promise<DeliveryHealthCacheEntry> => {
    const snap = await getRepositoryDeliverySnapshot(store, repositoryId, { window });
    const trend = await getRepositoryDeliveryTimeseries(store, repositoryId, { window: '180d' });
    const sanitized = sanitizeDeliverySnapshotForPublicBoard(snap, trend);
    const redactor = boardRedactorForRepo(store, repositoryId);
    const body = Buffer.from(JSON.stringify(publicContent(sanitized, redactor)), 'utf8');
    const digest = computeContentDigest(body);
    const gzipBody = body.length >= PRECOMPRESS_MIN_BYTES ? await gzipAsync(body) : null;
    const entry: DeliveryHealthCacheEntry = {
      body,
      gzipBody,
      rawEtag: `"${digest}"`,
      gzipEtag: gzipBody ? `"${digest}-gz"` : null,
      expiresAt: Date.now() + DELIVERY_HEALTH_CACHE_TTL_MS,
    };
    storeCache!.delete(key);
    storeCache!.set(key, entry);
    if (storeCache!.size > MAX_DELIVERY_HEALTH_CACHE) {
      const oldest = storeCache!.keys().next().value;
      if (oldest !== undefined) storeCache!.delete(oldest);
    }
    return entry;
  })().finally(() => {
    if (storeInFlight!.get(key) === work) storeInFlight!.delete(key);
  });

  storeInFlight.set(key, work);
  return work;
}

async function loadCachedBoardReport(
  store: Store,
  repositoryId: string,
  fullName: string,
  activePath: string | null | undefined,
  boardRedactorForRepo: (store: Store, repositoryId: string) => Redactor,
  periodKey: string | null,
): Promise<DeliveryHealthCacheEntry> {
  const periodToken = periodKey || '__latest__';
  const key = `${repositoryId}\0${periodToken}\0${activePath || ''}\0${configuredRedactorFingerprint(store)}\0${configuredRedactorFingerprint(store, repositoryId)}`;
  let storeCache = boardReportCache.get(store);
  if (!storeCache) {
    storeCache = new Map();
    boardReportCache.set(store, storeCache);
  }
  const nowMs = Date.now();
  const cached = storeCache.get(key);
  if (cached && nowMs < cached.expiresAt) {
    storeCache.delete(key);
    storeCache.set(key, cached);
    cacheStats.reportHits++;
    return cached;
  }

  let storeInFlight = boardReportInFlight.get(store);
  if (!storeInFlight) {
    storeInFlight = new Map();
    boardReportInFlight.set(store, storeInFlight);
  }
  const existing = storeInFlight.get(key);
  if (existing) {
    cacheStats.reportHits++;
    return existing;
  }

  cacheStats.reportMisses++;
  let work: Promise<DeliveryHealthCacheEntry> | undefined;
  work = (async (): Promise<DeliveryHealthCacheEntry> => {
    const payload = await buildPublicBoardReportPayload(store, repositoryId, fullName, activePath, periodKey);
    const redactor = boardRedactorForRepo(store, repositoryId);
    const body = Buffer.from(JSON.stringify(publicContent(payload, redactor)), 'utf8');
    const digest = computeContentDigest(body);
    const gzipBody = body.length >= PRECOMPRESS_MIN_BYTES ? await gzipAsync(body) : null;
    const entry: DeliveryHealthCacheEntry = {
      body,
      gzipBody,
      rawEtag: `"${digest}"`,
      gzipEtag: gzipBody ? `"${digest}-gz"` : null,
      expiresAt: Date.now() + DELIVERY_HEALTH_CACHE_TTL_MS,
    };
    // Only populate the cache if this in-flight promise was not invalidated while executing.
    if (storeInFlight!.get(key) === work) {
      storeCache!.delete(key);
      storeCache!.set(key, entry);
      if (storeCache!.size > MAX_DELIVERY_HEALTH_CACHE) {
        const oldest = storeCache!.keys().next().value;
        if (oldest !== undefined) storeCache!.delete(oldest);
      }
    }
    return entry;
  })().finally(() => {
    if (storeInFlight!.get(key) === work) storeInFlight!.delete(key);
  });

  storeInFlight.set(key, work);
  return work;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

const APP_REDACT_TEXT_EXTS = new Set([
  '.txt', '.log', '.csv', '.tsv', '.md', '.html', '.htm', '.js', '.mjs', '.css', '.svg', '.xml', '.webmanifest',
]);
const DATA_REDACT_TEXT_EXTS = new Set(['.txt', '.log', '.csv', '.tsv', '.md']);

export async function servePublishedBoard(
  store: Store,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  serveOptions: ServeBoardOptions,
  { boardRedactorForRepo, regularFileExists }: {
    boardRedactorForRepo: (store: Store, repositoryId: string) => Redactor;
    regularFileExists: (target: string) => Promise<boolean>;
    boardDirectory?: string;
  },
): Promise<boolean> {
  const path = url.pathname;
  if (!/^\/(dashboard|boards)(\/|$)/.test(path)) return false;
  if (!['GET', 'HEAD'].includes(req.method || '')) return fail(404, 'not_found');
  if (!serveOptions.independentHost || !independentBoardOrigin(store)) return fail(404, 'not_found');
  // Token-authenticated visual editor preview on the independent board origin (/boards/<owner>/<repo>/editor-preview/<token>/*).
  // Runs before publishedRepositories() so administrators can preview unpublished or draft custom static tabs.
  const editorPreviewMatch = /^\/boards\/([^/]+\/[^/]+)\/editor-preview\/([A-Za-z0-9_-]{24,96})(?:\/(.*))?$/.exec(path);
  if (editorPreviewMatch) {
    return serveEditorPreviewAsset(store, req, res, url, {
      kind: 'independent_origin',
      repoKey: editorPreviewMatch[1]!,
      token: editorPreviewMatch[2]!,
      subpath: editorPreviewMatch[3],
      boardRedactorForRepo,
      regularFileExists,
    });
  }
  if (path === '/dashboard') { res.writeHead(308, { Location: '/dashboard/' }); res.end(); return true; }
  const repos = await publishedRepositories(store), available = repos.filter(row => row.active_path);
  const json = (value: unknown) => { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' }); res.end(req.method === 'HEAD' ? undefined : JSON.stringify(publicContent(value, configuredRedactor(store)))); return true; };
  type Loaded<T> = { ok: true; data: T } | { ok: false; reason: 'read_failed' | 'invalid_json' };
  // One repository's export is read on its own: a missing or corrupt file only marks that repository unavailable.
  const loadOptional = async <T>(repo: Row, name: string): Promise<Loaded<T>> => {
    let text: string;
    try { text = await readFile(join(repo.active_path, name), 'utf8'); } catch { return { ok: false, reason: 'read_failed' }; }
    try { return { ok: true, data: JSON.parse(text) as T }; } catch { return { ok: false, reason: 'invalid_json' }; }
  };
  const aggregate = async <T>(rows: Row[], name: string) => {
    const results = await Promise.all(rows.map(async row => ({ row, loaded: await loadOptional<T>(row, name) })));
    return {
      data: results.flatMap(item => item.loaded.ok ? [item.loaded.data] : []),
      unavailable: results.flatMap(item => item.loaded.ok ? [] : [{ repository: String(item.row.full_name), file: name, reason: item.loaded.reason }]),
    };
  };
  if (path === '/dashboard/data/index.json') {
    const results = await Promise.all(available.map(async row => ({ row, loaded: await loadOptional<any>(row, 'summary.json') })));
    const reposData = (await Promise.all(results.map(async item => {
      if (!item.loaded.ok) return [];
      let deliveryHealth = item.loaded.data?.deliveryHealth ?? null;
      if (!deliveryHealth) {
        try {
          const snap = await getRepositoryDeliverySnapshot(store, String(item.row.repository_id), { window: '7d' });
          deliveryHealth = sanitizeDeliverySnapshotForPublicBoard(snap);
        } catch {}
      }
      return [{ ...item.loaded.data, ...(deliveryHealth ? { deliveryHealth } : {}) }];
    }))).flat();
    const unavailable = results.flatMap(item => item.loaded.ok ? [] : [{ repository: String(item.row.full_name), file: 'summary.json', reason: item.loaded.reason }]);
    return json({ generatedAt: new Date().toISOString(), repos: reposData, unavailable });
  }
  if (path === '/dashboard/data/config.json') {
    const configs = (await aggregate<any>(available, 'config.json'));
    return json({ ...(configs.data[0] || { bots: [], longOpenIssueDays: 30 }), internalContributors: Object.assign({}, ...configs.data.map(c => c.internalContributors)), unavailable: configs.unavailable });
  }
  if (path === '/boards' || path === '/dashboard/boards/') { res.writeHead(308, { Location: '/boards/' }); res.end(); return true; }
  if (path === '/boards/') {
    const moduleUrl = pathToFileURL(resolve('public-board/index.mjs')).href;
    const { renderIndex } = await import(moduleUrl);
    const rows = await Promise.all(repos.map(async row => {
      let generatedAt: string | null = null;
      if (row.active_path && await regularFileExists(join(row.active_path, 'board/data/snapshot.json'))) {
        // Prefer the ~2 KB manifest.json instead of reading/parsing a multi-megabyte snapshot.json.
        const manifest = await loadOptional<{ generated_at?: string | null }>(row, 'board/data/manifest.json');
        if (manifest.ok && typeof manifest.data?.generated_at === 'string' && manifest.data.generated_at) {
          generatedAt = manifest.data.generated_at;
        } else {
          const snapshot = await loadOptional<{ generated_at?: string }>(row, 'board/data/snapshot.json');
          if (snapshot.ok) generatedAt = snapshot.data.generated_at ?? null;
        }
      }
      const { config } = normalizeStoredBoardConfig(row.board_config_json, String(row.full_name));
      return { repository: { name: row.full_name }, label: config.title_label || row.full_name, boardUrl: `/boards/${String(row.full_name).toLowerCase()}/`, generatedAt };
    }));
    const html = renderIndex(publicContent(rows, configuredRedactor(store)));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(req.method === 'HEAD' ? undefined : html);
    return true;
  }
  const community = /^\/dashboard\/data\/([^/]+\/[^/]+)\/(meta|latest|history|pulls|issues|contributors|releases)\.json$/.exec(path);
  const board = /^\/boards\/([^/]+\/[^/]+)(?:\/(.*))?$/.exec(path);
  let file = '';
  let matchedRepo: Row | undefined;
  let isExportedAsset = false;
  let isAppAsset = false;
  let isManifestAsset = false;
  let responseStatus = 200;

  if (community || board) {
    const key = (community?.[1] || board?.[1] || '').toLowerCase(), repo = repos.find(row => String(row.full_name).toLowerCase() === key);
    if (!repo) return fail(404, 'not_found');
    matchedRepo = repo;
    if (community) {
      if (!repo.active_path) return fail(503, 'board_collecting');
      file = join(repo.active_path, 'public/data', repo.full_name, community[2] + '.json');
      isExportedAsset = true;
    } else {
      if (!path.endsWith('/') && !board![2]) { res.writeHead(308, { Location: `/boards/${key}/${url.search}` }); res.end(); return true; }
      let asset: string;
      try { asset = decodeURIComponent(board![2] || 'index.html'); } catch { return fail(404, 'not_found'); }

      // Custom static-site tab (/boards/<owner>/<repo>/apps/<slug>/*) requires an independent board origin.
      if (/^apps(?:\/|$)/.test(asset)) {
        if (!serveOptions.independentHost || !independentBoardOrigin(store)) return fail(404, 'not_found');
        if (/[\x00-\x1f\\]/.test(asset)) return fail(404, 'not_found');
        const appMatch = /^apps\/([a-z0-9][a-z0-9-]{0,31})(?:\/(.*))?$/.exec(asset);
        if (!appMatch) return fail(404, 'not_found');
        const appSlug = appMatch[1]!;
        if (RESERVED_SLUGS.has(appSlug)) return fail(404, 'not_found');
        const extRow = await getBoardExtensionRow(store, String(repo.repository_id), appSlug);
        if (!extRow || Number(extRow.enabled) !== 1) return fail(404, 'not_found');
        if (appMatch[2] === undefined) {
          res.writeHead(308, { Location: `/boards/${key}/apps/${appSlug}/${url.search}` });
          res.end();
          return true;
        }
        if (!repo.active_path) return fail(503, 'board_collecting');

        const rawSub = appMatch[2];
        const trailingSlash = rawSub.endsWith('/');
        const cleanSub = trailingSlash ? rawSub.slice(0, -1) : rawSub;
        const segments = cleanSub ? cleanSub.split('/') : [];
        if (segments.some(p => !p || p === '.' || p === '..' || p.startsWith('.'))) {
          return fail(404, 'not_found');
        }

        const appRoot = join(repo.active_path, 'board/apps', appSlug);
        const routingMode = String(extRow.routing_mode) === 'spa' ? 'spa' : 'static';
        let resolvedFile: string | null = null;

        if (!cleanSub || trailingSlash) {
          const indexCandidate = join(appRoot, ...segments, 'index.html');
          if (await regularFileExists(indexCandidate)) {
            resolvedFile = indexCandidate;
          }
        } else {
          const candidate = join(appRoot, ...segments);
          const info = await stat(candidate).catch(() => null);
          if (info?.isDirectory()) {
            const safeLoc = `${path}/${url.search}`;
            if (/[\r\n]/.test(safeLoc)) return fail(404, 'not_found');
            res.writeHead(308, { Location: safeLoc });
            res.end();
            return true;
          }
          if (info?.isFile()) {
            if (!ALLOWED_APP_OUTPUT_EXTENSIONS.has(extname(candidate).toLowerCase())) {
              return fail(404, 'not_found');
            }
            resolvedFile = candidate;
          }
        }

        if (!resolvedFile) {
          const lastSeg = segments.length ? segments[segments.length - 1]! : '';
          const hasFileExt = !trailingSlash && Boolean(extname(lastSeg));
          if (routingMode === 'spa' && !hasFileExt) {
            const rootIndex = join(appRoot, 'index.html');
            if (await regularFileExists(rootIndex)) {
              resolvedFile = rootIndex;
            }
          } else if (routingMode === 'static') {
            const custom404 = join(appRoot, '404.html');
            if (await regularFileExists(custom404)) {
              resolvedFile = custom404;
              responseStatus = 404;
            }
          }
        }

        if (!resolvedFile) return fail(404, 'not_found');
        file = resolvedFile;
        isExportedAsset = true;
        isAppAsset = true;
      } else if (/^[a-z0-9-]+\.(html|css|js)$/.test(asset)) {
        file = resolve('public-board/single-repo/static', asset);
      } else {
        // Only non-executable built-in exported data is reachable under data/*; precompressed .gz sidecars are internal only.
        if (
          !/^data\//.test(asset)
          || asset.startsWith('data/ext/')
          || /[\x00-\x1f\\]/.test(asset)
          || asset.split('/').some(p => !p || p === '.' || p === '..' || p.startsWith('.'))
        ) return fail(404, 'not_found');
        const extLower = extname(asset).toLowerCase();
        if (extLower === '.gz' || ACTIVE_WEB_CONTENT_EXTENSIONS.has(extLower)) return fail(404, 'not_found');
        if (asset === 'data/report.json') {
          const requestedPeriod = url.searchParams.get('period')?.trim() || null;
          const entry = await loadCachedBoardReport(
            store,
            String(repo.repository_id),
            String(repo.full_name),
            typeof repo.active_path === 'string' ? repo.active_path : null,
            boardRedactorForRepo,
            requestedPeriod,
          );
          const wantGzip = Boolean(entry.gzipBody && entry.gzipEtag && acceptsGzip(req.headers['accept-encoding']));
          const etag = wantGzip ? entry.gzipEtag! : entry.rawEtag;
          const varyHeaders: Record<string, string> = entry.gzipBody ? { Vary: 'Accept-Encoding' } : {};
          if (etagMatches(req.headers['if-none-match'], etag)) {
            res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', ...varyHeaders });
            res.end();
            return true;
          }
          const payload = wantGzip ? entry.gzipBody! : entry.body;
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-cache',
            'X-Content-Type-Options': 'nosniff',
            ETag: etag,
            'Content-Length': String(payload.length),
            ...(wantGzip ? { 'Content-Encoding': 'gzip' } : {}),
            ...varyHeaders,
          });
          res.end(req.method === 'HEAD' ? undefined : payload);
          return true;
        }
        if (asset === 'data/manifest.json') isManifestAsset = true;
        if (!repo.active_path) return fail(503, 'board_collecting');
        if (asset === 'data/delivery-health.json') {
          const window = parseDeliveryWindow(url.searchParams.get('window'), '7d');
          const entry = await loadCachedDeliveryHealth(store, String(repo.repository_id), boardRedactorForRepo, window);
          const wantGzip = Boolean(entry.gzipBody && entry.gzipEtag && acceptsGzip(req.headers['accept-encoding']));
          const etag = wantGzip ? entry.gzipEtag! : entry.rawEtag;
          const varyHeaders: Record<string, string> = entry.gzipBody ? { Vary: 'Accept-Encoding' } : {};
          if (etagMatches(req.headers['if-none-match'], etag)) {
            res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', ...varyHeaders });
            res.end();
            return true;
          }
          const payload = wantGzip ? entry.gzipBody! : entry.body;
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-cache',
            'X-Content-Type-Options': 'nosniff',
            ETag: etag,
            'Content-Length': String(payload.length),
            ...(wantGzip ? { 'Content-Encoding': 'gzip' } : {}),
            ...varyHeaders,
          });
          res.end(req.method === 'HEAD' ? undefined : payload);
          return true;
        }
        file = join(repo.active_path, 'board', asset);
        isExportedAsset = true;
      }
    }
  } else if (path.startsWith('/dashboard/') && !path.startsWith('/dashboard/data/')) {
    const asset = path.slice('/dashboard/'.length) || 'index.html';
    if (!/^[a-zA-Z0-9_./-]+$/.test(asset) || asset.split('/').some(p => p === '.' || p === '..' || p.startsWith('.'))) return fail(404, 'not_found');
    if (extname(asset).toLowerCase() === '.gz') return fail(404, 'not_found');
    file = resolve('public-board/dashboard/dist', asset);
  } else return fail(404, 'not_found');

  try {
    const fileExt = extname(file).toLowerCase();
    const currentFingerprint = configuredRedactorFingerprint(store);
    const fingerprintMatches = Boolean(
      matchedRepo?.redaction_fingerprint
      && matchedRepo.redaction_fingerprint === currentFingerprint,
    );
    const contentType = MIME_TYPES[fileExt] || 'application/octet-stream';

    // Fast path for immutable pre-redacted snapshot files when deployment credentials have not changed:
    // zero readFile and zero SHA-256 on 304, plus streamed precompressed `.gz` negotiation and versioned edge caching.
    // Non-JSON text files under board/data/ (e.g. .txt/.md/.csv) are not pre-redacted by redaction-worker, so keep them on the live-redaction path.
    const preRedactedOnDisk = fingerprintMatches && (isAppAsset || fileExt === '.json' || !DATA_REDACT_TEXT_EXTS.has(fileExt));
    if (isExportedAsset && preRedactedOnDisk && responseStatus === 200) {
      const liveIndependentOrigin = Boolean(serveOptions.independentHost && independentBoardOrigin(store));
      const meta = await resolveExportedAssetMeta(file, fileExt, currentFingerprint, {
        isManifestAsset,
        isAppAsset,
        liveIndependentOrigin,
      });
      if (!meta) return fail(404, 'not_found');

      const requestedVersion = url.searchParams.get('v')?.trim() || '';
      const isVersionedImmutableJson = Boolean(
        !isManifestAsset
        && !isAppAsset
        && fileExt === '.json'
        && requestedVersion
        && requestedVersion === meta.digest,
      );
      const cacheControl = cacheControlForAsset(fileExt, responseStatus, {
        isManifest: isManifestAsset,
        isVersionedImmutableJson,
      });

      const useGzip = Boolean(meta.gzipPath && meta.gzipEtag && acceptsGzip(req.headers['accept-encoding']));
      const etag = useGzip ? meta.gzipEtag! : meta.rawEtag;
      const varyHeaders: Record<string, string> = meta.gzipPath ? { Vary: 'Accept-Encoding' } : {};

      if (etagMatches(req.headers['if-none-match'], etag)) {
        res.writeHead(304, {
          ETag: etag,
          'Cache-Control': cacheControl,
          'X-Content-Type-Options': 'nosniff',
          ...varyHeaders,
        });
        res.end();
        return true;
      }

      if (meta.manifestBytes) {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          ETag: etag,
          'Cache-Control': cacheControl,
          'X-Content-Type-Options': 'nosniff',
          'Content-Length': String(meta.manifestBytes.length),
        });
        res.end(req.method === 'HEAD' ? undefined : meta.manifestBytes);
        return true;
      }

      const sendPath = useGzip ? meta.gzipPath! : file;
      const sendSize = useGzip ? meta.gzipSize! : meta.size;
      const headers: Record<string, string> = {
        'Content-Type': contentType,
        ETag: etag,
        'Cache-Control': cacheControl,
        'X-Content-Type-Options': 'nosniff',
        'Content-Length': String(sendSize),
        ...(useGzip ? { 'Content-Encoding': 'gzip' } : {}),
        ...varyHeaders,
      };
      if (req.method === 'HEAD') {
        res.writeHead(200, headers);
        res.end();
        return true;
      }
      await streamFileToResponse(sendPath, res, 200, headers);
      return true;
    }

    // Fallback / non-exported / live-redaction path (strict fail-closed whenever fingerprint does not match).
    const bytes = await readFile(file);
    const serveRedactor = () => (
      matchedRepo
        ? boardRedactorForRepo(store, String(matchedRepo.repository_id))
        : configuredRedactor(store)
    );

    let outBuf: Buffer;
    let resolvedContentType = contentType;

    if (isExportedAsset && fileExt === '.json') {
      resolvedContentType = 'application/json; charset=utf-8';
      if (isManifestAsset) {
        const liveIndependentOrigin = Boolean(serveOptions.independentHost && independentBoardOrigin(store));
        const parsed = JSON.parse(bytes.toString('utf8'));
        const safeManifest = fingerprintMatches ? parsed : publicContent(parsed, serveRedactor());
        if (safeManifest && typeof safeManifest === 'object' && !Array.isArray(safeManifest)) {
          (safeManifest as Record<string, unknown>).independent_origin = liveIndependentOrigin;
        }
        outBuf = Buffer.from(JSON.stringify(safeManifest), 'utf8');
      } else if (fingerprintMatches) {
        outBuf = bytes;
      } else {
        outBuf = Buffer.from(JSON.stringify(publicContent(JSON.parse(bytes.toString('utf8')), serveRedactor())), 'utf8');
      }
    } else {
      const redactTextExts = isAppAsset ? APP_REDACT_TEXT_EXTS : DATA_REDACT_TEXT_EXTS;
      if (isExportedAsset && !fingerprintMatches && !redactTextExts.has(fileExt)) {
        const redactor = serveRedactor();
        if (scanPublicBoardBuffer(bytes, file, [...redactor.values])) return fail(404, 'not_found');
      }
      const prevalidatedExtensionAsset = fingerprintMatches && isAppAsset;
      if (isExportedAsset && redactTextExts.has(fileExt) && !prevalidatedExtensionAsset) {
        outBuf = Buffer.from(publicText(bytes.toString('utf8'), serveRedactor()), 'utf8');
      } else {
        outBuf = bytes;
      }
    }

    const cacheControl = cacheControlForAsset(fileExt, responseStatus, { isManifest: isManifestAsset });
    const etag = responseStatus === 200 ? computeEtag(outBuf) : null;
    if (etag && etagMatches(req.headers['if-none-match'], etag)) {
      res.writeHead(304, {
        ETag: etag,
        'Cache-Control': cacheControl,
        'X-Content-Type-Options': 'nosniff',
      });
      res.end();
      return true;
    }

    res.writeHead(responseStatus, {
      'Content-Type': resolvedContentType,
      ...(etag ? { ETag: etag } : {}),
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : outBuf);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fail(404, 'not_found');
    throw error;
  }
}
