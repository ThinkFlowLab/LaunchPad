import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Store } from '../storage/database.js';
import { fail, HttpError, object, type Json } from '../core/security.js';
import {
  AGENT_API_SCOPE_CATALOG,
  authenticateAgentToken,
  type AuthenticatedAgentToken,
} from './tokens.js';
import {
  AGENT_TOOL_CATALOG,
  AGENT_TOOL_MAP,
  toMcpToolDescriptor,
  type AgentToolCategory,
} from './catalog.js';
import type { AgentApiService } from './service.js';
import { assertNoQueryToken, type PersonalEventBroker } from './events-broker.js';
import { AGENT_MEDIA_UPLOAD_LIMITS } from './media.js';

const DEFAULT_MAX_BODY = 1024 * 1024;
const LARGE_MAX_BODY = 16 * 1024 * 1024;
const MCP_PROTOCOL_VERSIONS = new Set(['2025-03-26', '2024-11-05']);
const DEFAULT_MCP_PROTOCOL_VERSION = '2025-03-26';

export interface AgentHttpHandlerOptions {
  store: Store;
  service: AgentApiService;
  broker?: PersonalEventBroker;
  resolveOrigin: (req: IncomingMessage) => string;
  version?: string;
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
  const declared = req.headers['content-length'];
  if (typeof declared === 'string' && /^\d+$/.test(declared) && Number(declared) > limit) {
    req.resume();
    fail(413, 'payload_too_large', undefined, { max_bytes: limit });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk);
    size += buf.length;
    if (size > limit) {
      req.resume();
      fail(413, 'payload_too_large', undefined, { max_bytes: limit });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, size);
}

async function readJsonBody(req: IncomingMessage, limit: number, allowEmpty = false): Promise<Json> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk);
    size += buf.length;
    if (size > limit) fail(413, 'payload_too_large');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    if (allowEmpty) return {};
    fail(400, 'invalid_json');
  }
  if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    fail(415, 'json_required');
  }
  try {
    return object(JSON.parse(raw));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return fail(400, 'invalid_json');
  }
}

function parseIntParam(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return undefined;
  if (!/^\d+$/.test(raw)) fail(400, 'invalid_query_parameter', name);
  const val = Number(raw);
  if (!Number.isSafeInteger(val)) fail(400, 'invalid_query_parameter', name);
  return val;
}

function parseBoolParam(url: URL, name: string): boolean | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return undefined;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  fail(400, 'invalid_query_parameter', name);
}

function decodeSegment(raw: string, fieldName: string): string {
  try {
    const decoded = decodeURIComponent(raw).trim();
    if (!decoded) fail(400, 'invalid_path_parameter', fieldName);
    return decoded;
  } catch {
    return fail(400, 'invalid_path_parameter', fieldName);
  }
}

function idempotencyHeader(req: IncomingMessage): string | undefined {
  const raw = req.headers['idempotency-key'];
  const val = Array.isArray(raw) ? raw[0] : raw;
  return typeof val === 'string' && val.trim() ? val.trim().slice(0, 240) : undefined;
}

function needsLargeBody(pathname: string): boolean {
  return (
    pathname === '/api/agent/v1/mcp'
    || pathname === '/api/agent/v1/tools/board_script_save'
    || pathname === '/api/agent/v1/tools/board_data_save'
    || pathname === '/api/agent/v1/tools/skill_save'
    || pathname === '/api/agent/v1/tools/knowledge_revise'
    || pathname === '/api/agent/v1/tools/media_upload'
    || /\/board\/scripts$/.test(pathname)
    || /\/board\/data$/.test(pathname)
    || /\/knowledge$/.test(pathname)
  );
}

function formatErrorPayload(error: unknown): { status: number; body: Json } {
  if (error instanceof HttpError) {
    const field = (error as { field?: string }).field;
    const detail = (error as { detail?: Json }).detail;
    return {
      status: error.status,
      body: {
        ok: false,
        error: error.code,
        ...(field ? { field } : {}),
        ...(detail !== undefined ? { detail } : {}),
      },
    };
  }
  return {
    status: 500,
    body: { ok: false, error: 'internal_error' },
  };
}

/**
 * Handles stateless Streamable HTTP MCP JSON-RPC 2.0 requests on `/api/agent/v1/mcp`.
 * Shares the exact same curated tool registry and Bearer token authentication as the Web API.
 */
async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  auth: AuthenticatedAgentToken,
  service: AgentApiService,
  version: string,
): Promise<void> {
  const method = req.method || 'GET';
  if (method === 'DELETE') {
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { Allow: 'POST, DELETE' });
    return;
  }

  let rpc: Json;
  try {
    rpc = await readJsonBody(req, LARGE_MAX_BODY, false);
  } catch (error) {
    const err = formatErrorPayload(error);
    sendJson(res, err.status, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: String(err.body.error || 'parse_error') },
    });
    return;
  }

  const id = rpc.id !== undefined ? rpc.id : undefined;
  if (rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
    sendJson(res, 400, {
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
    });
    return;
  }

  const rpcMethod = rpc.method;
  const params = (rpc.params && typeof rpc.params === 'object' && !Array.isArray(rpc.params) ? rpc.params : {}) as Json;

  // JSON-RPC notifications (no `id`, e.g. `notifications/initialized`) return 202 with no body.
  if (id === undefined && rpcMethod.startsWith('notifications/')) {
    res.writeHead(202, { 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  const replyResult = (result: Json) => sendJson(res, 200, { jsonrpc: '2.0', id: id ?? null, result });
  const replyRpcError = (code: number, message: string, data?: Json) =>
    sendJson(res, 200, { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });

  if (rpcMethod === 'initialize') {
    const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_MCP_PROTOCOL_VERSION;
    const protocolVersion = MCP_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_MCP_PROTOCOL_VERSION;
    replyResult({
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: 'launchpad',
        title: 'Launchpad Agent API',
        version,
      },
      instructions:
        'Use whoami or projects_list first to discover accessible projects and token scopes. '
        + 'Every project-scoped tool accepts either a numeric repository ID or "owner/repo". '
        + 'For personal event subscriptions and the 48h notification inbox (under the `read` scope), use events_subscription_dry_run before events_subscription_save, consume via events_inbox / events_ack (or WebSocket /api/agent/v1/events/ws and SSE /api/agent/v1/events/stream with Authorization: Bearer header only). '
        + 'For public board static-site tabs, run board_extension_run with mode="dry_run" before mode="publish".',
    });
    return;
  }

  if (rpcMethod === 'ping') {
    replyResult({});
    return;
  }

  if (rpcMethod === 'tools/list') {
    const tools = service.permittedTools(auth).map(toMcpToolDescriptor);
    replyResult({ tools });
    return;
  }

  if (rpcMethod === 'tools/call') {
    const toolName = typeof params.name === 'string' ? params.name : '';
    if (!toolName) {
      replyRpcError(-32602, 'Missing required parameter: name');
      return;
    }
    const toolArgs = params.arguments !== undefined ? params.arguments : {};
    try {
      const result = await service.callTool(auth, toolName, toolArgs, {
        idempotencyKey: idempotencyHeader(req),
      });
      replyResult({
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
        isError: false,
      });
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        sendJson(res, 401, { ok: false, error: error.code }, { 'WWW-Authenticate': 'Bearer realm="launchpad-agent-api"' });
        return;
      }
      const err = formatErrorPayload(error);
      replyResult({
        content: [{ type: 'text', text: JSON.stringify(err.body, null, 2) }],
        structuredContent: err.body,
        isError: true,
      });
    }
    return;
  }

  replyRpcError(-32601, `Method not found: ${rpcMethod}`);
}

/**
 * Matches curated REST alias routes under `/api/agent/v1/events/...` and `/api/agent/v1/projects/...`
 * and maps them directly onto the canonical tool name + arguments so both REST and MCP share one execution path.
 */
async function matchRestAlias(
  req: IncomingMessage,
  method: string,
  url: URL,
): Promise<{ tool: string; args: Json; createdStatus?: number } | null> {
  const path = url.pathname;
  const maxBody = needsLargeBody(path) ? LARGE_MAX_BODY : DEFAULT_MAX_BODY;

  if (path === '/api/agent/v1/events/automation-script-sdk') {
    if (method !== 'GET') fail(405, 'method_not_allowed');
    const includeTemplates = parseBoolParam(url, 'templates');
    return {
      tool: 'automation_script_sdk_describe',
      args: { ...(includeTemplates !== undefined ? { include_templates: includeTemplates } : {}) },
    };
  }

  // ---- Personal Agent Event Subscriptions & 48h Notification Center ----
  if (path === '/api/agent/v1/events/subscriptions') {
    if (method === 'GET') {
      const enabledOnly = parseBoolParam(url, 'enabled_only');
      return {
        tool: 'events_subscriptions_list',
        args: { ...(enabledOnly !== undefined ? { enabled_only: enabledOnly } : {}) },
      };
    }
    if (method === 'POST') {
      const body = await readJsonBody(req, maxBody, false);
      return { tool: 'events_subscription_save', args: body, createdStatus: 201 };
    }
    fail(405, 'method_not_allowed');
  }

  if (path === '/api/agent/v1/events/subscriptions/dry-run') {
    if (method !== 'POST') fail(405, 'method_not_allowed');
    const body = await readJsonBody(req, maxBody, false);
    return { tool: 'events_subscription_dry_run', args: body };
  }

  const eventSubMatch = /^\/api\/agent\/v1\/events\/subscriptions\/([^/]+)$/.exec(path);
  if (eventSubMatch) {
    const id = decodeSegment(eventSubMatch[1]!, 'id');
    if (method === 'PATCH') {
      const body = await readJsonBody(req, maxBody, false);
      return { tool: 'events_subscription_save', args: { ...body, id } };
    }
    if (method === 'DELETE') {
      return { tool: 'events_subscription_delete', args: { id } };
    }
    fail(405, 'method_not_allowed');
  }

  if (path === '/api/agent/v1/events/inbox') {
    if (method !== 'GET') fail(405, 'method_not_allowed');
    const consumerId = url.searchParams.get('consumer_id') || undefined;
    const afterSeq = parseIntParam(url, 'after_seq');
    const sinceRaw = url.searchParams.get('since');
    const since = sinceRaw !== null && sinceRaw !== ''
      ? (/^\d+$/.test(sinceRaw) ? Number(sinceRaw) : sinceRaw)
      : undefined;
    const project = url.searchParams.get('project') || undefined;
    const subscriptionId = url.searchParams.get('subscription_id') || undefined;
    const limit = parseIntParam(url, 'limit');
    return {
      tool: 'events_inbox',
      args: {
        ...(consumerId ? { consumer_id: consumerId } : {}),
        ...(afterSeq !== undefined ? { after_seq: afterSeq } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(project ? { project } : {}),
        ...(subscriptionId ? { subscription_id: subscriptionId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      },
    };
  }

  if (path === '/api/agent/v1/events/ack') {
    if (method !== 'POST') fail(405, 'method_not_allowed');
    const body = await readJsonBody(req, maxBody, false);
    return { tool: 'events_ack', args: body };
  }

  if (path === '/api/agent/v1/projects') {
    if (method !== 'GET') fail(405, 'method_not_allowed');
    return {
      tool: 'projects_list',
      args: {
        ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
        ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
      },
    };
  }

  const projectMatch = /^\/api\/agent\/v1\/projects\/([^/]+)(\/.*)?$/.exec(path);
  if (!projectMatch) return null;
  const project = decodeSegment(projectMatch[1]!, 'project');
  const tail = projectMatch[2] || '';

  if (tail === '/config') {
    if (method === 'GET') return { tool: 'project_get_config', args: { project } };
    if (method === 'PATCH') {
      const body = await readJsonBody(req, maxBody, false);
      return { tool: 'project_update', args: { ...body, project } };
    }
    fail(405, 'method_not_allowed');
  }

  if (tail === '/tasks') {
    if (method === 'GET') {
      return {
        tool: 'tasks_list',
        args: {
          project,
          ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
          ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
        },
      };
    }
    if (method === 'POST') {
      const body = await readJsonBody(req, maxBody, false);
      return { tool: 'task_create', args: { ...body, project }, createdStatus: 201 };
    }
    fail(405, 'method_not_allowed');
  }

  const taskDetail = /^\/tasks\/([^/]+)(?:\/(control))?$/.exec(tail);
  if (taskDetail) {
    const task_id = decodeSegment(taskDetail[1]!, 'task_id');
    if (!taskDetail[2]) {
      if (method !== 'GET') fail(405, 'method_not_allowed');
      const section = url.searchParams.get('section') || undefined;
      return {
        tool: 'task_get',
        args: {
          project,
          task_id,
          ...(section ? { section } : {}),
          ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
          ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
        },
      };
    }
    if (method !== 'POST') fail(405, 'method_not_allowed');
    const body = await readJsonBody(req, maxBody, false);
    return { tool: 'task_control', args: { ...body, project, task_id } };
  }

  if (tail === '/board') {
    if (method === 'GET') return { tool: 'board_get_config', args: { project } };
    if (method === 'PATCH') {
      const body = await readJsonBody(req, maxBody, false);
      return { tool: 'board_update_settings', args: { ...body, project } };
    }
    fail(405, 'method_not_allowed');
  }

  if (tail === '/board/scripts') {
    if (method === 'GET') {
      const scriptPath = url.searchParams.get('path');
      if (scriptPath !== null) {
        return { tool: 'board_script_read', args: { project, path: scriptPath } };
      }
      return { tool: 'board_scripts_list', args: { project } };
    }
    if (method === 'PUT') {
      const body = await readJsonBody(req, maxBody, false);
      return { tool: 'board_script_save', args: { ...body, project } };
    }
    if (method === 'DELETE') {
      const body = await readJsonBody(req, DEFAULT_MAX_BODY, true);
      const scriptPath = typeof body.path === 'string' ? body.path : (url.searchParams.get('path') ?? '');
      return { tool: 'board_script_delete', args: { project, path: scriptPath } };
    }
    fail(405, 'method_not_allowed');
  }

  if (tail === '/board/data') {
    if (method === 'GET') {
      const dataPath = url.searchParams.get('path');
      if (dataPath !== null) {
        return { tool: 'board_data_read', args: { project, path: dataPath } };
      }
      const prefix = url.searchParams.get('prefix') || undefined;
      return {
        tool: 'board_data_list',
        args: {
          project,
          ...(prefix ? { prefix } : {}),
          ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
          ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
        },
      };
    }
    if (method === 'PUT') {
      const body = await readJsonBody(req, maxBody, false);
      return { tool: 'board_data_save', args: { ...body, project } };
    }
    if (method === 'DELETE') {
      const body = await readJsonBody(req, DEFAULT_MAX_BODY, true);
      const dataPath = typeof body.path === 'string' ? body.path : (url.searchParams.get('path') ?? '');
      return { tool: 'board_data_delete', args: { project, path: dataPath } };
    }
    fail(405, 'method_not_allowed');
  }

  const oidcRuleMatch = /^\/board\/oidc-rules(?:\/([^/]+))?$/.exec(tail);
  if (oidcRuleMatch) {
    const ruleId = oidcRuleMatch[1] ? decodeSegment(oidcRuleMatch[1]!, 'rule_id') : undefined;
    if (!ruleId) {
      if (method === 'GET') return { tool: 'board_oidc_rules_list', args: { project } };
      if (method === 'POST' || method === 'PUT') {
        const body = await readJsonBody(req, maxBody, false);
        return { tool: 'board_oidc_rule_save', args: { ...body, project }, ...(method === 'POST' ? { createdStatus: 201 } : {}) };
      }
      fail(405, 'method_not_allowed');
    }
    if (method === 'PUT') {
      const body = await readJsonBody(req, maxBody, false);
      return { tool: 'board_oidc_rule_save', args: { ...body, project, id: ruleId } };
    }
    if (method === 'DELETE') {
      return { tool: 'board_oidc_rule_delete', args: { project, id: ruleId } };
    }
    fail(405, 'method_not_allowed');
  }

  if (tail === '/board/oidc-uploads') {
    if (method !== 'GET') fail(405, 'method_not_allowed');
    return {
      tool: 'board_oidc_uploads_list',
      args: {
        project,
        ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
        ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
      },
    };
  }

  const taskDataRuleMatch = /^\/board\/task-data-rules(?:\/([^/]+))?$/.exec(tail);
  if (taskDataRuleMatch) {
    const ruleId = taskDataRuleMatch[1] ? decodeSegment(taskDataRuleMatch[1]!, 'rule_id') : undefined;
    if (!ruleId) {
      if (method === 'GET') return { tool: 'board_task_data_rules_list', args: { project } };
      if (method === 'POST' || method === 'PUT') {
        const body = await readJsonBody(req, maxBody, false);
        return { tool: 'board_task_data_rule_save', args: { ...body, project }, ...(method === 'POST' ? { createdStatus: 201 } : {}) };
      }
      fail(405, 'method_not_allowed');
    }
    if (method === 'PUT') {
      const body = await readJsonBody(req, maxBody, false);
      return { tool: 'board_task_data_rule_save', args: { ...body, project, id: ruleId } };
    }
    if (method === 'DELETE') {
      return { tool: 'board_task_data_rule_delete', args: { project, id: ruleId } };
    }
    fail(405, 'method_not_allowed');
  }

  if (tail === '/board/task-data-writes') {
    if (method !== 'GET') fail(405, 'method_not_allowed');
    return {
      tool: 'board_task_data_writes_list',
      args: {
        project,
        ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
        ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
      },
    };
  }

  if (tail === '/board/extensions') {
    if (method !== 'GET') fail(405, 'method_not_allowed');
    return { tool: 'board_extensions_list', args: { project } };
  }

  const extMatch = /^\/board\/extensions\/([^/]+)(?:\/(runs))?$/.exec(tail);
  if (extMatch) {
    const slug = decodeSegment(extMatch[1]!, 'slug');
    if (!extMatch[2]) {
      if (method === 'GET') {
        return {
          tool: 'board_extension_get',
          args: {
            project,
            slug,
            ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
          },
        };
      }
      if (method === 'PUT') {
        const body = await readJsonBody(req, maxBody, false);
        return { tool: 'board_extension_save', args: { ...body, project, slug } };
      }
      if (method === 'DELETE') {
        return { tool: 'board_extension_delete', args: { project, slug } };
      }
      fail(405, 'method_not_allowed');
    }
    if (method !== 'POST') fail(405, 'method_not_allowed');
    const body = await readJsonBody(req, maxBody, true);
    return { tool: 'board_extension_run', args: { ...body, project, slug }, createdStatus: 201 };
  }

  if (tail === '/knowledge') {
    if (method === 'GET') {
      const id = url.searchParams.get('id') || url.searchParams.get('path');
      if (id) {
        return {
          tool: 'knowledge_read',
          args: {
            project,
            id,
            ...(parseIntParam(url, 'revision') !== undefined ? { revision: parseIntParam(url, 'revision') } : {}),
            ...(parseBoolParam(url, 'versions') !== undefined ? { versions: parseBoolParam(url, 'versions') } : {}),
          },
        };
      }
      const query = url.searchParams.get('query');
      return {
        tool: 'knowledge_search',
        args: {
          project,
          ...(query !== null ? { query } : {}),
          ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
          ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
        },
      };
    }
    if (method === 'PUT') {
      const body = await readJsonBody(req, maxBody, false);
      return { tool: 'knowledge_revise', args: { ...body, project } };
    }
    fail(405, 'method_not_allowed');
  }

  if (tail === '/overview') {
    if (method !== 'GET') fail(405, 'method_not_allowed');
    const view = url.searchParams.get('view') || undefined;
    const goal_id = url.searchParams.get('goal_id') || undefined;
    const run_id = url.searchParams.get('run_id') || undefined;
    const status = url.searchParams.get('status') || undefined;
    const kind = url.searchParams.get('kind') || undefined;
    return {
      tool: 'overview_get',
      args: {
        project,
        ...(view ? { view } : {}),
        ...(goal_id ? { goal_id } : {}),
        ...(run_id ? { run_id } : {}),
        ...(status ? { status } : {}),
        ...(kind ? { kind } : {}),
      },
    };
  }

  if (tail === '/secrets') {
    if (method === 'GET') {
      const environment = url.searchParams.get('environment') || undefined;
      return { tool: 'secrets_list', args: { project, ...(environment ? { environment } : {}) } };
    }
    if (method === 'POST') {
      const body = await readJsonBody(req, maxBody, false);
      return { tool: 'secrets_add', args: { ...body, project }, createdStatus: 201 };
    }
    fail(405, 'method_not_allowed');
  }

  if (tail === '/skills') {
    if (method !== 'GET') fail(405, 'method_not_allowed');
    const origin = url.searchParams.get('origin') || undefined;
    const query = url.searchParams.get('query') || undefined;
    return {
      tool: 'skills_list',
      args: {
        project,
        ...(origin ? { origin } : {}),
        ...(query ? { query } : {}),
        ...(parseBoolParam(url, 'include_builtin') !== undefined ? { include_builtin: parseBoolParam(url, 'include_builtin') } : {}),
        ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
        ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
      },
    };
  }

  const scheduleMatch = /^\/schedules(?:\/([^/]+)(?:\/(pause|resume|delete|run-now))?)?$/.exec(tail);
  if (scheduleMatch) {
    const scheduleId = scheduleMatch[1] ? decodeSegment(scheduleMatch[1]!, 'schedule_id') : undefined;
    const action = scheduleMatch[2];
    if (!scheduleId) {
      if (method === 'GET') {
        const view = url.searchParams.get('view') || undefined;
        const schedule_id = url.searchParams.get('schedule_id') || undefined;
        return {
          tool: 'schedules_list',
          args: {
            project,
            ...(view ? { view } : {}),
            ...(schedule_id ? { schedule_id } : {}),
            ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
            ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
          },
        };
      }
      if (method === 'POST' || method === 'PUT') {
        const body = await readJsonBody(req, maxBody, false);
        return { tool: 'schedule_save', args: { ...body, project }, ...(method === 'POST' ? { createdStatus: 201 } : {}) };
      }
      fail(405, 'method_not_allowed');
    }
    if (!action) {
      if (method === 'PUT') {
        const body = await readJsonBody(req, maxBody, false);
        return { tool: 'schedule_save', args: { ...body, project, id: scheduleId } };
      }
      fail(405, 'method_not_allowed');
    }
    if (method !== 'POST') fail(405, 'method_not_allowed');
    const body = await readJsonBody(req, maxBody, false);
    return {
      tool: 'schedule_control',
      args: {
        ...body,
        project,
        target_kind: typeof body.target_kind === 'string' ? body.target_kind : 'schedule',
        action,
        id: scheduleId,
      },
    };
  }

  const eventTriggerMatch = /^\/event-triggers(?:\/([^/]+)(?:\/(pause|resume|delete|rollback-script|apply-script-proposal|script-revisions))?)?$/.exec(tail);
  if (eventTriggerMatch) {
    const triggerId = eventTriggerMatch[1] ? decodeSegment(eventTriggerMatch[1]!, 'trigger_id') : undefined;
    const rawAction = eventTriggerMatch[2];
    if (!triggerId) {
      if (method === 'GET') {
        const view = url.searchParams.get('view') || undefined;
        const trigger_id = url.searchParams.get('trigger_id') || undefined;
        return {
          tool: 'event_trigger_list',
          args: {
            project,
            ...(view ? { view } : {}),
            ...(trigger_id ? { trigger_id } : {}),
            ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
            ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
          },
        };
      }
      if (method === 'POST' || method === 'PUT') {
        const body = await readJsonBody(req, maxBody, false);
        return { tool: 'event_trigger_save', args: { ...body, project }, ...(method === 'POST' ? { createdStatus: 201 } : {}) };
      }
      fail(405, 'method_not_allowed');
    }
    if (rawAction === 'script-revisions') {
      if (method !== 'GET') fail(405, 'method_not_allowed');
      return {
        tool: 'event_trigger_list',
        args: {
          project,
          view: 'script_revisions',
          trigger_id: triggerId,
          ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
          ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
        },
      };
    }
    if (!rawAction) {
      if (method === 'PUT') {
        const body = await readJsonBody(req, maxBody, false);
        return { tool: 'event_trigger_save', args: { ...body, project, id: triggerId } };
      }
      if (method === 'DELETE') {
        const body = await readJsonBody(req, DEFAULT_MAX_BODY, true);
        return { tool: 'event_trigger_control', args: { ...body, project, action: 'delete', id: triggerId } };
      }
      fail(405, 'method_not_allowed');
    }
    if (method !== 'POST') fail(405, 'method_not_allowed');
    const action = rawAction === 'rollback-script'
      ? 'rollback_script'
      : rawAction === 'apply-script-proposal'
        ? 'apply_script_proposal'
        : rawAction;
    const body = await readJsonBody(req, DEFAULT_MAX_BODY, true);
    return { tool: 'event_trigger_control', args: { ...body, project, action, id: triggerId } };
  }

  const automationRuleMatch = /^\/automation-rules(?:\/(reorder|runs|[^/]+)(?:\/(pause|resume|delete|rollback-script|apply-script-proposal|script-revisions))?)?$/.exec(tail);
  if (automationRuleMatch) {
    const seg = automationRuleMatch[1] ? decodeSegment(automationRuleMatch[1]!, 'rule_id') : undefined;
    const rawAction = automationRuleMatch[2];
    if (!seg) {
      if (method === 'GET') {
        const view = url.searchParams.get('view') || undefined;
        const rule_id = url.searchParams.get('rule_id') || undefined;
        const event_type = url.searchParams.get('event_type') || undefined;
        const rule_origin = url.searchParams.get('rule_origin') || undefined;
        const action_mode = url.searchParams.get('action_mode') || undefined;
        const source_kind = url.searchParams.get('source_kind') || undefined;
        const outcome_category = url.searchParams.get('outcome_category') || undefined;
        const status = url.searchParams.get('status') || undefined;
        return {
          tool: 'automation_rules_list',
          args: {
            project,
            ...(view ? { view } : {}),
            ...(rule_id ? { rule_id } : {}),
            ...(event_type ? { event_type } : {}),
            ...(rule_origin ? { rule_origin } : {}),
            ...(action_mode ? { action_mode } : {}),
            ...(source_kind ? { source_kind } : {}),
            ...(outcome_category ? { outcome_category } : {}),
            ...(status ? { status } : {}),
            ...(parseIntParam(url, 'from_ms') !== undefined ? { from_ms: parseIntParam(url, 'from_ms') } : {}),
            ...(parseIntParam(url, 'until_ms') !== undefined ? { until_ms: parseIntParam(url, 'until_ms') } : {}),
            ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
            ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
          },
        };
      }
      if (method === 'POST' || method === 'PUT') {
        const body = await readJsonBody(req, maxBody, false);
        return { tool: 'automation_rule_save', args: { ...body, project }, ...(method === 'POST' ? { createdStatus: 201 } : {}) };
      }
      fail(405, 'method_not_allowed');
    }
    if (seg === 'runs' && !rawAction) {
      if (method !== 'GET') fail(405, 'method_not_allowed');
      const rule_id = url.searchParams.get('rule_id') || undefined;
      const event_type = url.searchParams.get('event_type') || undefined;
      const source_kind = url.searchParams.get('source_kind') || undefined;
      const outcome_category = url.searchParams.get('outcome_category') || undefined;
      const status = url.searchParams.get('status') || undefined;
      return {
        tool: 'automation_rules_list',
        args: {
          project,
          view: 'runs',
          ...(rule_id ? { rule_id } : {}),
          ...(event_type ? { event_type } : {}),
          ...(source_kind ? { source_kind } : {}),
          ...(outcome_category ? { outcome_category } : {}),
          ...(status ? { status } : {}),
          ...(parseIntParam(url, 'from_ms') !== undefined ? { from_ms: parseIntParam(url, 'from_ms') } : {}),
          ...(parseIntParam(url, 'until_ms') !== undefined ? { until_ms: parseIntParam(url, 'until_ms') } : {}),
          ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
          ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
        },
      };
    }
    if (seg === 'reorder' && !rawAction) {
      if (method !== 'POST') fail(405, 'method_not_allowed');
      const body = await readJsonBody(req, maxBody, false);
      return { tool: 'automation_rule_reorder', args: { ...body, project } };
    }
    if (rawAction === 'script-revisions') {
      if (method !== 'GET') fail(405, 'method_not_allowed');
      return {
        tool: 'event_trigger_list',
        args: {
          project,
          view: 'script_revisions',
          trigger_id: seg,
          ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
          ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
        },
      };
    }
    if (rawAction) {
      if (method !== 'POST') fail(405, 'method_not_allowed');
      const action = rawAction === 'rollback-script'
        ? 'rollback_script'
        : rawAction === 'apply-script-proposal'
          ? 'apply_script_proposal'
          : rawAction;
      const body = await readJsonBody(req, DEFAULT_MAX_BODY, true);
      return { tool: 'event_trigger_control', args: { ...body, project, action, id: seg } };
    }
    if (method === 'PUT') {
      const body = await readJsonBody(req, maxBody, false);
      return { tool: 'automation_rule_save', args: { ...body, project, id: seg } };
    }
    if (method === 'DELETE') {
      const body = await readJsonBody(req, DEFAULT_MAX_BODY, true);
      return { tool: 'event_trigger_control', args: { ...body, project, action: 'delete', id: seg } };
    }
    fail(405, 'method_not_allowed');
  }

  const suggestionMatch = /^\/rule-suggestions(?:\/([^/]+)(?:\/(adopt|dismiss))?)?$/.exec(tail);
  if (suggestionMatch) {
    const suggestionId = suggestionMatch[1] ? decodeSegment(suggestionMatch[1]!, 'suggestion_id') : undefined;
    const action = suggestionMatch[2];
    if (!suggestionId) {
      if (method !== 'GET') fail(405, 'method_not_allowed');
      const status = url.searchParams.get('status') || undefined;
      const event_type = url.searchParams.get('event_type') || undefined;
      return {
        tool: 'rule_suggestions_list',
        args: {
          project,
          ...(status ? { status } : {}),
          ...(event_type ? { event_type } : {}),
          ...(parseBoolParam(url, 'refresh') !== undefined ? { refresh: parseBoolParam(url, 'refresh') } : {}),
          ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
          ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
        },
      };
    }
    if (!action) {
      if (method !== 'GET') fail(405, 'method_not_allowed');
      return { tool: 'rule_suggestions_list', args: { project, id: suggestionId } };
    }
    if (method !== 'POST') fail(405, 'method_not_allowed');
    const body = await readJsonBody(req, maxBody, true);
    return {
      tool: action === 'adopt' ? 'rule_suggestion_adopt' : 'rule_suggestion_dismiss',
      args: { ...body, project, id: suggestionId },
    };
  }

  if (tail === '/usage') {
    if (method !== 'GET') fail(405, 'method_not_allowed');
    return {
      tool: 'usage_get',
      args: {
        project,
        ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
        ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
      },
    };
  }

  if (tail === '/audit') {
    if (method !== 'GET') fail(405, 'method_not_allowed');
    return {
      tool: 'audit_list',
      args: {
        project,
        ...(parseIntParam(url, 'offset') !== undefined ? { offset: parseIntParam(url, 'offset') } : {}),
        ...(parseIntParam(url, 'limit') !== undefined ? { limit: parseIntParam(url, 'limit') } : {}),
      },
    };
  }

  return null;
}

/**
 * Serves `/api/agent/v1/*` (both standard Web API and MCP Streamable HTTP) using Personal Agent API
 * Bearer tokens (`Authorization: Bearer bpat_...`). Never accepts console session cookies and never
 * grants access to internal console `/api/*` endpoints.
 */
export function createAgentApiHttpHandler(options: AgentHttpHandlerOptions) {
  const { store, service, broker, resolveOrigin } = options;
  const version = options.version || '1.0.0';

  return async function handleAgentApiHttp(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (url.pathname !== '/api/agent/v1' && !url.pathname.startsWith('/api/agent/v1/')) {
      return false;
    }

    const method = req.method || 'GET';
    const path = url.pathname;

    // Public unauthenticated discovery document at GET /api/agent/v1
    if (path === '/api/agent/v1' && method === 'GET') {
      const origin = resolveOrigin(req).replace(/\/+$/, '');
      const wsOrigin = origin ? origin.replace(/^http(?=:\/\/|s:\/\/)/i, 'ws') : '';
      sendJson(res, 200, {
        api_version: 'v1',
        name: 'launchpad-agent-api',
        version,
        auth: {
          scheme: 'Bearer',
          token_prefix: 'bpat_',
          create_in_console: origin ? `${origin}/#/identity/agent-tokens` : '/#/identity/agent-tokens',
        },
        endpoints: {
          whoami: `${origin}/api/agent/v1/whoami`,
          tools: `${origin}/api/agent/v1/tools`,
          tool_call: `${origin}/api/agent/v1/tools/{name}`,
          project_media_upload: `${origin}/api/agent/v1/projects/{project}/media`,
          mcp: `${origin}/api/agent/v1/mcp`,
          events_subscriptions: `${origin}/api/agent/v1/events/subscriptions`,
          events_subscriptions_dry_run: `${origin}/api/agent/v1/events/subscriptions/dry-run`,
          events_inbox: `${origin}/api/agent/v1/events/inbox`,
          events_ack: `${origin}/api/agent/v1/events/ack`,
          events_ws: `${wsOrigin}/api/agent/v1/events/ws`,
          events_stream: `${origin}/api/agent/v1/events/stream`,
          bootstrap_doc: `${origin}/docs/agent-bootstrap.md`,
          docs: `${origin}/docs/agent-api.md`,
          skill_manifest: `${origin}/docs/agent-skill/manifest.json`,
          skill_md: `${origin}/docs/agent-skill/SKILL.md`,
          tools_reference: `${origin}/docs/agent-skill/references/tools.md`,
          workflows_reference: `${origin}/docs/agent-skill/references/workflows.md`,
          cli_script: `${origin}/docs/agent-skill/scripts/launchpad.py`,
          board_ingest: `${origin}/api/board-ingest/v1`,
        },
        scopes: AGENT_API_SCOPE_CATALOG,
      });
      return true;
    }

    // Real-time stream routes strictly reject tokens passed in URL query strings before auth.
    if (path === '/api/agent/v1/events/ws' || path === '/api/agent/v1/events/stream') {
      try {
        assertNoQueryToken(url);
      } catch (error) {
        const err = formatErrorPayload(error);
        sendJson(res, err.status, err.body);
        return true;
      }
      if (path === '/api/agent/v1/events/ws') {
        sendJson(
          res,
          426,
          { ok: false, error: 'websocket_upgrade_required' },
          { Upgrade: 'websocket', Connection: 'Upgrade' },
        );
        return true;
      }
    }

    let auth: AuthenticatedAgentToken;
    try {
      auth = await authenticateAgentToken(store, req.headers.authorization);
    } catch (error) {
      const err = formatErrorPayload(error);
      sendJson(res, err.status, err.body, {
        'WWW-Authenticate': 'Bearer realm="launchpad-agent-api"',
      });
      return true;
    }

    try {
      const mediaUploadMatch = /^\/api\/agent\/v1\/projects\/([^/]+)\/media$/.exec(path);
      if (mediaUploadMatch) {
        if (method !== 'POST') fail(405, 'method_not_allowed');
        const project = decodeSegment(mediaUploadMatch[1]!, 'project');
        // Authorize scope, project pinning, tasks.write, installation, public origin and current quota before reading bytes.
        let preflight;
        try {
          preflight = await service.prepareMediaUpload(auth, project);
        } catch (error) {
          req.resume();
          throw error;
        }
        const bytes = await readRawBody(req, AGENT_MEDIA_UPLOAD_LIMITS.max_bytes);
        const result = await service.storeMediaUpload(auth, preflight, bytes);
        sendJson(res, 201, { ok: true, tool: 'media_upload', result });
        return true;
      }

      if (path === '/api/agent/v1/events/stream') {
        if (!broker) return fail(503, 'agent_event_stream_unavailable');
        await broker.handleSse(req, res, url, auth);
        return true;
      }

      if (path === '/api/agent/v1/mcp') {
        await handleMcpRequest(req, res, auth, service, version);
        return true;
      }

      if (path === '/api/agent/v1/whoami') {
        if (method !== 'GET') fail(405, 'method_not_allowed');
        const result = await service.callTool(auth, 'whoami', {});
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      if (path === '/api/agent/v1/tools') {
        if (method !== 'GET') fail(405, 'method_not_allowed');
        const includeAll = parseBoolParam(url, 'all') === true;
        const category = (url.searchParams.get('category') || undefined) as AgentToolCategory | undefined;
        const scopeSet = new Set(auth.token.scopes);
        const list = (includeAll ? AGENT_TOOL_CATALOG : service.permittedTools(auth, category))
          .filter(tool => !category || tool.category === category)
          .map(tool => ({
            name: tool.name,
            title: tool.title,
            category: tool.category,
            scope: tool.scope,
            permitted: tool.scope === null || scopeSet.has(tool.scope),
            read_only: tool.read_only,
            destructive: tool.destructive,
            idempotent: tool.idempotent,
            description: tool.description,
            input_schema: tool.input_schema,
            invoke: { method: 'POST', path: `/api/agent/v1/tools/${tool.name}` },
            ...(tool.rest ? { rest: tool.rest } : {}),
          }));
        sendJson(res, 200, { ok: true, count: list.length, scopes: auth.token.scopes, tools: list });
        return true;
      }

      const toolMatch = /^\/api\/agent\/v1\/tools\/([a-z0-9_]+)$/.exec(path);
      if (toolMatch) {
        const toolName = toolMatch[1]!;
        if (method === 'GET') {
          const tool = AGENT_TOOL_MAP.get(toolName);
          if (!tool) return fail(404, 'agent_tool_not_found', 'tool');
          const permitted = tool.scope === null || auth.token.scopes.includes(tool.scope);
          sendJson(res, 200, {
            ok: true,
            tool: {
              ...tool,
              permitted,
              invoke: { method: 'POST', path: `/api/agent/v1/tools/${tool.name}` },
            },
          });
          return true;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req, needsLargeBody(path) ? LARGE_MAX_BODY : DEFAULT_MAX_BODY, true);
          const result = await service.callTool(auth, toolName, body, {
            idempotencyKey: idempotencyHeader(req),
          });
          sendJson(res, 200, { ok: true, tool: toolName, result });
          return true;
        }
        fail(405, 'method_not_allowed');
      }

      const alias = await matchRestAlias(req, method, url);
      if (alias) {
        const result = await service.callTool(auth, alias.tool, alias.args, {
          idempotencyKey: idempotencyHeader(req),
        });
        sendJson(res, alias.createdStatus ?? 200, { ok: true, tool: alias.tool, result });
        return true;
      }

      return fail(404, 'agent_endpoint_not_found');
    } catch (error) {
      const err = formatErrorPayload(error);
      sendJson(res, err.status, err.body);
      return true;
    }
  };
}

export const AGENT_SKILL_FILES: readonly { rel: string; urlPath: string; contentType: string; executable?: boolean }[] = [
  { rel: 'SKILL.md', urlPath: '/docs/agent-skill/SKILL.md', contentType: 'text/markdown; charset=utf-8' },
  { rel: 'references/tools.md', urlPath: '/docs/agent-skill/references/tools.md', contentType: 'text/markdown; charset=utf-8' },
  { rel: 'references/workflows.md', urlPath: '/docs/agent-skill/references/workflows.md', contentType: 'text/markdown; charset=utf-8' },
  { rel: 'scripts/launchpad.py', urlPath: '/docs/agent-skill/scripts/launchpad.py', contentType: 'text/x-python; charset=utf-8', executable: true },
];

/**
 * Renders a self-contained, instance-scoped bootstrap Markdown document at `/docs/agent-bootstrap.md`
 * so any external AI agent given a single URL and a Personal Agent API Token can immediately discover
 * endpoints, fetch detailed reference docs on demand, and invoke Launchpad tools safely.
 */
export function renderAgentBootstrapMarkdown(origin: string): string {
  const base = origin.replace(/\/+$/, '');
  const prefix = base || '';
  return [
    '# Launchpad Agent Bootstrap Guide',
    '',
    'This instance exposes a curated, permission-governed Agent API for external AI agents.',
    'All documentation and discovery URLs below are public unauthenticated `GET` endpoints; all API operations require a Personal Agent API Token (`bpat_...`).',
    '',
    `- **Instance Base URL**: \`${base || '<instance-origin>'}\``,
    `- **Web API Base**: \`${prefix}/api/agent/v1\``,
    `- **MCP Streamable HTTP**: \`${prefix}/api/agent/v1/mcp\``,
    `- **Token Management (Human Console)**: \`${prefix}/#/identity/agent-tokens\``,
    '',
    '## 1. Authentication & Safety Rules',
    '',
    '- Send `Authorization: Bearer <LAUNCHPAD_TOKEN>` on every `/api/agent/v1/*` request.',
    '- **Never print, log, commit, or embed the token** in shell output, repository files, knowledge notes, board scripts, or replies.',
    '- Never call internal console `/api/*` routes or attempt to mint/revoke tokens: Personal Agent API Tokens are intentionally restricted to `/api/agent/v1/*`.',
    '- Scopes are enforced server-side (`read`, `tasks`, `knowledge`, `board`, `config`) together with optional `project_ids` pinning and the token owner\'s live permissions.',
    '',
    '## 2. Start Immediately via Standard Web API (Zero Install)',
    '',
    '1. **Verify identity, scopes, and accessible projects** (always run first):',
    '   ```sh',
    `   curl -fsS "${prefix}/api/agent/v1/whoami" \\`,
    '     -H "Authorization: Bearer $LAUNCHPAD_TOKEN"',
    '   ```',
    '2. **List permitted tools and live JSON Schemas** (supports `?category=read|tasks|knowledge|board|config` or `?all=1`):',
    '   ```sh',
    `   curl -fsS "${prefix}/api/agent/v1/tools" \\`,
    '     -H "Authorization: Bearer $LAUNCHPAD_TOKEN"',
    '   ```',
    `   Fetch one tool\'s exact schema at \`GET ${prefix}/api/agent/v1/tools/<tool_name>\`.`,
    '3. **Invoke any tool** by sending its JSON arguments directly as the POST request body (pass `Idempotency-Key` when retrying writes):',
    '   ```sh',
    `   curl -fsS -X POST "${prefix}/api/agent/v1/tools/<tool_name>" \\`,
    '     -H "Authorization: Bearer $LAUNCHPAD_TOKEN" \\',
    '     -H "Content-Type: application/json" \\',
    '     -d \'{"project":"owner/repo"}\'',
    '   ```',
    '- Every project-scoped tool accepts `project` as either a numeric repository ID or `"owner/repo"`.',
    `- Ergonomic REST aliases also exist under \`${prefix}/api/agent/v1/projects/<project>/...\` (URL-encode \`/\` as \`%2F\` in path segments).`,
    '',
    '## 3. Alternative Transports & Real-Time Event Push (Same Token & Permissions)',
    '',
    `- **MCP Streamable HTTP**: \`POST ${prefix}/api/agent/v1/mcp\` with \`Authorization: Bearer <token>\` (stateless JSON-RPC 2.0: \`initialize\`, \`notifications/initialized\`, \`ping\`, \`tools/list\`, \`tools/call\`).`,
    `- **Personal Event Subscriptions & 48h Inbox** (\`read\` scope; self-service personal rules only, never writes project config or GitHub): manage subscriptions via \`GET/POST ${prefix}/api/agent/v1/events/subscriptions\`, \`PATCH/DELETE .../subscriptions/:id\`, \`POST .../subscriptions/dry-run\`; pull & ACK 48h backlog via \`GET ${prefix}/api/agent/v1/events/inbox\` and \`POST ${prefix}/api/agent/v1/events/ack\` (also exposed as MCP tools \`events_*\`).`,
    `- **Real-Time Push (Bearer header only; URL query tokens forbidden)**: WebSocket \`GET ${prefix}/api/agent/v1/events/ws?consumer_id=&after_seq=&subscription_id=\` (full-duplex \`hello\`/\`event\`/\`ack\`/\`ping\`/\`pong\`/\`closing\`) and SSE \`GET ${prefix}/api/agent/v1/events/stream\` (supports \`Last-Event-ID\` and 25s \`: keepalive\`).`,
    `- **Optional Local Skill & Zero-Dependency CLI**: fetch \`${prefix}/docs/agent-skill/manifest.json\` for exact file URLs and install command, or run \`${prefix}/docs/agent-skill/scripts/launchpad.py\` directly with Python 3.`,
    '',
    '## 4. On-Demand Documentation URLs (Unauthenticated `GET`)',
    '',
    `- Bootstrap guide (this document): \`${prefix}/docs/agent-bootstrap.md\``,
    `- Machine-readable API discovery JSON: \`${prefix}/api/agent/v1\``,
    `- Complete Agent API manual: \`${prefix}/docs/agent-api.md\``,
    `- Concise Agent Skill instructions: \`${prefix}/docs/agent-skill/SKILL.md\``,
    `- Curated tool catalog, REST aliases & error codes: \`${prefix}/docs/agent-skill/references/tools.md\``,
    `- End-to-end workflow examples (tasks, public boards, knowledge, OIDC): \`${prefix}/docs/agent-skill/references/workflows.md\``,
    `- Zero-dependency Python 3 CLI script: \`${prefix}/docs/agent-skill/scripts/launchpad.py\``,
    `- Installable Skill manifest JSON: \`${prefix}/docs/agent-skill/manifest.json\``,
    `- Public board GitHub Actions OIDC upload discovery JSON: \`${prefix}/api/board-ingest/v1\``,
    '',
    '## 5. Key Operating Rules',
    '',
    '- **Read before mutating**: fetch current `revision` / `expected_revision` / `expected_version` before modifying project config, Manager rules, knowledge files, skills, or schedules. On HTTP `409 management_revision_conflict`, re-read and retry explicitly.',
    '- **Public board custom static-site tabs**: always run `board_extension_run` with `mode: "dry_run"` and inspect `log_excerpt` before `mode: "publish"`.',
    '- **Governed tasks (`task_create`)**: provide `request` and `contract` (`goal`, `scope` array, non-empty `criteria` array, and `endpoint`: `"report"`, `"review"`, or `"reviewable_pull_request"`).',
    '- **Project secrets (`secrets_list` / `secrets_add`)**: metadata-only and add-only; never reads or overwrites existing secret plaintext.',
    '- **Hosted images (`media_upload`)**: upload PNG/JPEG/GIF/WebP up to 5 MiB as raw bytes to `POST ' + prefix + '/api/agent/v1/projects/<project>/media` (or run `launchpad.py media-upload <project> <file>`) and paste the returned Markdown. Prefer this over sending `content_base64` through a model. Anyone with the link can view the image even for private repositories, the link is returned only once and cannot be listed later, and `fetch_github_media` only resolves hosted images for the same repository, so upload to the project where it will be used. Check every screenshot for secrets or private content before uploading. If a reverse proxy fronts this instance, allow request bodies of at least 8 MiB.',
    '',
  ].join('\n');
}

/**
 * Serves public documentation and downloadable Agent Skill assets under `/docs/agent-bootstrap.md`,
 * `/docs/agent-api.md`, and `/docs/agent-skill/*` directly from the control plane image.
 */
export async function handleAgentSkillDocs(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  staticDirectory: string,
  resolveOrigin: (req: IncomingMessage) => string,
): Promise<boolean> {
  if ((req.method || 'GET') !== 'GET') return false;
  const path = url.pathname;
  const repoRoot = resolve(staticDirectory, '..');

  if (path === '/docs/agent-bootstrap.md') {
    const origin = resolveOrigin(req).replace(/\/+$/, '');
    const markdown = renderAgentBootstrapMarkdown(origin);
    res.writeHead(200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(markdown);
    return true;
  }

  if (path === '/docs/agent-api.md') {
    const bytes = await readFile(join(repoRoot, 'docs', 'agent-api.md'));
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(bytes);
    return true;
  }

  if (path === '/docs/agent-skill/manifest.json') {
    const origin = resolveOrigin(req).replace(/\/+$/, '');
    const files = AGENT_SKILL_FILES.map(entry => ({
      path: entry.rel,
      url: `${origin}${entry.urlPath}`,
      executable: Boolean(entry.executable),
    }));
    const installScript = [
      'mkdir -p ~/.agents/skills/launchpad/references ~/.agents/skills/launchpad/scripts',
      ...files.map(file => `curl -fsSL ${JSON.stringify(file.url)} -o ~/.agents/skills/launchpad/${file.path}`),
      'chmod +x ~/.agents/skills/launchpad/scripts/launchpad.py',
    ].join(' && ');
    sendJson(res, 200, {
      schema: 'launchpad.agent-skill/v1',
      name: 'launchpad',
      api_base: `${origin}/api/agent/v1`,
      mcp_url: `${origin}/api/agent/v1/mcp`,
      bootstrap_url: `${origin}/docs/agent-bootstrap.md`,
      docs_url: `${origin}/docs/agent-api.md`,
      files,
      install_command: installScript,
    });
    return true;
  }

  const skillFile = AGENT_SKILL_FILES.find(entry => entry.urlPath === path);
  if (skillFile) {
    const bytes = await readFile(join(repoRoot, 'agent-skill', 'launchpad', skillFile.rel));
    res.writeHead(200, { 'Content-Type': skillFile.contentType });
    res.end(bytes);
    return true;
  }

  return false;
}
