import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import type { Redactor } from '../agent/common.js';
import { publicContent, publicText } from '../core/redaction.js';
import { fail, fields, object, type Json } from '../core/security.js';
import { oldSql } from '../db/old-sql.js';
import type { Row, Store } from '../storage/database.js';
import { BUILTIN_BOARD_TABS, type BuiltinBoardTabId } from './config.js';
import { getBoardExtensionRow, RESERVED_SLUGS } from './extensions.js';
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
import { buildPublicBoardReportPayload } from './reports.js';
import { readBoardReportAsset } from './report-assets.js';
import { resolveArchivedWidgetFile } from './widget-archive.js';

export type EditorPreviewSource = 'published' | 'dry_run' | 'builtin';
export type EditorBuiltinTabId = BuiltinBoardTabId;
export type EditorPreviewMode = 'independent_origin' | 'sandbox_degraded';

const BUILTIN_TAB_IDS = new Set<EditorBuiltinTabId>(BUILTIN_BOARD_TABS);

export interface EditorPreviewSession {
  token: string;
  nonce: string;
  repositoryId: string;
  accountId: string;
  fullName: string;
  slug: string;
  builtinTab: EditorBuiltinTabId | null;
  routingMode: 'static' | 'spa';
  source: EditorPreviewSource;
  runId: string | null;
  mode: EditorPreviewMode;
  rootDir: string;
  activePath: string | null;
  consoleOrigin: string;
  frameOrigin: string;
  principalId: string;
  createdAt: number;
  expiresAt: number;
}

export interface IssuedEditorPreviewSessionView {
  preview_url: string;
  mode: EditorPreviewMode;
  frame_origin: string;
  sandbox: string | null;
  nonce: string;
  source: EditorPreviewSource;
  builtin_tab?: EditorBuiltinTabId | null;
  run_id: string | null;
  expires_at: string;
}

const PREVIEW_SESSION_TTL_MS = 30 * 60_000;
const MAX_PREVIEW_SESSIONS = 500;
const RUN_ID_RE = /^[A-Za-z0-9_-]{8,96}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{24,96}$/;

const previewSessions = new Map<string, EditorPreviewSession>();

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

const PREVIEW_REDACT_TEXT_EXTS = new Set([
  '.txt', '.log', '.csv', '.tsv', '.md', '.html', '.htm', '.js', '.mjs', '.css', '.svg', '.xml', '.webmanifest',
]);

async function isRegularFile(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
}

function pruneExpiredPreviewSessions(nowMs = Date.now()): void {
  for (const [token, session] of previewSessions) {
    if (session.expiresAt <= nowMs) previewSessions.delete(token);
  }
  while (previewSessions.size > MAX_PREVIEW_SESSIONS) {
    const oldest = previewSessions.keys().next().value;
    if (oldest === undefined) break;
    previewSessions.delete(oldest);
  }
}

export function clearEditorPreviewSessions(): void {
  previewSessions.clear();
}

export function revokeEditorPreviewSessionsForRepo(repositoryId: string): void {
  for (const [token, session] of previewSessions) {
    if (session.repositoryId === repositoryId) previewSessions.delete(token);
  }
}

export function revokeEditorPreviewSessionsForSlug(repositoryId: string, slug: string): void {
  for (const [token, session] of previewSessions) {
    if (session.repositoryId === repositoryId && session.slug === slug) previewSessions.delete(token);
  }
}

export function getEditorPreviewSession(token: string, nowMs = Date.now()): EditorPreviewSession | null {
  if (!TOKEN_RE.test(token)) return null;
  const session = previewSessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= nowMs) {
    previewSessions.delete(token);
    return null;
  }
  return session;
}

export async function resolveRepositoryBoardLocation(
  store: Store,
  boardDirectory: string,
  repositoryId: string,
): Promise<{ accountId: string; fullName: string; boardRoot: string; activePath: string | null }> {
  const published = (await publishedRepositories(store, repositoryId)).find(
    row => String(row.repository_id) === repositoryId,
  );
  if (published) {
    const accountId = String(published.account_id);
    return {
      accountId,
      fullName: String(published.full_name),
      boardRoot: resolve(boardDirectory, accountId, repositoryId),
      activePath: typeof published.active_path === 'string' && published.active_path ? published.active_path : null,
    };
  }
  const repo = await oldSql(store.pg).get('SELECT id, account_id, full_name FROM repositories WHERE id=?', repositoryId) as Row | undefined;
  if (repo) {
    const accountId = String(repo.account_id);
    const job = await oldSql(store.pg).get(
      'SELECT active_path FROM public_board_jobs WHERE account_id=? AND repository_id=?',
      accountId,
      repositoryId,
    ) as Row | undefined;
    return {
      accountId,
      fullName: String(repo.full_name),
      boardRoot: resolve(boardDirectory, accountId, repositoryId),
      activePath: typeof job?.active_path === 'string' && job.active_path ? job.active_path : null,
    };
  }
  const installed = await oldSql(store.pg).get(
    'SELECT account_id, full_name FROM installed_repositories WHERE repository_id=? ORDER BY installed DESC, synced_at DESC LIMIT 1',
    repositoryId,
  ) as Row | undefined;
  if (installed) {
    const accountId = String(installed.account_id);
    return {
      accountId,
      fullName: String(installed.full_name),
      boardRoot: resolve(boardDirectory, accountId, repositoryId),
      activePath: null,
    };
  }
  return fail(404, 'repository_not_found');
}

export async function hasBuiltinBoardSnapshot(location: { activePath: string | null }): Promise<boolean> {
  if (!location.activePath) return false;
  return isRegularFile(join(location.activePath, 'board/data/snapshot.json'));
}

export async function findExtensionPublishedArtifactDir(
  location: { boardRoot: string; activePath: string | null },
  slug: string,
): Promise<string | null> {
  if (location.activePath) {
    const liveDir = join(location.activePath, 'board/apps', slug);
    if (await isRegularFile(join(liveDir, 'index.html'))) return liveDir;
  }
  const cachedDir = join(location.boardRoot, 'state/published-apps', slug);
  if (await isRegularFile(join(cachedDir, 'index.html'))) return cachedDir;
  return null;
}

export async function findLatestExtensionPreviewRun(
  boardRoot: string,
  slug: string,
): Promise<{ runId: string; dir: string } | null> {
  const slugDir = join(boardRoot, 'state/preview-apps', slug);
  let entries;
  try {
    entries = await readdir(slugDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
  let best: { runId: string; dir: string; mtimeMs: number } | null = null;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || !RUN_ID_RE.test(entry.name)) continue;
    const candidateDir = join(slugDir, entry.name);
    const indexInfo = await stat(join(candidateDir, 'index.html')).catch(() => null);
    if (!indexInfo?.isFile()) continue;
    if (!best || indexInfo.mtimeMs > best.mtimeMs) {
      best = { runId: entry.name, dir: candidateDir, mtimeMs: indexInfo.mtimeMs };
    }
  }
  return best ? { runId: best.runId, dir: best.dir } : null;
}

export async function resolveExtensionPreviewArtifactDir(
  boardRoot: string,
  slug: string,
  runId?: string | null,
): Promise<{ runId: string; dir: string } | null> {
  if (runId !== undefined && runId !== null && runId !== '') {
    if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) return null;
    const candidateDir = join(boardRoot, 'state/preview-apps', slug, runId);
    if (await isRegularFile(join(candidateDir, 'index.html'))) {
      return { runId, dir: candidateDir };
    }
    return null;
  }
  return findLatestExtensionPreviewRun(boardRoot, slug);
}

function normalizeHttpOrigin(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return fail(400, 'invalid_console_origin');
    }
    if (parsed.username || parsed.password) {
      return fail(400, 'invalid_console_origin');
    }
    return parsed.origin;
  } catch {
    return fail(400, 'invalid_console_origin');
  }
}

export async function issueEditorPreviewSession(
  store: Store,
  boardDirectory: string,
  repositoryId: string,
  slug: string,
  rawInput: unknown,
  options: { consoleOrigin: string; principalId: string; nowMs?: number },
): Promise<IssuedEditorPreviewSessionView> {
  const input = object(rawInput ?? {});
  fields(input, ['source', 'run_id']);
  const source: EditorPreviewSource = input.source === undefined
    ? 'published'
    : (input.source === 'published' || input.source === 'dry_run'
      ? input.source
      : fail(400, 'invalid_preview_source', 'source'));
  const requestedRunId = input.run_id === undefined || input.run_id === null
    ? null
    : (typeof input.run_id === 'string' && RUN_ID_RE.test(input.run_id.trim())
      ? input.run_id.trim()
      : fail(400, 'invalid_preview_run_id', 'run_id'));

  const extRow = await getBoardExtensionRow(store, repositoryId, slug);
  if (!extRow) return fail(404, 'board_extension_not_found');

  const location = await resolveRepositoryBoardLocation(store, boardDirectory, repositoryId);
  const cleanSlug = String(extRow.slug);
  const routingMode = String(extRow.routing_mode) === 'spa' ? 'spa' : 'static';

  let rootDir: string;
  let resolvedRunId: string | null = null;
  if (source === 'published') {
    const pubDir = await findExtensionPublishedArtifactDir(location, cleanSlug);
    if (!pubDir) return fail(404, 'board_extension_not_published');
    rootDir = pubDir;
  } else {
    const found = await resolveExtensionPreviewArtifactDir(location.boardRoot, cleanSlug, requestedRunId);
    if (!found) return fail(404, 'board_extension_preview_not_found');
    rootDir = found.dir;
    resolvedRunId = found.runId;
  }

  const consoleOrigin = normalizeHttpOrigin(options.consoleOrigin);
  const boardOrigin = independentBoardOrigin(store);
  const mode: EditorPreviewMode = boardOrigin ? 'independent_origin' : 'sandbox_degraded';
  const token = randomBytes(32).toString('base64url');
  const nonce = randomBytes(16).toString('base64url');
  const nowMs = options.nowMs ?? Date.now();
  const expiresAt = nowMs + PREVIEW_SESSION_TTL_MS;

  const frameOrigin = boardOrigin ? new URL(boardOrigin).origin : 'null';
  const previewUrl = boardOrigin
    ? `${boardOrigin}/boards/${location.fullName.toLowerCase()}/editor-preview/${token}/`
    : `/board-preview/${token}/`;

  pruneExpiredPreviewSessions(nowMs);
  previewSessions.set(token, {
    token,
    nonce,
    repositoryId,
    accountId: location.accountId,
    fullName: location.fullName,
    slug: cleanSlug,
    builtinTab: null,
    routingMode,
    source,
    runId: resolvedRunId,
    mode,
    rootDir,
    activePath: location.activePath,
    consoleOrigin,
    frameOrigin,
    principalId: options.principalId,
    createdAt: nowMs,
    expiresAt,
  });

  return {
    preview_url: previewUrl,
    mode,
    frame_origin: frameOrigin,
    sandbox: mode === 'sandbox_degraded' ? 'allow-scripts' : null,
    nonce,
    source,
    run_id: resolvedRunId,
    expires_at: new Date(expiresAt).toISOString(),
  };
}

export async function issueBuiltinEditorPreviewSession(
  store: Store,
  boardDirectory: string,
  repositoryId: string,
  rawInput: unknown,
  options: { consoleOrigin: string; principalId: string; nowMs?: number },
): Promise<IssuedEditorPreviewSessionView> {
  const input = object(rawInput ?? {});
  fields(input, ['tab']);
  const rawTab = input.tab === undefined ? 'overview' : String(input.tab).trim().toLowerCase();
  if (!BUILTIN_TAB_IDS.has(rawTab as EditorBuiltinTabId)) {
    return fail(400, 'invalid_builtin_tab', 'tab');
  }
  const builtinTab = rawTab as EditorBuiltinTabId;

  const location = await resolveRepositoryBoardLocation(store, boardDirectory, repositoryId);
  if (!location.activePath || !(await hasBuiltinBoardSnapshot(location))) {
    return fail(404, 'board_builtin_not_collected');
  }

  const consoleOrigin = normalizeHttpOrigin(options.consoleOrigin);
  const boardOrigin = independentBoardOrigin(store);
  const mode: EditorPreviewMode = boardOrigin ? 'independent_origin' : 'sandbox_degraded';
  const token = randomBytes(32).toString('base64url');
  const nonce = randomBytes(16).toString('base64url');
  const nowMs = options.nowMs ?? Date.now();
  const expiresAt = nowMs + PREVIEW_SESSION_TTL_MS;

  const frameOrigin = boardOrigin ? new URL(boardOrigin).origin : 'null';
  const previewUrl = boardOrigin
    ? `${boardOrigin}/boards/${location.fullName.toLowerCase()}/editor-preview/${token}/#${builtinTab}`
    : `/board-preview/${token}/#${builtinTab}`;

  pruneExpiredPreviewSessions(nowMs);
  previewSessions.set(token, {
    token,
    nonce,
    repositoryId,
    accountId: location.accountId,
    fullName: location.fullName,
    slug: '__builtin__',
    builtinTab,
    routingMode: 'static',
    source: 'builtin',
    runId: null,
    mode,
    rootDir: resolve('public-board/single-repo/static'),
    activePath: location.activePath,
    consoleOrigin,
    frameOrigin,
    principalId: options.principalId,
    createdAt: nowMs,
    expiresAt,
  });

  return {
    preview_url: previewUrl,
    mode,
    frame_origin: frameOrigin,
    sandbox: mode === 'sandbox_degraded' ? 'allow-scripts' : null,
    nonce,
    source: 'builtin',
    builtin_tab: builtinTab,
    run_id: null,
    expires_at: new Date(expiresAt).toISOString(),
  };
}

function escapeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Generates the lightweight read-only region picker script injected strictly into editor-preview HTML.
 * - Inactive until the authenticated console editor enables it via verified postMessage (consoleOrigin + nonce).
 * - When in selection mode (default enabled by the editor on ready), hovers highlight the nearest semantic region
 *   ([data-board-block], [data-block-id], section/article/card/table/svg/canvas) and clicking selects that region
 *   while staying in selection mode for easy re-selection.
 * - Switching to interactive mode (active: false) immediately clears hover highlights and passes all clicks
 *   natively to controls inside the preview page.
 */
export function buildBoardPickerScriptTag(consoleOrigin: string, nonce: string): string {
  const cfg = escapeInlineJson({ consoleOrigin, nonce });
  const script = `(() => {
  'use strict';
  if (window.__LP_BOARD_PICKER_INSTALLED__) return;
  window.__LP_BOARD_PICKER_INSTALLED__ = true;
  const CFG = ${cfg};
  const PARENT_ORIGIN = CFG.consoleOrigin;
  const NONCE = CFG.nonce;
  let active = false;
  let hoverEl = null;
  let selectedEl = null;
  let overlay = null;
  let label = null;
  let selectedOverlay = null;

  const post = (payload) => {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ ...payload, nonce: NONCE }, PARENT_ORIGIN);
      }
    } catch {}
  };

  const ensureOverlays = () => {
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.setAttribute('data-lp-picker-ui', '1');
      overlay.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;border:2px solid #2563eb;background:rgba(37,99,235,0.12);border-radius:6px;box-sizing:border-box;display:none;transition:all 60ms ease;';
      document.documentElement.appendChild(overlay);
    }
    if (!label) {
      label = document.createElement('div');
      label.setAttribute('data-lp-picker-ui', '1');
      label.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;background:#1d4ed8;color:#fff;font:600 12px/1.35 system-ui,-apple-system,sans-serif;padding:3px 8px;border-radius:4px;max-width:300px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:none;box-shadow:0 2px 8px rgba(0,0,0,0.18);';
      document.documentElement.appendChild(label);
    }
    if (!selectedOverlay) {
      selectedOverlay = document.createElement('div');
      selectedOverlay.setAttribute('data-lp-picker-ui', '1');
      selectedOverlay.style.cssText = 'position:fixed;z-index:2147483645;pointer-events:none;border:2px solid #1d4ed8;background:rgba(29,78,216,0.06);border-radius:6px;box-sizing:border-box;display:none;';
      document.documentElement.appendChild(selectedOverlay);
    }
  };

  const positionBox = (box, el, withLabel, text) => {
    if (!box) return;
    if (!el || !el.isConnected) {
      box.style.display = 'none';
      if (withLabel && label) label.style.display = 'none';
      return;
    }
    const r = el.getBoundingClientRect();
    if (
      r.width <= 0 || r.height <= 0
      || r.bottom <= 0 || r.top >= window.innerHeight
      || r.right <= 0 || r.left >= window.innerWidth
    ) {
      box.style.display = 'none';
      if (withLabel && label) label.style.display = 'none';
      return;
    }
    box.style.display = 'block';
    box.style.left = r.left + 'px';
    box.style.top = r.top + 'px';
    box.style.width = Math.max(4, r.width) + 'px';
    box.style.height = Math.max(4, r.height) + 'px';
    if (withLabel && label) {
      label.textContent = text || el.tagName.toLowerCase();
      label.style.display = 'block';
      const preferredTop = r.top >= 28 ? r.top - 26 : r.bottom + 4;
      const top = Math.max(4, Math.min(window.innerHeight - 28, preferredTop));
      label.style.left = Math.max(4, Math.min(window.innerWidth - 220, r.left)) + 'px';
      label.style.top = top + 'px';
    }
  };

  const clip = (s, max) => {
    const clean = String(s || '').replace(/\\s+/g, ' ').trim();
    return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
  };

  const cssEscape = (s) => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&'));

  const isPrimaryContainer = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'html' || tag === 'body' || tag === 'script' || tag === 'style') return false;
    if (el.hasAttribute('data-lp-picker-ui')) return false;
    if (['section', 'article', 'aside', 'header', 'footer', 'figure', 'table', 'svg', 'canvas'].includes(tag)) return true;
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (['region', 'table', 'grid', 'tabpanel'].includes(role)) return true;
    const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
    if (/(?:^|\\s)(?:card|panel|widget|kpi|chart|metric|section|hero|banner|callout|table-wrap|grid-item|board-block)(?:\\s|$|-|_)/.test(cls)) {
      const r = el.getBoundingClientRect();
      return r.width >= 36 && r.height >= 24;
    }
    return false;
  };

  const findSemanticRegion = (start) => {
    let cur = start && start.nodeType === 1 ? start : start?.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (cur.hasAttribute('data-lp-picker-ui')) return null;
      if (cur.hasAttribute('data-board-block') || cur.hasAttribute('data-block-id')) return cur;
      cur = cur.parentElement;
    }
    cur = start && start.nodeType === 1 ? start : start?.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (isPrimaryContainer(cur)) return cur;
      cur = cur.parentElement;
    }
    cur = start && start.nodeType === 1 ? start : start?.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const r = cur.getBoundingClientRect();
      if (r.width >= 40 && r.height >= 24) return cur;
      cur = cur.parentElement;
    }
    return null;
  };

  const buildSelector = (el) => {
    const blockAttr = el.getAttribute('data-board-block');
    if (blockAttr) return '[data-board-block="' + blockAttr.replace(/"/g, '') + '"]';
    const blockIdAttr = el.getAttribute('data-block-id');
    if (blockIdAttr) return '[data-block-id="' + blockIdAttr.replace(/"/g, '') + '"]';
    if (el.id) return '#' + cssEscape(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement && parts.length < 5) {
      const tag = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift('#' + cssEscape(cur.id));
        break;
      }
      const parent = cur.parentElement;
      if (!parent) {
        parts.unshift(tag);
        break;
      }
      const siblings = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
      const idx = siblings.indexOf(cur) + 1;
      parts.unshift(siblings.length > 1 ? tag + ':nth-of-type(' + idx + ')' : tag);
      cur = parent;
    }
    return clip(parts.join(' > '), 240) || el.tagName.toLowerCase();
  };

  const extractHeading = (el) => {
    const attrTitle = el.getAttribute('data-block-title') || el.getAttribute('aria-label');
    if (attrTitle && attrTitle.trim()) return clip(attrTitle, 120);
    const h = el.querySelector('h1, h2, h3, h4, h5, h6, [data-block-title], .title, .card-title, caption, legend');
    if (h && h.textContent && h.textContent.trim()) return clip(h.textContent, 120);
    return null;
  };

  const extractBreadcrumb = (el) => {
    const crumbs = [];
    let cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement && crumbs.length < 4) {
      if (cur === el || cur.hasAttribute('data-board-block') || cur.hasAttribute('data-block-id') || ['SECTION', 'ARTICLE', 'MAIN', 'HEADER'].includes(cur.tagName)) {
        const name = extractHeading(cur) || cur.getAttribute('data-board-block') || cur.getAttribute('data-block-id') || cur.id || cur.tagName.toLowerCase();
        if (name && crumbs[0] !== name) crumbs.unshift(name);
      }
      cur = cur.parentElement;
    }
    return clip(crumbs.join(' > '), 240);
  };

  const sanitizeHtmlSnippet = (el) => {
    try {
      const clone = el.cloneNode(true);
      if (clone && clone.querySelectorAll) {
        clone.querySelectorAll('script, style, noscript, iframe').forEach(n => n.remove());
        clone.querySelectorAll('*').forEach(n => {
          for (const attr of Array.from(n.attributes || [])) {
            if (/^on/i.test(attr.name) || attr.name === 'data-lp-picker-ui') n.removeAttribute(attr.name);
          }
        });
      }
      return clip(clone.outerHTML || '', 600);
    } catch {
      return '';
    }
  };

  const describeRegion = (el) => {
    const blockId = el.getAttribute('data-board-block') || el.getAttribute('data-block-id') || el.id || null;
    const heading = extractHeading(el);
    return {
      block_id: blockId ? clip(blockId, 80) : null,
      selector: buildSelector(el),
      tag: el.tagName.toLowerCase().slice(0, 32),
      heading,
      breadcrumb: extractBreadcrumb(el),
      text_excerpt: clip(el.innerText || el.textContent || '', 400),
      html_snippet: sanitizeHtmlSnippet(el),
    };
  };

  const setActive = (next) => {
    active = Boolean(next);
    ensureOverlays();
    document.documentElement.style.cursor = active ? 'crosshair' : '';
    if (!active) {
      hoverEl = null;
      if (overlay) overlay.style.display = 'none';
      if (label) label.style.display = 'none';
    }
  };

  const onMouseMove = (ev) => {
    if (!active || window.__LP_MGMT_INLINE_EDITING__) return;
    const region = findSemanticRegion(ev.target);
    hoverEl = region;
    ensureOverlays();
    if (!region) {
      overlay.style.display = 'none';
      label.style.display = 'none';
      return;
    }
    const text = extractHeading(region) || region.getAttribute('data-board-block') || region.getAttribute('data-block-id') || buildSelector(region);
    positionBox(overlay, region, true, text);
  };

  const onClick = (ev) => {
    if (!active || window.__LP_MGMT_INLINE_EDITING__) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();
    const region = findSemanticRegion(ev.target) || hoverEl;
    if (!region) return;
    selectedEl = region;
    ensureOverlays();
    positionBox(selectedOverlay, selectedEl, false, '');
    post({ type: 'launchpad:board-picker:selected', region: describeRegion(region) });
  };

  const onMouseLeave = () => {
    hoverEl = null;
    if (overlay) overlay.style.display = 'none';
    if (label) label.style.display = 'none';
  };

  const onKeyDown = (ev) => {
    if (active && ev.key === 'Escape') {
      ev.preventDefault();
      setActive(false);
      post({ type: 'launchpad:board-picker:cancelled' });
    }
  };

  const syncSelectedOverlay = () => {
    if (selectedEl && selectedOverlay) positionBox(selectedOverlay, selectedEl, false, '');
    if (active && hoverEl && overlay) {
      const text = extractHeading(hoverEl) || hoverEl.getAttribute('data-board-block') || buildSelector(hoverEl);
      positionBox(overlay, hoverEl, true, text);
    }
  };

  window.addEventListener('mousemove', onMouseMove, true);
  window.addEventListener('click', onClick, true);
  document.documentElement.addEventListener('mouseleave', onMouseLeave);
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('scroll', syncSelectedOverlay, true);
  window.addEventListener('resize', syncSelectedOverlay);
  window.addEventListener('hashchange', () => {
    const h = String(location.hash || '').replace(/^#/, '').split('/')[0].toLowerCase();
    if (/^(?:overview|management|issues|prs|ci)$/.test(h)) {
      post({ type: 'launchpad:board-picker:tab-changed', tab: h });
    }
  });

  window.addEventListener('message', (ev) => {
    if (ev.origin !== PARENT_ORIGIN) return;
    const msg = ev.data;
    if (!msg || typeof msg !== 'object' || msg.nonce !== NONCE) return;
    if (msg.type === 'launchpad:board-picker:set-mode') {
      setActive(Boolean(msg.active));
    } else if (msg.type === 'launchpad:board-picker:set-tab' && typeof msg.tab === 'string' && /^(?:overview|management|issues|prs|ci)$/.test(msg.tab)) {
      if (location.hash !== '#' + msg.tab) location.hash = '#' + msg.tab;
    } else if (msg.type === 'launchpad:board-picker:clear-highlight') {
      selectedEl = null;
      if (selectedOverlay) selectedOverlay.style.display = 'none';
    } else if (msg.type === 'launchpad:board-picker:highlight') {
      selectedEl = null;
      if (typeof msg.selector === 'string' && msg.selector) {
        try { selectedEl = document.querySelector(msg.selector); } catch {}
      }
      ensureOverlays();
      positionBox(selectedOverlay, selectedEl, false, '');
    }
  });

  const reportHeight = () => {
    const h = Math.max(
      document.documentElement?.scrollHeight || 0,
      document.body?.scrollHeight || 0,
    );
    if (h > 0) post({ type: 'launchpad:board-picker:height', height: Math.round(h) });
  };

  if (typeof ResizeObserver === 'function' && document.body) {
    try {
      const ro = new ResizeObserver(reportHeight);
      ro.observe(document.body);
    } catch {}
  }
  window.addEventListener('load', () => {
    reportHeight();
    post({ type: 'launchpad:board-picker:ready' });
  });
  reportHeight();
  post({ type: 'launchpad:board-picker:ready' });
})();`;
  return `<script data-launchpad-board-picker="1">${script}</script>`;
}

export function injectBoardPickerIntoHtml(html: string, consoleOrigin: string, nonce: string): string {
  const tag = buildBoardPickerScriptTag(consoleOrigin, nonce);
  const bodyIdx = html.lastIndexOf('</body>');
  if (bodyIdx >= 0) {
    return `${html.slice(0, bodyIdx)}${tag}${html.slice(bodyIdx)}`;
  }
  const htmlIdx = html.lastIndexOf('</html>');
  if (htmlIdx >= 0) {
    return `${html.slice(0, htmlIdx)}${tag}${html.slice(htmlIdx)}`;
  }
  return `${html}\n${tag}`;
}

/**
 * Injects embedded-chrome CSS (hides duplicate built-in `.topbar` because the visual editor hosts
 * the unified live-board tab bar above the preview frame), authenticated-only in-place `#management`
 * canvas editor assets (`./__editor__/management-inline-editor.{css,js}`), plus the read-only picker script.
 */
export function injectBuiltinEditorEmbedIntoHtml(html: string, consoleOrigin: string, nonce: string): string {
  const embedHead = '<style data-launchpad-editor-embed="1">header.topbar{display:none!important;}</style>'
    + '<link rel="stylesheet" href="./__editor__/management-inline-editor.css" data-launchpad-mgmt-inline-css="1">';
  const headIdx = html.indexOf('</head>');
  const withHead = headIdx >= 0
    ? `${html.slice(0, headIdx)}${embedHead}${html.slice(headIdx)}`
    : `${embedHead}\n${html}`;
  const inlineCfg = escapeInlineJson({ consoleOrigin, nonce });
  const inlineScripts = `<script data-launchpad-mgmt-inline-cfg="1">window.__LP_MGMT_INLINE_CFG__=${inlineCfg};</script>`
    + '<script src="./__editor__/management-inline-editor.js" data-launchpad-mgmt-inline-js="1"></script>';
  const withPicker = injectBoardPickerIntoHtml(withHead, consoleOrigin, nonce);
  const bodyIdx = withPicker.lastIndexOf('</body>');
  if (bodyIdx >= 0) {
    return `${withPicker.slice(0, bodyIdx)}${inlineScripts}${withPicker.slice(bodyIdx)}`;
  }
  return `${withPicker}\n${inlineScripts}`;
}

export interface ServeEditorPreviewOptions {
  kind: EditorPreviewMode;
  token: string;
  repoKey?: string;
  subpath?: string;
  boardRedactorForRepo: (store: Store, repositoryId: string) => Redactor;
  regularFileExists: (target: string) => Promise<boolean>;
  boardDirectory?: string;
}

/**
 * Serves token-authenticated static assets for the visual board editor preview iframe:
 * - `independent_origin`: `/boards/<owner>/<repo>/editor-preview/<token>/*` on the independent board host,
 *   setting `frame-ancestors 'self' <consoleOrigin>` ONLY on this preview path.
 * - `sandbox_degraded`: `/board-preview/<token>/*` on the console host when no independent board origin is configured,
 *   enforcing opaque-origin `Content-Security-Policy: sandbox allow-scripts; ...` (never `allow-same-origin`).
 */
export async function serveEditorPreviewAsset(
  store: Store,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  opts: ServeEditorPreviewOptions,
): Promise<boolean> {
  if (!['GET', 'HEAD'].includes(req.method || '')) return fail(404, 'not_found');
  const session = getEditorPreviewSession(opts.token);
  if (!session) return fail(404, 'not_found');
  if (session.mode !== opts.kind) return fail(404, 'not_found');

  const liveBoardOrigin = independentBoardOrigin(store);
  if (opts.kind === 'independent_origin') {
    if (!liveBoardOrigin) return fail(404, 'not_found');
    if (!opts.repoKey || opts.repoKey.toLowerCase() !== session.fullName.toLowerCase()) {
      return fail(404, 'not_found');
    }
  } else {
    // Fail-closed: if an independent board origin was configured after minting, refuse degraded serving.
    if (liveBoardOrigin) return fail(404, 'not_found');
  }

  // Verify the extension still exists for custom-tab sessions (if deleted, immediately stop serving previews).
  if (session.source !== 'builtin') {
    const extRow = await getBoardExtensionRow(store, session.repositoryId, session.slug);
    if (!extRow) {
      previewSessions.delete(session.token);
      return fail(404, 'not_found');
    }
  }

  // Ensure trailing slash on preview root so relative assets (./app.js, ../../data/snapshot.json) resolve properly.
  if (opts.subpath === undefined) {
    const baseLocation = opts.kind === 'independent_origin'
      ? `/boards/${session.fullName.toLowerCase()}/editor-preview/${session.token}/${url.search}`
      : `/board-preview/${session.token}/${url.search}`;
    res.writeHead(308, { Location: baseLocation, 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }

  let decodedSub: string;
  try {
    decodedSub = decodeURIComponent(opts.subpath);
  } catch {
    return fail(404, 'not_found');
  }
  if (/[\x00-\x1f\\]/.test(decodedSub)) return fail(404, 'not_found');

  const trailingSlash = decodedSub.endsWith('/');
  const cleanSub = trailingSlash ? decodedSub.slice(0, -1) : decodedSub;
  const segments = cleanSub ? cleanSub.split('/') : [];
  if (segments.some(p => !p || p === '.' || p === '..' || p.startsWith('.'))) {
    return fail(404, 'not_found');
  }

  const csp = opts.kind === 'independent_origin'
    ? `default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; worker-src 'self' blob:; img-src 'self' https: data: blob:; font-src 'self' data:; connect-src 'self' https:; object-src 'none'; frame-src 'self'; frame-ancestors 'self' ${session.consoleOrigin}; base-uri 'self'`
    : (() => {
        const previewBase = `${session.consoleOrigin}/board-preview/${session.token}/`;
        return `sandbox allow-scripts; default-src ${previewBase}; style-src ${previewBase} 'unsafe-inline'; script-src ${previewBase} 'unsafe-inline' 'wasm-unsafe-eval'; img-src ${previewBase} https: data: blob:; font-src ${previewBase} data:; connect-src ${previewBase}; object-src 'none'; frame-ancestors 'self'; base-uri ${previewBase}`;
      })();

  let resolvedFile: string | null = null;
  let responseStatus = 200;
  let isBuiltinStaticAsset = false;
  let isBuiltinManifest = false;
  let skipPickerInjection = false;

  if (session.source === 'builtin') {
    const asset = cleanSub || 'index.html';
    const reportAssetMatch = /^data\/report-assets\/([^/]+)$/.exec(asset);
    if (reportAssetMatch) {
      if (!opts.boardDirectory) return fail(404, 'not_found');
      const redactor = opts.boardRedactorForRepo(store, session.repositoryId);
      const loaded = await readBoardReportAsset(
        opts.boardDirectory,
        session.repositoryId,
        reportAssetMatch[1]!,
        [...redactor.values],
      );
      if (!loaded) return fail(404, 'not_found');
      res.writeHead(200, {
        'Content-Type': loaded.mime,
        'Content-Security-Policy': "default-src 'none'",
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'X-Robots-Tag': 'noindex, nofollow',
        'Content-Length': String(loaded.bytes.length),
        ...(opts.kind === 'sandbox_degraded' ? { 'Access-Control-Allow-Origin': '*' } : {}),
      });
      res.end(req.method === 'HEAD' ? undefined : loaded.bytes);
      return true;
    }
    if (asset === 'data/report.json') {
      const requestedPeriod = url.searchParams.get('period')?.trim() || null;
      const payload = await buildPublicBoardReportPayload(
        store,
        session.repositoryId,
        session.fullName,
        session.activePath,
        requestedPeriod,
      );
      const redactor = opts.boardRedactorForRepo(store, session.repositoryId);
      const safe = publicContent(payload, redactor);
      const outBuf = Buffer.from(JSON.stringify(safe), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Security-Policy': csp,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'X-Robots-Tag': 'noindex, nofollow',
        'Content-Length': String(outBuf.length),
        ...(opts.kind === 'sandbox_degraded' ? { 'Access-Control-Allow-Origin': '*' } : {}),
      });
      res.end(req.method === 'HEAD' ? undefined : outBuf);
      return true;
    }
    if (asset === 'data/delivery-health.json') {
      const window = parseDeliveryWindow(url.searchParams.get('window'), '7d');
      const [snapshot, weeklyTrend] = await Promise.all([
        getRepositoryDeliverySnapshot(store, session.repositoryId, { window }),
        getRepositoryDeliveryTimeseries(store, session.repositoryId, { window: '180d' }),
      ]);
      const redactor = opts.boardRedactorForRepo(store, session.repositoryId);
      const safe = publicContent(
        sanitizeDeliverySnapshotForPublicBoard(snapshot, weeklyTrend),
        redactor,
      );
      const outBuf = Buffer.from(JSON.stringify(safe), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Security-Policy': csp,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'X-Robots-Tag': 'noindex, nofollow',
        'Content-Length': String(outBuf.length),
        ...(opts.kind === 'sandbox_degraded' ? { 'Access-Control-Allow-Origin': '*' } : {}),
      });
      res.end(req.method === 'HEAD' ? undefined : outBuf);
      return true;
    }
    if (asset === '__editor__/management-inline-editor.js' || asset === '__editor__/management-inline-editor.css') {
      const editorFile = asset.slice('__editor__/'.length);
      const candidate = resolve('public-board/single-repo/editor', editorFile);
      if (await opts.regularFileExists(candidate)) {
        resolvedFile = candidate;
        isBuiltinStaticAsset = true;
      }
    } else if (/^[a-z0-9-]+\.(html|css|js)$/.test(asset)) {
      const candidate = resolve('public-board/single-repo/static', asset);
      if (await opts.regularFileExists(candidate)) {
        resolvedFile = candidate;
        isBuiltinStaticAsset = true;
      }
    } else if (opts.kind === 'independent_origin' && /^report-archives(?:\/|$)/.test(decodedSub)) {
      if (!opts.boardDirectory) return fail(404, 'not_found');
      const archiveMatch = /^report-archives\/([^/]+)\/apps\/([a-z0-9][a-z0-9-]{0,31})(?:\/(.*))?$/.exec(decodedSub);
      if (!archiveMatch || RESERVED_SLUGS.has(archiveMatch[2]!)) return fail(404, 'not_found');
      const archivePeriodKey = archiveMatch[1]!;
      const archiveSlug = archiveMatch[2]!;
      if (archiveMatch[3] === undefined) {
        const baseLoc = `/boards/${session.fullName.toLowerCase()}/editor-preview/${session.token}/report-archives/${encodeURIComponent(archivePeriodKey)}/apps/${archiveSlug}/${url.search}`;
        res.writeHead(308, { Location: baseLoc, 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }
      const [periodRow] = await store.pg.sql`
        SELECT archive_snapshot_json FROM public_board_reports
         WHERE repository_id=${session.repositoryId} AND period_key=${archivePeriodKey}
         LIMIT 1`;
      let archivedRec: { slug?: string; routing_mode?: string; status?: string } | undefined;
      if (periodRow && typeof periodRow.archive_snapshot_json === 'string' && periodRow.archive_snapshot_json) {
        try {
          const parsedSnap = JSON.parse(periodRow.archive_snapshot_json) as { archived_widgets?: Array<{ slug?: string; routing_mode?: string; status?: string }> };
          archivedRec = parsedSnap.archived_widgets?.find(w => w?.slug === archiveSlug && w?.status === 'archived');
        } catch { archivedRec = undefined; }
      }
      if (!archivedRec) return fail(404, 'not_found');
      const routingMode: 'static' | 'spa' = archivedRec.routing_mode === 'spa' ? 'spa' : 'static';
      const resolved = await resolveArchivedWidgetFile({
        boardDirectory: opts.boardDirectory,
        repositoryId: session.repositoryId,
        periodKey: archivePeriodKey,
        slug: archiveSlug,
        rawSubpath: archiveMatch[3],
        routingMode,
      });
      if (resolved.kind === 'redirect_dir') {
        const safeLoc = `${url.pathname}/${url.search}`;
        if (/[\r\n]/.test(safeLoc)) return fail(404, 'not_found');
        res.writeHead(308, { Location: safeLoc, 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }
      if (resolved.kind === 'not_found') return fail(404, 'not_found');
      resolvedFile = resolved.filePath;
      responseStatus = resolved.status;
      skipPickerInjection = true;
    } else if (opts.kind === 'independent_origin' && /^apps(?:\/|$)/.test(decodedSub)) {
      const appMatch = /^apps\/([a-z0-9][a-z0-9-]{0,31})(?:\/(.*))?$/.exec(decodedSub);
      if (!appMatch || RESERVED_SLUGS.has(appMatch[1]!)) return fail(404, 'not_found');
      const appSlug = appMatch[1]!;
      const extRow = await getBoardExtensionRow(store, session.repositoryId, appSlug);
      if (!extRow || Number(extRow.enabled) !== 1) return fail(404, 'not_found');
      if (appMatch[2] === undefined) {
        const baseLoc = `/boards/${session.fullName.toLowerCase()}/editor-preview/${session.token}/apps/${appSlug}/${url.search}`;
        res.writeHead(308, { Location: baseLoc, 'Cache-Control': 'no-store' });
        res.end();
        return true;
      }
      if (!session.activePath) return fail(404, 'not_found');
      const appRoot = join(session.activePath, 'board/apps', appSlug);
      const routingMode = String(extRow.routing_mode) === 'spa' ? 'spa' : 'static';
      const rawSub = appMatch[2];
      const subTrail = rawSub.endsWith('/');
      const subClean = subTrail ? rawSub.slice(0, -1) : rawSub;
      const subSegs = subClean ? subClean.split('/') : [];
      if (subSegs.some(p => !p || p === '.' || p === '..' || p.startsWith('.'))) return fail(404, 'not_found');
      if (!subClean || subTrail) {
        const indexCandidate = join(appRoot, ...subSegs, 'index.html');
        if (await opts.regularFileExists(indexCandidate)) resolvedFile = indexCandidate;
      } else {
        const candidate = join(appRoot, ...subSegs);
        const info = await stat(candidate).catch(() => null);
        if (info?.isDirectory()) {
          const safeLoc = `${url.pathname}/${url.search}`;
          if (/[\r\n]/.test(safeLoc)) return fail(404, 'not_found');
          res.writeHead(308, { Location: safeLoc, 'Cache-Control': 'no-store' });
          res.end();
          return true;
        }
        if (info?.isFile()) {
          if (!ALLOWED_APP_OUTPUT_EXTENSIONS.has(extname(candidate).toLowerCase())) return fail(404, 'not_found');
          resolvedFile = candidate;
        }
      }
      if (!resolvedFile) {
        const lastSeg = subSegs.length ? subSegs[subSegs.length - 1]! : '';
        const hasFileExt = !subTrail && Boolean(extname(lastSeg));
        if (routingMode === 'spa' && !hasFileExt) {
          const rootIndex = join(appRoot, 'index.html');
          if (await opts.regularFileExists(rootIndex)) resolvedFile = rootIndex;
        } else if (routingMode === 'static') {
          const custom404 = join(appRoot, '404.html');
          if (await opts.regularFileExists(custom404)) {
            resolvedFile = custom404;
            responseStatus = 404;
          }
        }
      }
      skipPickerInjection = true;
    } else if (/^data\//.test(asset) && !asset.startsWith('data/ext/')) {
      const extLower = extname(asset).toLowerCase();
      if (extLower === '.gz' || ACTIVE_WEB_CONTENT_EXTENSIONS.has(extLower)) return fail(404, 'not_found');
      if (!session.activePath) return fail(404, 'not_found');
      const candidate = join(session.activePath, 'board', asset);
      if (await opts.regularFileExists(candidate)) {
        resolvedFile = candidate;
        isBuiltinManifest = asset === 'data/manifest.json';
      }
    } else {
      return fail(404, 'not_found');
    }
  } else {
    if (!cleanSub || trailingSlash) {
      const indexCandidate = join(session.rootDir, ...segments, 'index.html');
      if (await opts.regularFileExists(indexCandidate)) {
        resolvedFile = indexCandidate;
      }
    } else {
      const candidate = join(session.rootDir, ...segments);
      const info = await stat(candidate).catch(() => null);
      if (info?.isDirectory()) {
        const safeLoc = `${url.pathname}/${url.search}`;
        if (/[\r\n]/.test(safeLoc)) return fail(404, 'not_found');
        res.writeHead(308, { Location: safeLoc, 'Cache-Control': 'no-store' });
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
      if (session.routingMode === 'spa' && !hasFileExt) {
        const rootIndex = join(session.rootDir, 'index.html');
        if (await opts.regularFileExists(rootIndex)) {
          resolvedFile = rootIndex;
        }
      } else if (session.routingMode === 'static') {
        const custom404 = join(session.rootDir, '404.html');
        if (await opts.regularFileExists(custom404)) {
          resolvedFile = custom404;
          responseStatus = 404;
        }
      }
    }
  }

  if (!resolvedFile) return fail(404, 'not_found');

  let bytes: Buffer;
  try {
    bytes = await readFile(resolvedFile);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return fail(404, 'not_found');
    throw err;
  }

  const fileExt = extname(resolvedFile).toLowerCase();
  const redactor = opts.boardRedactorForRepo(store, session.repositoryId);
  let outBuf: Buffer;

  if (fileExt === '.json') {
    try {
      const parsed = publicContent(JSON.parse(bytes.toString('utf8')), redactor);
      if (isBuiltinManifest && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        (parsed as Record<string, unknown>).independent_origin = Boolean(liveBoardOrigin);
        (parsed as Record<string, unknown>).extensions = [];
      }
      outBuf = Buffer.from(JSON.stringify(parsed), 'utf8');
    } catch {
      outBuf = Buffer.from(publicText(bytes.toString('utf8'), redactor), 'utf8');
    }
  } else if (isBuiltinStaticAsset) {
    const text = bytes.toString('utf8');
    const finalHtml = fileExt === '.html' || fileExt === '.htm'
      ? injectBuiltinEditorEmbedIntoHtml(text, session.consoleOrigin, session.nonce)
      : text;
    outBuf = Buffer.from(finalHtml, 'utf8');
  } else if (PREVIEW_REDACT_TEXT_EXTS.has(fileExt)) {
    const cleaned = publicText(bytes.toString('utf8'), redactor);
    const finalHtml = !skipPickerInjection && (fileExt === '.html' || fileExt === '.htm')
      ? injectBoardPickerIntoHtml(cleaned, session.consoleOrigin, session.nonce)
      : cleaned;
    outBuf = Buffer.from(finalHtml, 'utf8');
  } else {
    if (scanPublicBoardBuffer(bytes, resolvedFile, [...redactor.values])) {
      return fail(404, 'not_found');
    }
    outBuf = bytes;
  }

  const headers: Record<string, string> = {
    'Content-Type': MIME_TYPES[fileExt] || 'application/octet-stream',
    'Content-Security-Policy': csp,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
    'Content-Length': String(outBuf.length),
    ...(opts.kind === 'sandbox_degraded' ? { 'Access-Control-Allow-Origin': '*' } : {}),
  };

  res.writeHead(responseStatus, headers);
  res.end(req.method === 'HEAD' ? undefined : outBuf);
  return true;
}

export type EditorPreviewJson = Json;
