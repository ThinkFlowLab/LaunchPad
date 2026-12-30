import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Store } from '../storage/database.js';
import { digest } from '../core/security.js';
import {
  anonymousBucket,
  backgroundQuotaBlockedUntil,
  blockedUntil,
  clearSecondaryStrikes,
  observe,
  refused,
  type Bucket,
} from './rate-limits.js';
import {
  classifyGithubRequest,
  GithubPacerBlockedError,
  GithubPacerDeferredError,
  inspectGraphqlDocument,
  storeGithubPacer,
  type GithubPacingConfig,
  type GithubRequestSpec,
} from './pacer.js';

export const DEFAULT_GITHUB_API_URL = 'https://api.github.com';
export const DEFAULT_GITHUB_API_VERSION = '2022-11-28';
export const DEFAULT_GITHUB_ACCEPT = 'application/vnd.github+json';
export const DEFAULT_GITHUB_USER_AGENT = 'launchpad-github-gateway';

export const GITHUB_PROXY_GRANT_RE = /^rgh_[A-Za-z0-9_-]{32,128}$/;

const MAX_PROXY_REQUEST_BYTES = 1024 * 1024;
const MAX_PROXY_RESPONSE_BYTES = 48 * 1024 * 1024;
const PROXY_FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'etag',
  'last-modified',
  'cache-control',
  'vary',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-used',
  'x-ratelimit-reset',
  'x-ratelimit-resource',
  'retry-after',
  'x-github-request-id',
  'x-accepted-oauth-scopes',
  'x-oauth-scopes',
];

export type GithubRequestPriority = 'interactive' | 'background';

export class GithubGatewayNetworkError extends Error {
  constructor(
    readonly causeError: unknown,
    readonly timeoutMs: number,
    readonly method: string,
    readonly path: string,
  ) {
    super(`GitHub gateway network failure on ${method} ${path}`);
    this.name = 'GithubGatewayNetworkError';
    (this as any).cause = causeError;
  }
}

export interface GithubGatewayRequestOptions {
  apiUrl?: string;
  method: string;
  path: string;
  token?: string;
  bucket?: Bucket;
  body?: unknown | (() => unknown);
  rawBody?: Buffer;
  headers?: Record<string, string>;
  redirect?: 'error' | 'manual';
  timeoutMs?: number;
  guard?: () => Promise<void>;
  /** The publication fence, run once the request leaves the queue and right before a write is sent. */
  beforeWrite?: () => void | Promise<void>;
  fetcher?: typeof fetch;
  priority?: GithubRequestPriority;
  clearStrikes?: boolean;
  checkBlocked?: boolean;
  observeRateLimit?: boolean;
  recordRefusal?: boolean;
  pacingConfig?: GithubPacingConfig;
}

export interface GithubRateLimitRefusal {
  until: number;
  reported: boolean;
}

export interface GithubGatewayResult {
  response: Response;
  spec: GithubRequestSpec;
  bucket: Bucket;
  rateLimited: GithubRateLimitRefusal | null;
}

// Installation tokens this process revoked, by digest (never the value) and for two hours, so that GitHub refusing one
// can be told apart from a token the bot itself revoked while something still held it (#711). Bounded by TTL + LRU cap.
const TOKEN_REVOCATION_TTL_MS = 2 * 3600_000;
const DEFAULT_MAX_TOKEN_REVOCATIONS = 10_000;
let maxTokenRevocations = DEFAULT_MAX_TOKEN_REVOCATIONS;
const revocations = new Map<string, { at: number; by: string }>();

function pruneTokenRevocations(now = Date.now()): void {
  for (const [key, value] of revocations) {
    if (now - value.at < TOKEN_REVOCATION_TTL_MS) break;
    revocations.delete(key);
  }
  while (revocations.size > maxTokenRevocations) {
    const oldest = revocations.keys().next().value;
    if (oldest === undefined) break;
    revocations.delete(oldest);
  }
}

export function revokedByBot(token: string, now = Date.now()): { at: number; by: string } | undefined {
  const key = digest(token);
  const entry = revocations.get(key);
  if (!entry) return undefined;
  if (now - entry.at >= TOKEN_REVOCATION_TTL_MS) {
    revocations.delete(key);
    return undefined;
  }
  return entry;
}

function recordTokenRevocation(token: string, by: string, now = Date.now()): void {
  const key = digest(token);
  revocations.delete(key);
  revocations.set(key, { at: now, by });
  pruneTokenRevocations(now);
}

/** Diagnostic and test helpers for the bounded token-revocation cache. */
export function getTokenRevocationsSizeForTest(now = Date.now()): number {
  pruneTokenRevocations(now);
  return revocations.size;
}

export function setTokenRevocationsLimitForTest(limit: number | null): void {
  maxTokenRevocations = limit === null ? DEFAULT_MAX_TOKEN_REVOCATIONS : Math.max(1, Math.floor(limit));
  pruneTokenRevocations();
}

export function clearTokenRevocationsForTest(): void {
  revocations.clear();
}

export function recordTokenRevocationForTest(token: string, by: string, now = Date.now()): void {
  recordTokenRevocation(token, by, now);
}

/** Validates and resolves a GitHub API path against `apiUrl`, refusing cross-origin or control-char injection. */
export function resolveGithubApiTarget(apiUrl: string, path: string): { baseOrigin: string; url: string; cleanPath: string } {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[\\\r\n\0]/.test(path)) {
    throw new Error('invalid_github_api_path');
  }
  const base = (apiUrl || DEFAULT_GITHUB_API_URL).replace(/\/+$/, '');
  const baseUrl = new URL(base);
  const full = new URL(base + path);
  if (full.origin !== baseUrl.origin) {
    throw new Error('github_api_origin_mismatch');
  }
  return {
    baseOrigin: baseUrl.origin,
    url: base + path,
    cleanPath: path.split('?')[0] || '/',
  };
}

function isRateLimitBodyText(text: string): boolean {
  return /rate[\s_-]*limit|abuse[\s_-]*(?:detection|detected)/i.test(text);
}

async function detectRateLimitedResponse(response: Response): Promise<boolean> {
  if (response.status !== 403 && response.status !== 429) return false;
  if (response.headers.get('retry-after') !== null || response.headers.get('x-ratelimit-remaining') === '0') {
    return true;
  }
  const text = await response.clone().text().catch(() => '');
  return isRateLimitBodyText(text);
}

/**
 * Unified GitHub interaction gateway and quota pool coordinator.
 *
 * All control-plane GitHub REST/GraphQL calls, installation syncs, permission cache syncs, onboarding lookups,
 * integration checks, OAuth `/user` verifications, token revocations, built-in public-board collectors, and
 * custom board container builds route through one store-scoped `GithubGateway` so every request shares the same
 * per-bucket & platform-wide pacing queues, primary/secondary rate-limit fences, background low-quota reserve,
 * and Console observability timeline.
 */
export class GithubGateway {
  constructor(readonly store?: Store | null) {}

  /** Executes one GitHub API request through the unified quota pool, pacer, and rate-limit observer. */
  async request(options: GithubGatewayRequestOptions): Promise<GithubGatewayResult> {
    const method = String(options.method || 'GET').toUpperCase();
    const apiUrl = (options.apiUrl || DEFAULT_GITHUB_API_URL).replace(/\/+$/, '');
    const { url, cleanPath } = resolveGithubApiTarget(apiUrl, options.path);
    const bucket = options.bucket ?? anonymousBucket();
    const timeoutMs = options.timeoutMs ?? 30_000;
    const priority: GithubRequestPriority = options.priority ?? 'interactive';
    const fetcher = options.fetcher ?? fetch;

    let bodyForClassify: unknown;
    if (options.rawBody !== undefined) {
      if (cleanPath === '/graphql') {
        try {
          bodyForClassify = JSON.parse(options.rawBody.toString('utf8'));
        } catch {
          bodyForClassify = undefined;
        }
      }
    } else if (typeof options.body !== 'function') {
      bodyForClassify = options.body;
    }

    const spec = classifyGithubRequest(method, options.path, bodyForClassify);
    const shouldCheckBlocked = options.checkBlocked !== false && Boolean(this.store) && (spec.points > 0 || cleanPath !== '/rate_limit');
    const checkBlocked = shouldCheckBlocked
      ? () => (
          priority === 'background'
            ? backgroundQuotaBlockedUntil(this.store!, bucket, Date.now(), spec.resource)
            : blockedUntil(this.store!, bucket, Date.now(), spec.resource)
        )
      : undefined;

    const runFetch = async (): Promise<Response> => {
      if (method !== 'GET' && method !== 'HEAD') {
        await options.beforeWrite?.();
      }
      const headers: Record<string, string> = {
        Accept: DEFAULT_GITHUB_ACCEPT,
        'X-GitHub-Api-Version': DEFAULT_GITHUB_API_VERSION,
        'User-Agent': DEFAULT_GITHUB_USER_AGENT,
      };
      if (options.headers) {
        for (const [key, value] of Object.entries(options.headers)) {
          if (value === undefined) continue;
          // Preserve canonical casing for Accept / Content-Type / Authorization if provided in any case.
          const lower = key.toLowerCase();
          if (lower === 'accept') delete headers.Accept;
          else if (lower === 'x-github-api-version') delete headers['X-GitHub-Api-Version'];
          else if (lower === 'user-agent') delete headers['User-Agent'];
          else if (lower === 'authorization') delete headers.Authorization;
          headers[key] = value;
        }
      }
      if (options.token) {
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === 'authorization') delete headers[key];
        }
        headers.Authorization = 'Bearer ' + options.token;
      }

      let payload: BodyInit | undefined;
      if (options.rawBody !== undefined) {
        payload = new Uint8Array(options.rawBody);
        if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type') && options.rawBody.length > 0) {
          headers['Content-Type'] = 'application/json';
        }
      } else if (options.body !== undefined) {
        const outgoing = typeof options.body === 'function' ? (options.body as () => unknown)() : options.body;
        if (outgoing !== undefined) {
          payload = JSON.stringify(outgoing);
          if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
            headers['Content-Type'] = 'application/json';
          }
        }
      }

      try {
        return await fetcher(url, {
          method,
          redirect: options.redirect ?? 'error',
          signal: AbortSignal.timeout(timeoutMs),
          headers,
          ...(payload === undefined ? {} : { body: payload }),
        });
      } catch (error) {
        throw new GithubGatewayNetworkError(error, timeoutMs, method, options.path);
      }
    };

    const response = await storeGithubPacer(this.store).run(bucket, spec, runFetch, {
      guard: options.guard,
      checkBlocked,
      config: options.pacingConfig,
    });

    if (this.store && options.observeRateLimit !== false) {
      const clearStrikes = options.clearStrikes ?? (cleanPath !== '/graphql');
      await observe(this.store, bucket, response.headers, response.status, clearStrikes);
    }

    let rateLimited: GithubRateLimitRefusal | null = null;
    if (options.recordRefusal !== false && (response.status === 403 || response.status === 429)) {
      if (await detectRateLimitedResponse(response)) {
        if (this.store) {
          rateLimited = await refused(this.store, bucket, response.headers, Date.now(), spec.resource);
        } else {
          rateLimited = { until: Date.now() + 60_000, reported: false };
        }
      }
    }

    return { response, spec, bucket, rateLimited };
  }

  /** Serializes an out-of-band GitHub operation (such as HTTPS git push) inside the same unified quota pool. */
  async paceOperation<T>(
    bucket: Bucket | undefined,
    spec: GithubRequestSpec,
    work: () => Promise<T>,
    options: { guard?: () => Promise<void>; priority?: GithubRequestPriority; config?: GithubPacingConfig } = {},
  ): Promise<T> {
    const effectiveBucket = bucket ?? anonymousBucket();
    const priority = options.priority ?? 'interactive';
    return storeGithubPacer(this.store).run(effectiveBucket, spec, work, {
      guard: options.guard,
      checkBlocked: this.store
        ? () => (
            priority === 'background'
              ? backgroundQuotaBlockedUntil(this.store!, effectiveBucket, Date.now(), spec.resource)
              : blockedUntil(this.store!, effectiveBucket, Date.now(), spec.resource)
          )
        : undefined,
      config: options.config,
    });
  }

  /** Revokes a GitHub App installation token through the unified gateway (0 points, never blocked by quota). */
  async revokeToken(
    apiUrl: string,
    token: string,
    options: { by?: string; bucket?: Bucket; fetcher?: typeof fetch } = {},
  ): Promise<boolean> {
    recordTokenRevocation(token, options.by ?? 'control_plane');
    const { response } = await this.request({
      apiUrl,
      method: 'DELETE',
      path: '/installation/token',
      token,
      bucket: options.bucket,
      timeoutMs: 10_000,
      checkBlocked: false,
      observeRateLimit: false,
      recordRefusal: false,
      fetcher: options.fetcher,
    });
    await response.body?.cancel().catch(() => {});
    return [204, 401].includes(response.status);
  }
}

const storeGateways = new WeakMap<Store, GithubGateway>();
const fallbackGateway = new GithubGateway(null);

/** Returns the process-wide unified GitHub gateway scoped to a `Store` instance. */
export function storeGithubGateway(store?: Store | null): GithubGateway {
  if (!store) return fallbackGateway;
  let gateway = storeGateways.get(store);
  if (!gateway) {
    gateway = new GithubGateway(store);
    storeGateways.set(store, gateway);
  }
  return gateway;
}

/** Backwards-compatible helper that revokes an installation token through the unified gateway. */
export async function revokeInstallationToken(
  apiUrl: string,
  token: string,
  by = 'control_plane',
  store?: Store | null,
): Promise<boolean> {
  return storeGithubGateway(store).revokeToken(apiUrl, token, { by });
}

// ---------------------------------------------------------------------------
// Unified Paced GitHub HTTP Proxy (loopback subprocess proxy + container UDS)
// ---------------------------------------------------------------------------

export interface GithubProxyTargetPolicy {
  readOnly?: boolean;
  allowedRepoFullName?: string | null;
  allowedRepoId?: string | null;
  /**
   * Whether read-only `POST /graphql` is permitted (defaults to `true` for callers holding a single-repository
   * GitHub App installation token). Callers backed by user-level / `bot_account` tokens MUST set `false` (fail-closed).
   */
  allowGraphql?: boolean;
  /**
   * When `true` and `allowedRepoFullName` is set, every root GraphQL selection must target either
   * `repository(owner, name)` for `allowedRepoFullName` or `search(query)` scoped strictly to `repo:<allowedRepoFullName>`.
   */
  strictGraphqlRepoScope?: boolean;
  /**
   * Whether auxiliary non-repository endpoints (`/rate_limit`, `/users/<login>`) are permitted alongside
   * single-repository REST, scoped `/search/*`, and `/graphql`. Defaults to `true` for HTTP proxy compatibility.
   */
  allowAuxiliaryPaths?: boolean;
}

export type GithubProxyTargetResult =
  | { ok: true; cleanPath: string }
  | { ok: false; status: number; error: string; message: string };

export interface GithubProxyPolicy extends GithubProxyTargetPolicy {
  store?: Store | null;
  apiUrl: string;
  token: string;
  bucket?: Bucket;
  priority?: GithubRequestPriority;
  pacingConfig?: GithubPacingConfig;
  fetcher?: typeof fetch;
  isLive?: () => boolean;
  onRateLimit?: (until: number) => void;
}

function hasUnsafePathSegments(pathname: string): boolean {
  for (const part of pathname.split('/')) {
    if (!part) continue;
    let decoded = part;
    if (decoded === '.' || decoded === '..' || /[\\\x00-\x1f\x7f]/.test(decoded)) return true;
    for (let i = 0; i < 3; i++) {
      let next: string;
      if (i === 0) {
        try {
          next = decodeURIComponent(decoded);
        } catch {
          return true;
        }
      } else {
        // After pass 0 validates wire percent-encoding, decode only valid percent-encoded
        // sequences so legitimate literal `%` characters (e.g. `100%25.md` -> `100%.md`)
        // remain allowed while double-encoded traversal (`%252e%252e`, `%252f`, `%255c`) is still caught.
        next = decoded.replace(/(?:%[0-9a-fA-F]{2})+/g, seq => {
          try {
            return decodeURIComponent(seq);
          } catch {
            return seq;
          }
        });
      }
      if (next === decoded) break;
      decoded = next;
      if (decoded === '.' || decoded === '..' || decoded.includes('/') || /[\\\x00-\x1f\x7f]/.test(decoded)) {
        return true;
      }
    }
  }
  return false;
}

const SCOPED_SEARCH_PATHS = new Set(['/search/issues', '/search/code', '/search/commits']);

/**
 * Validates that a GitHub search query string `q` is strictly conjoined with `repo:<allowedFullLower>` at
 * top-level (unquoted, outside parentheses) with no competing `repo:`/`org:`/`user:`/`owner:` qualifiers or top-level `OR`.
 */
export function validateScopedSearchQuery(q: string, allowedRepoFullName: string): boolean {
  if (typeof q !== 'string' || !q.trim()) return false;
  const allowedFullLower = allowedRepoFullName.trim().toLowerCase();
  if (!allowedFullLower || !allowedFullLower.includes('/')) return false;

  let i = 0;
  const len = q.length;
  let parenDepth = 0;
  let hasAllowedRepo = false;

  while (i < len) {
    const ch = q[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"') {
      i++;
      let closed = false;
      while (i < len) {
        if (q[i] === '\\') {
          i += 2;
          continue;
        }
        if (q[i] === '"') {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return false;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ')') {
      parenDepth--;
      if (parenDepth < 0) return false;
      i++;
      continue;
    }
    const start = i;
    while (i < len && !/[\s()"]/.test(q[i]!)) i++;
    const token = q.slice(start, i);
    const lower = token.toLowerCase();

    if (/^[+-]?repo:/i.test(token)) {
      if (parenDepth !== 0 || lower !== `repo:${allowedFullLower}`) {
        return false;
      }
      hasAllowedRepo = true;
      continue;
    }
    if (/^[+-]?(?:org|user|owner):/i.test(token)) {
      return false;
    }
    if (token === 'OR' && parenDepth === 0) {
      return false;
    }
  }

  return parenDepth === 0 && hasAllowedRepo;
}

interface GraphqlToken {
  type: 'name' | 'string' | 'punct';
  value: string;
}

function tokenizeGraphqlQuery(query: string): GraphqlToken[] | null {
  const tokens: GraphqlToken[] = [];
  let i = 0;
  const len = query.length;
  while (i < len) {
    const ch = query[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ',' || ch === '\ufeff') {
      i++;
      continue;
    }
    if (ch === '#') {
      i++;
      while (i < len && query[i] !== '\n' && query[i] !== '\r') i++;
      continue;
    }
    if (ch === '"' && query[i + 1] === '"' && query[i + 2] === '"') {
      i += 3;
      const start = i;
      let closed = false;
      while (i < len) {
        if (query[i] === '\\' && query[i + 1] === '"' && query[i + 2] === '"' && query[i + 3] === '"') {
          i += 4;
          continue;
        }
        if (query[i] === '"' && query[i + 1] === '"' && query[i + 2] === '"') {
          const raw = query.slice(start, i).replace(/\\"""/g, '"""');
          tokens.push({ type: 'string', value: raw });
          i += 3;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return null;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i++;
      let closed = false;
      while (i < len) {
        const c = query[i]!;
        if (c === '\\') {
          i += 2;
          continue;
        }
        if (c === '\n' || c === '\r') return null;
        if (c === '"') {
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return null;
      const rawLiteral = query.slice(start, i);
      try {
        tokens.push({ type: 'string', value: String(JSON.parse(rawLiteral)) });
      } catch {
        return null;
      }
      continue;
    }
    if (ch === '.' && query[i + 1] === '.' && query[i + 2] === '.') {
      tokens.push({ type: 'punct', value: '...' });
      i += 3;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i++;
      while (i < len && /[A-Za-z0-9_]/.test(query[i]!)) i++;
      tokens.push({ type: 'name', value: query.slice(start, i) });
      continue;
    }
    if (/[-0-9]/.test(ch)) {
      const start = i;
      i++;
      while (i < len && /[0-9.eE+-]/.test(query[i]!)) i++;
      tokens.push({ type: 'punct', value: query.slice(start, i) });
      continue;
    }
    tokens.push({ type: 'punct', value: ch });
    i++;
  }
  return tokens;
}

/**
 * Enforces single-repository GraphQL root field scoping for `strictGraphqlRepoScope`:
 * every query operation may only select `repository(owner, name)` matching `allowedRepoFullName` or
 * `search(query)` passing `validateScopedSearchQuery` (plus harmless `__typename`), with zero root fragment spreads.
 */
function validateStrictGraphqlRepoScope(
  query: string,
  variables: Record<string, unknown>,
  allowedRepoFullName: string,
): boolean {
  const tokens = tokenizeGraphqlQuery(query);
  if (!tokens || tokens.length === 0) return false;
  const allowedFullLower = allowedRepoFullName.trim().toLowerCase();
  let pos = 0;

  const skipBalanced = (open: string, close: string): boolean => {
    if (tokens[pos]?.type !== 'punct' || tokens[pos]?.value !== open) return false;
    let depth = 0;
    while (pos < tokens.length) {
      const tok = tokens[pos]!;
      pos++;
      if (tok.type === 'punct' && tok.value === open) depth++;
      else if (tok.type === 'punct' && tok.value === close) {
        depth--;
        if (depth === 0) return true;
      }
    }
    return false;
  };

  const skipDirectives = (): boolean => {
    while (pos < tokens.length && tokens[pos]?.type === 'punct' && tokens[pos]?.value === '@') {
      pos++;
      if (tokens[pos]?.type !== 'name') return false;
      pos++;
      if (tokens[pos]?.type === 'punct' && tokens[pos]?.value === '(') {
        if (!skipBalanced('(', ')')) return false;
      }
    }
    return true;
  };

  const skipArgValue = (): boolean => {
    const tok = tokens[pos];
    if (!tok) return false;
    if (tok.type === 'punct' && tok.value === '{') return skipBalanced('{', '}');
    if (tok.type === 'punct' && tok.value === '[') return skipBalanced('[', ']');
    if (tok.type === 'punct' && tok.value === '$') {
      if (tokens[pos + 1]?.type !== 'name') return false;
      pos += 2;
      return true;
    }
    pos++;
    return true;
  };

  const validateRootSelectionSet = (): boolean => {
    if (tokens[pos]?.type !== 'punct' || tokens[pos]?.value !== '{') return false;
    pos++;
    let scopedFieldCount = 0;
    while (pos < tokens.length && !(tokens[pos]?.type === 'punct' && tokens[pos]?.value === '}')) {
      const tok = tokens[pos]!;
      if (tok.type === 'punct' && tok.value === '...') return false;
      if (tok.type !== 'name') return false;
      let fieldName = tok.value;
      pos++;
      if (tokens[pos]?.type === 'punct' && tokens[pos]?.value === ':') {
        pos++;
        if (tokens[pos]?.type !== 'name') return false;
        fieldName = tokens[pos]!.value;
        pos++;
      }

      const args = new Map<string, { kind: 'string'; value: string } | { kind: 'var'; name: string } | { kind: 'other' }>();
      if (tokens[pos]?.type === 'punct' && tokens[pos]?.value === '(') {
        pos++;
        while (pos < tokens.length && !(tokens[pos]?.type === 'punct' && tokens[pos]?.value === ')')) {
          if (tokens[pos]?.type !== 'name') return false;
          const argName = tokens[pos]!.value;
          pos++;
          if (args.has(argName)) return false;
          if (tokens[pos]?.type !== 'punct' || tokens[pos]?.value !== ':') return false;
          pos++;
          const valTok = tokens[pos];
          if (!valTok) return false;
          if (valTok.type === 'string') {
            args.set(argName, { kind: 'string', value: valTok.value });
            pos++;
          } else if (valTok.type === 'punct' && valTok.value === '$' && tokens[pos + 1]?.type === 'name') {
            args.set(argName, { kind: 'var', name: tokens[pos + 1]!.value });
            pos += 2;
          } else {
            if (!skipArgValue()) return false;
            args.set(argName, { kind: 'other' });
          }
        }
        if (tokens[pos]?.type !== 'punct' || tokens[pos]?.value !== ')') return false;
        pos++;
      }

      const resolveStr = (name: string): string | null => {
        const entry = args.get(name);
        if (!entry) return null;
        if (entry.kind === 'string') return entry.value;
        if (entry.kind === 'var') {
          const v = variables[entry.name];
          return typeof v === 'string' ? v : null;
        }
        return null;
      };

      if (fieldName === 'repository') {
        const owner = resolveStr('owner');
        const name = resolveStr('name');
        if (!owner || !name || `${owner}/${name}`.toLowerCase() !== allowedFullLower) {
          return false;
        }
        scopedFieldCount++;
      } else if (fieldName === 'search') {
        const q = resolveStr('query');
        if (!q || !validateScopedSearchQuery(q, allowedRepoFullName)) {
          return false;
        }
        scopedFieldCount++;
      } else if (fieldName === '__typename') {
        // Allowed harmless introspection field alongside scoped fields.
      } else {
        return false;
      }

      if (!skipDirectives()) return false;
      if (tokens[pos]?.type === 'punct' && tokens[pos]?.value === '{') {
        if (!skipBalanced('{', '}')) return false;
      }
    }
    if (tokens[pos]?.type !== 'punct' || tokens[pos]?.value !== '}') return false;
    pos++;
    return scopedFieldCount > 0;
  };

  let queryCount = 0;
  while (pos < tokens.length) {
    const tok = tokens[pos]!;
    if (tok.type === 'punct' && tok.value === '{') {
      if (!validateRootSelectionSet()) return false;
      queryCount++;
      continue;
    }
    if (tok.type === 'name' && tok.value === 'query') {
      pos++;
      if (tokens[pos]?.type === 'name') pos++;
      if (tokens[pos]?.type === 'punct' && tokens[pos]?.value === '(') {
        if (!skipBalanced('(', ')')) return false;
      }
      if (!skipDirectives()) return false;
      if (!validateRootSelectionSet()) return false;
      queryCount++;
      continue;
    }
    if (tok.type === 'name' && tok.value === 'fragment') {
      pos++;
      while (pos < tokens.length && !(tokens[pos]?.type === 'punct' && tokens[pos]?.value === '{')) {
        pos++;
      }
      if (!skipBalanced('{', '}')) return false;
      continue;
    }
    return false;
  }

  return queryCount > 0;
}

/**
 * Shared single-source-of-truth read-only / repository-scoped GitHub API target validator.
 * Used by both `openGithubApiProxy` / `GithubProxyAccess` and deterministic automation script host (`src/triggers/script-host.ts`).
 */
export function validateProxyTarget(
  method: string,
  rawPath: string,
  rawBody: Buffer | string | Record<string, unknown> | null | undefined,
  policy: GithubProxyTargetPolicy,
): GithubProxyTargetResult {
  if (!rawPath || !rawPath.startsWith('/') || rawPath.startsWith('//') || /[\\\r\n\x00-\x1f\x7f]/.test(rawPath)) {
    return { ok: false, status: 400, error: 'github_proxy_invalid_path', message: 'Invalid GitHub API request path.' };
  }
  const rawPathname = rawPath.split('?')[0] ?? '';
  if (rawPathname.includes('#') || hasUnsafePathSegments(rawPathname)) {
    return { ok: false, status: 400, error: 'github_proxy_invalid_path', message: 'Unsafe GitHub API path segments.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawPath, 'https://api.github.invalid');
  } catch {
    return { ok: false, status: 400, error: 'github_proxy_invalid_path', message: 'Malformed GitHub API request path.' };
  }
  if (parsed.origin !== 'https://api.github.invalid' || parsed.hash || hasUnsafePathSegments(parsed.pathname)) {
    return { ok: false, status: 400, error: 'github_proxy_invalid_path', message: 'Unsafe GitHub API path segments.' };
  }

  const cleanPath = parsed.pathname;
  const upper = method.toUpperCase();
  const readOnly = policy.readOnly !== false;
  let parsedGraphqlBody: { query: string; variables: Record<string, unknown> } | null = null;

  if (cleanPath === '/graphql' && policy.allowGraphql === false) {
    return {
      ok: false,
      status: 403,
      error: 'github_proxy_graphql_forbidden',
      message: 'Read-only GraphQL is disabled for this token type (requires a single-repository GitHub App installation token).',
    };
  }

  if (readOnly) {
    if (upper === 'POST') {
      if (cleanPath !== '/graphql') {
        return { ok: false, status: 403, error: 'github_proxy_write_forbidden', message: 'Read-only GitHub gateway permits POST only on /graphql.' };
      }
      let parsedBody: unknown;
      if (Buffer.isBuffer(rawBody)) {
        try {
          parsedBody = JSON.parse(rawBody.toString('utf8'));
        } catch {
          return { ok: false, status: 400, error: 'github_proxy_invalid_graphql', message: 'GraphQL request body must be valid JSON.' };
        }
      } else if (typeof rawBody === 'string') {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          return { ok: false, status: 400, error: 'github_proxy_invalid_graphql', message: 'GraphQL request body must be valid JSON.' };
        }
      } else {
        parsedBody = rawBody;
      }
      if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody) || typeof (parsedBody as any).query !== 'string' || !(parsedBody as any).query.trim()) {
        return { ok: false, status: 400, error: 'github_proxy_invalid_graphql', message: 'GraphQL request must contain a query string.' };
      }
      const rawVars = (parsedBody as any).variables;
      if (rawVars !== undefined && rawVars !== null && (typeof rawVars !== 'object' || Array.isArray(rawVars))) {
        return { ok: false, status: 400, error: 'github_proxy_invalid_graphql', message: 'GraphQL variables must be a JSON object.' };
      }
      const queryText = String((parsedBody as any).query);
      const inspected = inspectGraphqlDocument(queryText);
      const spec = classifyGithubRequest('POST', '/graphql', parsedBody);
      if (inspected.hasMutation || inspected.hasSubscription || spec.lane !== 'read') {
        return { ok: false, status: 403, error: 'github_proxy_write_forbidden', message: 'GraphQL mutations are forbidden on this read-only GitHub gateway.' };
      }
      if (!inspected.valid || !inspected.hasQuery) {
        return { ok: false, status: 400, error: 'github_proxy_invalid_graphql', message: 'GraphQL request must be a valid read-only query document.' };
      }
      parsedGraphqlBody = {
        query: queryText,
        variables: rawVars && typeof rawVars === 'object' ? (rawVars as Record<string, unknown>) : {},
      };
    } else if (upper !== 'GET' && upper !== 'HEAD') {
      return { ok: false, status: 403, error: 'github_proxy_write_forbidden', message: `HTTP ${upper} is forbidden on this read-only GitHub gateway.` };
    }
  }

  if (policy.allowedRepoFullName) {
    const allowedFull = policy.allowedRepoFullName.toLowerCase();
    const repoMatch = /^\/repos\/([^/]+)\/([^/]+)(?:\/|$)/.exec(cleanPath);
    if (repoMatch) {
      let targetRepo: string;
      try {
        targetRepo = `${decodeURIComponent(repoMatch[1]!)}/${decodeURIComponent(repoMatch[2]!)}`.toLowerCase();
      } catch {
        return { ok: false, status: 400, error: 'github_proxy_invalid_path', message: 'Malformed repository segment.' };
      }
      if (targetRepo !== allowedFull) {
        return {
          ok: false,
          status: 403,
          error: 'github_proxy_repository_forbidden',
          message: `This GitHub gateway is scoped strictly to ${policy.allowedRepoFullName}.`,
        };
      }
      return { ok: true, cleanPath };
    }

    const repoIdMatch = /^\/repositories\/([1-9]\d*)(?:\/|$)/.exec(cleanPath);
    if (repoIdMatch) {
      if (policy.allowedRepoId && repoIdMatch[1] === policy.allowedRepoId) {
        return { ok: true, cleanPath };
      }
      return {
        ok: false,
        status: 403,
        error: 'github_proxy_repository_forbidden',
        message: 'Repository ID is outside this GitHub gateway scope.',
      };
    }

    if (cleanPath === '/graphql') {
      if (upper !== 'POST') {
        return {
          ok: false,
          status: 403,
          error: 'github_proxy_path_forbidden',
          message: 'GraphQL endpoint requires POST /graphql.',
        };
      }
      if (policy.strictGraphqlRepoScope) {
        if (!parsedGraphqlBody || !validateStrictGraphqlRepoScope(parsedGraphqlBody.query, parsedGraphqlBody.variables, policy.allowedRepoFullName)) {
          return {
            ok: false,
            status: 403,
            error: 'github_proxy_repository_forbidden',
            message: `GraphQL queries on this gateway must be scoped strictly to ${policy.allowedRepoFullName}.`,
          };
        }
      }
      return { ok: true, cleanPath };
    }
    if (policy.allowAuxiliaryPaths !== false) {
      if (cleanPath === '/rate_limit' || /^\/users\/[^/]+$/.test(cleanPath)) {
        return { ok: true, cleanPath };
      }
    }
    if (SCOPED_SEARCH_PATHS.has(cleanPath)) {
      const allQ = parsed.searchParams.getAll('q');
      if (allQ.length === 1 && validateScopedSearchQuery(allQ[0]!, policy.allowedRepoFullName)) {
        return { ok: true, cleanPath };
      }
      return {
        ok: false,
        status: 403,
        error: 'github_proxy_repository_forbidden',
        message: `Search queries on this gateway must be scoped strictly with repo:${policy.allowedRepoFullName}.`,
      };
    }

    return {
      ok: false,
      status: 403,
      error: 'github_proxy_path_forbidden',
      message: `Path ${cleanPath} is outside the scoped GitHub gateway allowlist.`,
    };
  }

  return { ok: true, cleanPath };
}

function rewriteLinkHeader(linkHeader: string, upstreamOrigin: string, proxyOrigin: string): string {
  const escaped = upstreamOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return linkHeader.replace(new RegExp(`<${escaped}(/[^>]*)>`, 'g'), `<${proxyOrigin}$1>`);
}

function validLoopbackOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' || !['127.0.0.1', '[::1]', '::1'].includes(parsed.hostname) || !parsed.port) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function readHttpBody(req: IncomingMessage, maxBytes = MAX_PROXY_REQUEST_BYTES): Promise<Buffer> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) {
        rejectBody(Object.assign(new Error('payload_too_large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', rejectBody);
  });
}

function sendProxyJson(res: ServerResponse, status: number, payload: Record<string, unknown>, extraHeaders: Record<string, string> = {}): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

async function forwardGithubProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  targetPath: string,
  policy: GithubProxyPolicy,
  proxyOrigin?: string | null,
): Promise<void> {
  const method = (req.method || 'GET').toUpperCase();
  let rawBody: Buffer;
  try {
    rawBody = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readHttpBody(req, MAX_PROXY_REQUEST_BYTES);
  } catch (err: any) {
    sendProxyJson(res, err?.status || 400, {
      error: err?.message || 'invalid_request',
      message: err?.message || 'Invalid request body.',
    });
    return;
  }

  const checked = validateProxyTarget(method, targetPath, rawBody, policy);
  if (!checked.ok) {
    sendProxyJson(res, checked.status, { error: checked.error, message: checked.message });
    return;
  }

  const forwardHeaders: Record<string, string> = {};
  if (typeof req.headers.accept === 'string' && req.headers.accept.trim()) {
    forwardHeaders.Accept = req.headers.accept.trim();
  }
  if (typeof req.headers['content-type'] === 'string' && req.headers['content-type'].trim()) {
    forwardHeaders['Content-Type'] = req.headers['content-type'].trim();
  }
  if (typeof req.headers['if-none-match'] === 'string' && req.headers['if-none-match'].trim()) {
    forwardHeaders['If-None-Match'] = req.headers['if-none-match'].trim();
  }
  if (typeof req.headers['if-modified-since'] === 'string' && req.headers['if-modified-since'].trim()) {
    forwardHeaders['If-Modified-Since'] = req.headers['if-modified-since'].trim();
  }

  const gateway = storeGithubGateway(policy.store);
  const upstreamOrigin = new URL((policy.apiUrl || DEFAULT_GITHUB_API_URL).replace(/\/+$/, '')).origin;
  const rewriteOrigin = proxyOrigin ?? validLoopbackOrigin(req.headers['x-bot-github-proxy-origin']);

  const ensureLive = async () => {
    if (policy.isLive && !policy.isLive()) {
      throw Object.assign(new Error('github_proxy_grant_invalid'), { proxyStatus: 401 });
    }
  };

  let result: GithubGatewayResult;
  try {
    await ensureLive();
    result = await gateway.request({
      apiUrl: policy.apiUrl,
      method,
      path: targetPath,
      token: policy.token,
      bucket: policy.bucket,
      rawBody: rawBody.length > 0 ? rawBody : undefined,
      headers: forwardHeaders,
      redirect: 'manual',
      timeoutMs: 60_000,
      priority: policy.priority ?? 'background',
      guard: policy.isLive ? ensureLive : undefined,
      pacingConfig: policy.pacingConfig,
      fetcher: policy.fetcher,
    });
  } catch (error) {
    if ((error as any)?.proxyStatus === 401) {
      sendProxyJson(res, 401, {
        error: 'github_proxy_grant_invalid',
        message: 'GitHub proxy grant is invalid or expired.',
      });
      return;
    }
    if (error instanceof GithubPacerBlockedError) {
      const waitSec = Math.max(1, Math.ceil((error.until - Date.now()) / 1000));
      policy.onRateLimit?.(error.until);
      sendProxyJson(
        res,
        429,
        {
          error: 'github_rate_limited',
          message: `GitHub unified quota pool blocked (${error.resource}) until ${new Date(error.until).toISOString()}.`,
        },
        {
          'retry-after': String(waitSec),
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(Math.ceil(error.until / 1000)),
          'x-ratelimit-resource': error.resource,
        },
      );
      return;
    }
    if (error instanceof GithubPacerDeferredError) {
      const until = Date.now() + error.waitMs;
      const waitSec = Math.max(1, Math.ceil(error.waitMs / 1000));
      policy.onRateLimit?.(until);
      sendProxyJson(
        res,
        429,
        {
          error: 'github_rate_limited',
          message: `GitHub unified quota pool deferred (${error.reason}) for ${waitSec}s.`,
        },
        {
          'retry-after': String(waitSec),
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(Math.ceil(until / 1000)),
        },
      );
      return;
    }
    if (error instanceof GithubGatewayNetworkError) {
      sendProxyJson(res, 502, {
        error: 'github_unavailable',
        message: 'Unified GitHub gateway could not reach upstream GitHub API.',
      });
      return;
    }
    sendProxyJson(res, 502, {
      error: 'github_proxy_error',
      message: 'Unified GitHub gateway error.',
    });
    return;
  }

  const { response, bucket, rateLimited } = result;
  if (rateLimited) {
    policy.onRateLimit?.(rateLimited.until);
  }

  const respHeaders: Record<string, string> = {};
  for (const name of PROXY_FORWARDED_RESPONSE_HEADERS) {
    const val = response.headers.get(name);
    if (val !== null) respHeaders[name] = val;
  }
  const link = response.headers.get('link');
  if (link) {
    respHeaders.link = rewriteOrigin ? rewriteLinkHeader(link, upstreamOrigin, rewriteOrigin) : link;
  }
  const location = response.headers.get('location');
  if (location) {
    const isSignedDownloadRedirect = /\/(?:actions\/(?:artifacts\/\d+\/zip|jobs\/\d+\/logs)|(?:tarball|zipball)(?:\/|$))/.test(checked.cleanPath);
    if (!isSignedDownloadRedirect && rewriteOrigin && location.startsWith(upstreamOrigin + '/')) {
      const targetLocationPath = location.slice(upstreamOrigin.length);
      if (/^\/(?:repos|repositories|users|orgs|search|graphql)(?:\/|\?|$)/.test(targetLocationPath)) {
        respHeaders.location = rewriteOrigin + targetLocationPath;
      } else {
        respHeaders.location = location;
      }
    } else {
      respHeaders.location = location;
    }
  }

  if (method === 'HEAD' || response.status === 204 || response.status === 304 || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => {});
    if (!res.writableEnded && !res.destroyed) {
      res.writeHead(response.status, respHeaders);
      res.end();
    }
    return;
  }

  // Read upstream body with a bounded ceiling so runaway payloads cannot exhaust control-plane memory.
  const reader = response.body?.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.length) continue;
        total += value.byteLength;
        if (total > MAX_PROXY_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          sendProxyJson(res, 502, { error: 'github_response_too_large', message: 'Upstream GitHub response exceeded size limit.' });
          return;
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } catch {
      await reader.cancel().catch(() => {});
      sendProxyJson(res, 502, { error: 'github_unavailable', message: 'Interrupted reading upstream GitHub response.' });
      return;
    }
  }
  const bodyBuf = Buffer.concat(chunks, total);

  // Inspect GraphQL 200 responses for secondary/primary RATE_LIMITED errors so the unified quota pool observes them too.
  if (checked.cleanPath === '/graphql' && response.status === 200 && policy.store) {
    try {
      const parsed = JSON.parse(bodyBuf.toString('utf8'));
      if (Array.isArray(parsed?.errors) && parsed.errors.length) {
        const secondaryErr = parsed.errors.some((e: any) =>
          /secondary[\s_-]*rate[\s_-]*limit|abuse[\s_-]*(?:detection|detected)/i.test(String(e?.message || '')),
        );
        const primaryErr = parsed.errors.some((e: any) => String(e?.type) === 'RATE_LIMITED');
        if (primaryErr || secondaryErr) {
          let until = await blockedUntil(policy.store, bucket, Date.now(), 'graphql');
          if (!until) {
            until = (await refused(policy.store, bucket, response.headers, Date.now(), 'graphql')).until;
          }
          policy.onRateLimit?.(until);
        }
      } else {
        clearSecondaryStrikes(policy.store, bucket, 'graphql');
      }
    } catch {
      // Non-JSON GraphQL response; forward untouched.
    }
  }

  respHeaders['content-length'] = String(bodyBuf.length);
  if (!res.writableEnded && !res.destroyed) {
    res.writeHead(response.status, respHeaders);
    res.end(bodyBuf);
  }
}

function extractBearerOrTokenAuth(header: unknown): string {
  if (typeof header !== 'string') return '';
  const trimmed = header.trim();
  if (/^bearer\s+/i.test(trimmed)) return trimmed.replace(/^bearer\s+/i, '').trim();
  if (/^token\s+/i.test(trimmed)) return trimmed.replace(/^token\s+/i, '').trim();
  return '';
}

export interface GithubApiProxyHandle {
  readonly url: string;
  readonly token: string;
  readonly lastRateLimitUntil: number | null;
  close(): Promise<void>;
}

/**
 * Opens an ephemeral loopback HTTP proxy (`127.0.0.1:<port>`) backed by the unified `GithubGateway`.
 * Subprocesses (such as built-in `public-board/collect.mjs` & `collect.py`) receive `url` as `BOT_GITHUB_API_URL`
 * and an opaque per-run `token` (`ghpx_...`) — the real GitHub credential never leaves control-plane memory.
 */
export async function openGithubApiProxy(policy: GithubProxyPolicy): Promise<GithubApiProxyHandle> {
  const token = 'ghpx_' + randomBytes(24).toString('base64url');
  const expectedDigest = createHash('sha256').update(token).digest();
  let lastRateLimitUntil: number | null = null;
  let proxyUrl = '';

  const wrappedPolicy: GithubProxyPolicy = {
    ...policy,
    onRateLimit: until => {
      lastRateLimitUntil = Math.max(lastRateLimitUntil ?? 0, until);
      policy.onRateLimit?.(until);
    },
  };

  const server: Server = createServer((req, res) => {
    const presented = extractBearerOrTokenAuth(req.headers.authorization);
    const presentedDigest = presented ? createHash('sha256').update(presented).digest() : null;
    if (!presentedDigest || !timingSafeEqual(presentedDigest, expectedDigest)) {
      req.resume();
      sendProxyJson(res, 401, { error: 'github_proxy_unauthorized', message: 'Invalid GitHub proxy token.' });
      return;
    }
    void forwardGithubProxyRequest(req, res, req.url || '/', wrappedPolicy, proxyUrl).catch(() => {
      sendProxyJson(res, 502, { error: 'github_proxy_error', message: 'Unified GitHub gateway error.' });
    });
  });

  server.requestTimeout = 0;
  server.headersTimeout = 30_000;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  proxyUrl = `http://127.0.0.1:${port}`;

  let closed = false;
  return {
    url: proxyUrl,
    token,
    get lastRateLimitUntil() {
      return lastRateLimitUntil;
    },
    async close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    },
  };
}

export interface GithubProxyGrantOptions extends GithubProxyPolicy {
  live: () => boolean;
}

interface ActiveGithubProxyGrant {
  key: string;
  policy: GithubProxyPolicy;
  live: () => boolean;
  closed: boolean;
}

/**
 * Control-plane `/v1/github/*` gateway controller mounted on `ModelGatewayHub` alongside `SshAccess` and `SecretAccess`.
 * Issues short-lived opaque grants (`rgh_...`) so container workloads (such as custom public-board static-site builds)
 * route GitHub API calls over `/run/model-gateway/gateway.sock` (and remote `NodeModelProxy`) directly through the
 * control plane's unified GitHub quota pool without ever receiving the real installation token.
 */
export class GithubProxyAccess {
  private readonly grants = new Map<string, ActiveGithubProxyGrant>();

  issue(options: GithubProxyGrantOptions): { grant: string; close: () => void } {
    const grant = 'rgh_' + randomBytes(32).toString('base64url');
    const key = createHash('sha256').update(grant).digest('hex');
    const entry: ActiveGithubProxyGrant = {
      key,
      policy: {
        store: options.store,
        apiUrl: options.apiUrl,
        token: options.token,
        bucket: options.bucket,
        readOnly: options.readOnly ?? true,
        priority: options.priority ?? 'background',
        allowedRepoFullName: options.allowedRepoFullName ?? null,
        allowedRepoId: options.allowedRepoId ?? null,
        pacingConfig: options.pacingConfig,
        fetcher: options.fetcher,
        onRateLimit: options.onRateLimit,
      },
      live: options.live,
      closed: false,
    };
    entry.policy.isLive = () => this.isLive(entry);
    this.grants.set(key, entry);
    return {
      grant,
      close: () => this.revoke(entry),
    };
  }

  private revoke(entry: ActiveGithubProxyGrant): void {
    entry.closed = true;
    entry.policy.token = '';
    if (this.grants.get(entry.key) === entry) {
      this.grants.delete(entry.key);
    }
  }

  private isLive(entry: ActiveGithubProxyGrant): boolean {
    if (entry.closed) return false;
    try {
      return entry.live() === true;
    } catch {
      return false;
    }
  }

  private grantOf(req: IncomingMessage): ActiveGithubProxyGrant | undefined {
    const token = extractBearerOrTokenAuth(req.headers.authorization);
    if (!GITHUB_PROXY_GRANT_RE.test(token)) return undefined;
    const key = createHash('sha256').update(token).digest('hex');
    return this.grants.get(key);
  }

  /** Serves `/v1/github/<github-api-path>` on the computers' gateway socket. Returns `false` for other paths. */
  request(req: IncomingMessage, res: ServerResponse): boolean {
    const rawUrl = req.url ?? '';
    if (!rawUrl.startsWith('/v1/github/')) return false;

    const entry = this.grantOf(req);
    if (!entry || !this.isLive(entry)) {
      if (entry) this.revoke(entry);
      req.resume();
      sendProxyJson(res, 401, { error: 'github_proxy_grant_invalid', message: 'GitHub proxy grant is invalid or expired.' });
      return true;
    }

    const targetPath = rawUrl.slice('/v1/github'.length) || '/';
    void forwardGithubProxyRequest(req, res, targetPath, entry.policy).catch(() => {
      sendProxyJson(res, 502, { error: 'github_proxy_error', message: 'Unified GitHub gateway error.' });
    });
    return true;
  }
}

export const githubProxyAccess = new GithubProxyAccess();
