import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Redactor } from '../agent/common.js';
import { configuredRedactor, configuredRedactorFingerprint, publicContent, publicText } from '../core/redaction.js';
import { fail } from '../core/security.js';
import type { Store, Row } from '../storage/database.js';
import { normalizeStoredBoardConfig } from './config.js';
import { getBoardExtensionRow } from './extensions.js';
import {
  ACTIVE_WEB_CONTENT_EXTENSIONS,
  ALLOWED_APP_OUTPUT_EXTENSIONS,
  scanPublicBoardBuffer,
} from './security-scan.js';
import { independentBoardOrigin, publishedRepositories } from './state.js';
import {
  getRepositoryDeliverySnapshot,
  getRepositoryDeliveryTimeseries,
  sanitizeDeliverySnapshotForPublicBoard,
} from '../pr-metrics/snapshot.js';

export interface ServeBoardOptions {
  independentHost?: boolean;
}

function computeEtag(body: Buffer): string {
  return `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`;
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

function cacheControlForAsset(ext: string, status: number): string {
  if (status !== 200) return 'no-store';
  if (ext === '.html' || ext === '.htm' || ext === '.json') return 'no-cache';
  return 'public, max-age=300';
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
  },
): Promise<boolean> {
  const path = url.pathname;
  if (!/^\/(dashboard|boards)(\/|$)/.test(path)) return false;
  if (!['GET', 'HEAD'].includes(req.method || '')) return fail(404, 'not_found');
  if (!serveOptions.independentHost || !independentBoardOrigin(store)) return fail(404, 'not_found');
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
    const reposData = results.flatMap(item => {
      if (!item.loaded.ok) return [];
      let deliveryHealth = item.loaded.data?.deliveryHealth ?? null;
      if (!deliveryHealth && store.hasTable('pr_lifecycle_metrics')) {
        try {
          const snap = getRepositoryDeliverySnapshot(store, String(item.row.repository_id), { window: '7d' });
          deliveryHealth = sanitizeDeliverySnapshotForPublicBoard(snap);
        } catch {}
      }
      return [{ ...item.loaded.data, ...(deliveryHealth ? { deliveryHealth } : {}) }];
    });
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
      if (row.active_path) {
        const snapshot = await loadOptional<{ generated_at?: string }>(row, 'board/data/snapshot.json');
        if (snapshot.ok) generatedAt = snapshot.data.generated_at ?? null;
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

      // Custom static-site tabs (/boards/<owner>/<repo>/apps/<slug>/*) require an independent board origin; reject on shared host.
      if (/^apps(?:\/|$)/.test(asset)) {
        if (!serveOptions.independentHost || !independentBoardOrigin(store)) return fail(404, 'not_found');
        if (/[\x00-\x1f\\]/.test(asset)) return fail(404, 'not_found');
        const appMatch = /^apps\/([a-z0-9][a-z0-9-]{0,31})(?:\/(.*))?$/.exec(asset);
        if (!appMatch) return fail(404, 'not_found');
        const appSlug = appMatch[1]!;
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
        // Only non-executable built-in exported data is reachable under data/*.
        if (
          !/^data\//.test(asset)
          || asset.startsWith('data/ext/')
          || /[\x00-\x1f\\]/.test(asset)
          || asset.split('/').some(p => !p || p === '.' || p === '..' || p.startsWith('.'))
        ) return fail(404, 'not_found');
        const extLower = extname(asset).toLowerCase();
        if (ACTIVE_WEB_CONTENT_EXTENSIONS.has(extLower)) return fail(404, 'not_found');
        if (asset === 'data/manifest.json') isManifestAsset = true;
        if (!repo.active_path) return fail(503, 'board_collecting');
        if (asset === 'data/delivery-health.json' && store.hasTable('pr_lifecycle_metrics')) {
          const snap = getRepositoryDeliverySnapshot(store, String(repo.repository_id), { window: '7d' });
          const trend = getRepositoryDeliveryTimeseries(store, String(repo.repository_id), { window: '180d' });
          const sanitized = sanitizeDeliverySnapshotForPublicBoard(snap, trend);
          const redactor = boardRedactorForRepo(store, String(repo.repository_id));
          const body = Buffer.from(JSON.stringify(publicContent(sanitized, redactor)), 'utf8');
          const etag = computeEtag(body);
          if (etagMatches(req.headers['if-none-match'], etag)) {
            res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
            res.end();
            return true;
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', ETag: etag });
          res.end(req.method === 'HEAD' ? undefined : body);
          return true;
        }
        file = join(repo.active_path, 'board', asset);
        isExportedAsset = true;
      }
    }
  } else if (path.startsWith('/dashboard/') && !path.startsWith('/dashboard/data/')) {
    const asset = path.slice('/dashboard/'.length) || 'index.html';
    if (!/^[a-zA-Z0-9_./-]+$/.test(asset) || asset.split('/').some(p => p === '.' || p === '..' || p.startsWith('.'))) return fail(404, 'not_found');
    file = resolve('public-board/dashboard/dist', asset);
  } else return fail(404, 'not_found');

  try {
    const bytes = await readFile(file);
    const fileExt = extname(file).toLowerCase();
    const fingerprintMatches = Boolean(
      matchedRepo?.redaction_fingerprint
      && matchedRepo.redaction_fingerprint === configuredRedactorFingerprint(store),
    );
    const serveRedactor = () => (
      matchedRepo
        ? boardRedactorForRepo(store, String(matchedRepo.repository_id))
        : configuredRedactor(store)
    );

    let outBuf: Buffer;
    let contentType = MIME_TYPES[fileExt] || 'application/octet-stream';

    if (isExportedAsset && fileExt === '.json') {
      contentType = 'application/json; charset=utf-8';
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

    const cacheControl = cacheControlForAsset(fileExt, responseStatus);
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
      'Content-Type': contentType,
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
