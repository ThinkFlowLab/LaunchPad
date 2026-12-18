import type { IncomingMessage, ServerResponse } from 'node:http';
import type { JWTVerifyGetKey } from 'jose';
import type { Store } from '../storage/database.js';
import { fail, fields, HttpError, object, type Json } from '../core/security.js';
import { BOARD_DATA_LIMITS, decodeBoardDataContent, type BoardDataWriteItem } from './data.js';
import {
  BOARD_OIDC_ALLOWED_EVENTS,
  BOARD_OIDC_DEFAULT_EVENTS,
  BOARD_OIDC_LIMITS,
  boardIngestAudience,
  GITHUB_ACTIONS_OIDC_ISSUER,
  ingestBoardDataViaOidc,
} from './oidc.js';
import type { PublicBoards } from './service.js';

const MAX_BATCH_JSON_BODY_BYTES = Math.ceil(BOARD_DATA_LIMITS.max_batch_bytes * 1.4) + 256 * 1024;

export interface BoardOidcHttpOptions {
  store: Store;
  boards?: PublicBoards;
  fallbackOrigin?: string;
  oidcKeys?: JWTVerifyGetKey;
  now?: () => number;
}

function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

async function readRawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk);
    size += buf.length;
    if (size > limit) return fail(413, 'payload_too_large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function decodeEncodedPath(rawRest: string): string {
  if (!rawRest) return fail(400, 'invalid_board_data_path', 'path');
  const rawSegments = rawRest.split('/');
  const decoded: string[] = [];
  for (const seg of rawSegments) {
    try {
      decoded.push(decodeURIComponent(seg));
    } catch {
      return fail(400, 'invalid_board_data_path', 'path');
    }
  }
  return decoded.join('/');
}

function parseOptionalBool(raw: string | null): boolean | undefined {
  if (raw === null || raw === '') return undefined;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  return fail(400, 'invalid_query_parameter', 'trigger');
}

function readRuleHint(req: IncomingMessage, url: URL): string | undefined {
  const queryRule = url.searchParams.get('rule')?.trim();
  if (queryRule) return queryRule;
  const headerRule = req.headers['x-board-rule'];
  const val = Array.isArray(headerRule) ? headerRule[0] : headerRule;
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function parseBatchBody(raw: Buffer): { items: BoardDataWriteItem[]; ruleId?: string; trigger?: boolean } {
  if (!raw.length) return fail(400, 'invalid_json');
  let parsed: Json;
  try {
    parsed = object(JSON.parse(raw.toString('utf8')));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return fail(400, 'invalid_json');
  }
  fields(parsed, ['files', 'rule_id', 'trigger']);
  if (!Array.isArray(parsed.files) || !parsed.files.length) {
    return fail(400, 'invalid_board_data_batch', 'files');
  }
  if (parsed.files.length > BOARD_DATA_LIMITS.max_batch_files) {
    return fail(400, 'board_data_batch_too_large', 'files', { limit: BOARD_DATA_LIMITS.max_batch_files });
  }
  if (parsed.rule_id !== undefined && (typeof parsed.rule_id !== 'string' || !parsed.rule_id.trim())) {
    return fail(400, 'invalid_field', 'rule_id');
  }
  if (parsed.trigger !== undefined && typeof parsed.trigger !== 'boolean') {
    return fail(400, 'invalid_field', 'trigger');
  }

  const items: BoardDataWriteItem[] = [];
  for (const entry of parsed.files) {
    const fileObj = object(entry);
    fields(fileObj, ['path', 'content', 'encoding']);
    if (typeof fileObj.path !== 'string') {
      return fail(400, 'invalid_board_data_path', 'path');
    }
    const bytes = decodeBoardDataContent(fileObj.content, fileObj.encoding);
    items.push({ path: fileObj.path, bytes });
  }

  return {
    items,
    ruleId: typeof parsed.rule_id === 'string' ? parsed.rule_id.trim() : undefined,
    trigger: typeof parsed.trigger === 'boolean' ? parsed.trigger : undefined,
  };
}

/**
 * Public HTTP handler for `/api/board-ingest/v1/*` (GitHub Actions OIDC data upload to `$BOARD_DATA_DIR`).
 * Must be mounted on the control-plane listener BEFORE browser session/CSRF authentication,
 * and NEVER exposed on the independent public-board host.
 */
export function createBoardOidcHttpHandler(options: BoardOidcHttpOptions) {
  const { store, boards, fallbackOrigin, oidcKeys, now } = options;

  return async function handleBoardOidcHttp(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const pathname = url.pathname;
    if (pathname !== '/api/board-ingest/v1' && !pathname.startsWith('/api/board-ingest/v1/')) {
      return false;
    }

    const method = (req.method || 'GET').toUpperCase();

    try {
      // Discovery document (unauthenticated)
      if (pathname === '/api/board-ingest/v1' || pathname === '/api/board-ingest/v1/') {
        if (method !== 'GET') return fail(405, 'method_not_allowed');
        const audience = boardIngestAudience(store, fallbackOrigin) ?? null;
        sendJson(res, 200, {
          ok: true,
          api: 'launchpad-board-ingest',
          version: '1',
          auth: {
            type: 'github_actions_oidc',
            issuer: GITHUB_ACTIONS_OIDC_ISSUER,
            audience,
            header: 'Authorization: Bearer <github_oidc_jwt>',
          },
          endpoints: {
            single_file: 'PUT /api/board-ingest/v1/files/<path>',
            single_file_repo: 'PUT /api/board-ingest/v1/repos/<owner>/<repo>/files/<path>',
            batch_uploads: 'POST /api/board-ingest/v1/uploads',
            batch_uploads_repo: 'POST /api/board-ingest/v1/repos/<owner>/<repo>/uploads',
          },
          limits: BOARD_OIDC_LIMITS,
          data_limits: BOARD_DATA_LIMITS,
          allowed_events: [...BOARD_OIDC_ALLOWED_EVENTS],
          default_events: [...BOARD_OIDC_DEFAULT_EVENTS],
        });
        return true;
      }

      if (!boards) {
        return fail(503, 'board_service_unavailable');
      }

      const authHeader = String(req.headers.authorization || '');
      let expectedRepository: string | undefined;
      let targetSubpath = pathname.slice('/api/board-ingest/v1'.length);

      const repoPrefixMatch = /^\/repos\/([^/]+)\/([^/]+)(\/.*)$/.exec(targetSubpath);
      const projPrefixMatch = !repoPrefixMatch ? /^\/projects\/([^/]+)(\/.*)$/.exec(targetSubpath) : null;
      if (repoPrefixMatch) {
        try {
          expectedRepository = `${decodeURIComponent(repoPrefixMatch[1]!)}/${decodeURIComponent(repoPrefixMatch[2]!)}`;
        } catch {
          return fail(400, 'invalid_path_parameter', 'repository');
        }
        targetSubpath = repoPrefixMatch[3]!;
      } else if (projPrefixMatch) {
        try {
          expectedRepository = decodeURIComponent(projPrefixMatch[1]!);
        } catch {
          return fail(400, 'invalid_path_parameter', 'project');
        }
        targetSubpath = projPrefixMatch[2]!;
      }

      // 1. Single-file raw upload: PUT /files/<path...>
      if (targetSubpath.startsWith('/files/')) {
        if (method !== 'PUT') return fail(405, 'method_not_allowed');
        const relPath = decodeEncodedPath(targetSubpath.slice('/files/'.length));
        const bytes = await readRawBody(req, BOARD_DATA_LIMITS.max_file_bytes);
        const ruleId = readRuleHint(req, url);
        const trigger = parseOptionalBool(url.searchParams.get('trigger'));
        const result = await ingestBoardDataViaOidc({
          store,
          boardDirectory: boards.directory,
          authorization: authHeader,
          items: [{ path: relPath, bytes }],
          expectedRepository,
          ruleId,
          trigger,
          fallbackOrigin,
          oidcKeys,
          now,
        });
        await boards.onBoardDataUpdated(result.repository_id, result.files.map(f => f.path), { source: 'oidc' }).catch(() => {});
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      // 2. Multi-file batch JSON upload: POST /uploads
      if (targetSubpath === '/uploads') {
        if (method !== 'POST') return fail(405, 'method_not_allowed');
        if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) {
          return fail(415, 'json_required');
        }
        const raw = await readRawBody(req, MAX_BATCH_JSON_BODY_BYTES);
        const batch = parseBatchBody(raw);
        const ruleId = batch.ruleId ?? readRuleHint(req, url);
        const trigger = batch.trigger ?? parseOptionalBool(url.searchParams.get('trigger'));
        const result = await ingestBoardDataViaOidc({
          store,
          boardDirectory: boards.directory,
          authorization: authHeader,
          items: batch.items,
          expectedRepository,
          ruleId,
          trigger,
          fallbackOrigin,
          oidcKeys,
          now,
        });
        await boards.onBoardDataUpdated(result.repository_id, result.files.map(f => f.path), { source: 'oidc' }).catch(() => {});
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      return fail(404, 'not_found');
    } catch (error) {
      if (error instanceof HttpError) {
        const extraHeaders: Record<string, string> = error.status === 401
          ? { 'WWW-Authenticate': 'Bearer realm="launchpad-board-ingest"' }
          : {};
        sendJson(
          res,
          error.status,
          {
            ok: false,
            error: error.code,
            ...(error.field ? { field: error.field } : {}),
            ...(error.detail !== undefined ? { detail: error.detail } : {}),
          },
          extraHeaders,
        );
        return true;
      }
      throw error;
    }
  };
}
