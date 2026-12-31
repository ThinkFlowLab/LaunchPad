import { HttpError, type Json } from '../core/security.js';
import {
  commands,
  describeManagementCommand,
  describeManagementQuery,
  queries,
  validate,
  validateManagementCommand,
  validateManagementQuery,
} from '../management/catalog.js';

export const PLATFORM_CALL_TOOL_NAME = 'platform_call';

/** True when a `platform_call` invocation is curated metadata discovery (`list`/`describe`) rather than an arbitrary `call` data response. */
export function isPlatformCallMetadataCall(name: string, args: unknown): boolean {
  if (name !== PLATFORM_CALL_TOOL_NAME || !args || typeof args !== 'object' || Array.isArray(args)) return false;
  const action = (args as Record<string, unknown>).action;
  return action === 'list' || action === 'describe';
}

/**
 * Builds the `platform_call` tool schema scoped to either the group assistant (full 9 domains) or the
 * management assistant (`query/*` and `management/*` catalog discovery & invocation alongside direct tools).
 * Keeps resident tool schema compact (~1.4 KB) while exposing exact schemas on demand via `describe` and
 * returning self-explanatory parameter guidance on validation failures.
 */
export function makePlatformCallTool(surface: 'group' | 'management' = 'group') {
  const isManagement = surface === 'management';
  return {
    type: 'function',
    function: {
      name: PLATFORM_CALL_TOOL_NAME,
      description: isManagement
        ? 'Unified LaunchPad management catalog and API tool covering authorized management queries (query/*) and commands (management/*). Workflow: action="list" (optional domain: "query" or "management") lists currently authorized operations; action="describe" with endpoint="query/<operation>" or "management/<operation>" returns exact JSON Schema and a valid call example; action="call" executes the operation directly (or pass the exact arguments to management_query / management_command). Invalid arguments return expected_arguments so you can fix them in one step. Only endpoints allowed by current live permissions and turn mode are visible or callable.'
        : 'Unified LaunchPad platform API for authorized management queries/commands, GitHub writes, project task mutations, Feishu cards/reply-targeting/progress/schedules/subscriptions/PR-merge, own tasks, media import/attachments, repo checkout, and feedback. Workflow: action="list" (optional domain) lists currently authorized endpoints; action="describe" with endpoint="<domain>/<name>" returns exact JSON Schema and a valid call example; action="call" executes with arguments. Invalid arguments return the endpoint schema so you can fix them in one step. Only endpoints allowed by current live permissions and turn mode are visible or callable. Read skill launchpad-tools/SKILL.md for domain guides.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'describe', 'call'],
            description: '"list" shows authorized endpoints; "describe" returns schema and example for one endpoint; "call" invokes it.',
          },
          domain: {
            type: 'string',
            maxLength: 64,
            description: isManagement
              ? 'Optional domain filter for action="list" ("query" or "management").'
              : 'Optional domain filter for action="list" (e.g. "query", "management", "github", "tasks", "feishu", "own_tasks", "media", "computer", "feedback").',
          },
          endpoint: {
            type: 'string',
            maxLength: 120,
            description: isManagement
              ? 'Target "<domain>/<name>" endpoint (required for "describe" and "call"), e.g. "query/get_effective_config" or "management/project.update".'
              : 'Target "<domain>/<name>" endpoint (required for "describe" and "call"), e.g. "github/write", "tasks/create", "feishu/card", "query/get_effective_config", "management/project.update".',
          },
          arguments: {
            type: 'object',
            description: 'Endpoint arguments object for action="call" matching the schema from action="describe".',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
  };
}

export const platformCallTool = makePlatformCallTool('group');

export interface PlatformCallContext {
  key: string;
  ownTaskId?: string;
}

export interface PlatformEndpointSpec {
  endpoint: string;
  domain: string;
  summary: string;
  description?: string;
  schema: () => Json;
  example?: () => Json;
  /** Evaluated live on every list/describe/call — never cached across permission or mode changes. */
  available: (ctx: PlatformCallContext) => boolean;
  /** Optional custom argument validator before execute; defaults to strict JSON Schema validation via `validate()`. */
  validateArgs?: (args: Json) => void;
  /** Set false when the underlying executor enforces its own permissive/custom validation and schema validation would over-reject. */
  validateSchema?: boolean;
  execute: (args: Json, ctx: PlatformCallContext) => Promise<unknown> | unknown;
}

function isValidationErrorCode(code: string): boolean {
  return /^(invalid_|unexpected_|missing_)/.test(code) || /(_invalid|_required)$/.test(code);
}

const TOP_LEVEL_FIELDS = new Set(['action', 'domain', 'endpoint', 'arguments']);

export function buildExpectedArgumentsHint(endpoint: string, schema: Json, example?: Json): Json {
  const required = Array.isArray(schema.required) ? schema.required : [];
  const properties = schema.properties && typeof schema.properties === 'object' ? Object.keys(schema.properties as Record<string, unknown>) : [];
  return {
    required,
    fields: properties,
    schema,
    ...(example !== undefined ? { example: { action: 'call', endpoint, arguments: example } } : {}),
  };
}

export function buildValidationErrorPayload(
  code: string,
  endpoint: string,
  schema: Json,
  example?: Json,
  detail?: unknown,
): Json {
  return {
    error: code,
    ...(detail !== undefined ? { detail } : {}),
    endpoint,
    hint: `Arguments did not match ${endpoint}. Review expected_arguments below or call platform_call with action="describe" and endpoint="${endpoint}".`,
    expected_arguments: buildExpectedArgumentsHint(endpoint, schema, example),
  };
}

/** Extracts a concise single-sentence summary from an existing tool definition description. */
export function shortToolSummary(description: string, maxLen = 160): string {
  const normalized = description.replace(/\s+/g, ' ').trim();
  const firstSentence = normalized.split(/(?<=[.!?。！？])\s+/)[0] ?? normalized;
  return firstSentence.length <= maxLen ? firstSentence : firstSentence.slice(0, maxLen - 1).trimEnd() + '…';
}

/**
 * Shared dispatcher used by both Feishu group assistants and the management assistant.
 * Every security, permission, read-only, and own-task boundary is evaluated live through each endpoint's
 * `available` predicate and underlying single-source executor — zero authorization logic is duplicated here.
 */
export class PlatformCallDispatcher {
  private readonly byEndpoint = new Map<string, PlatformEndpointSpec>();

  constructor(private readonly endpoints: readonly PlatformEndpointSpec[]) {
    for (const spec of endpoints) {
      if (this.byEndpoint.has(spec.endpoint)) {
        throw new Error(`Duplicate platform_call endpoint: ${spec.endpoint}`);
      }
      this.byEndpoint.set(spec.endpoint, spec);
    }
  }

  availableEndpoints(ctx: PlatformCallContext): PlatformEndpointSpec[] {
    return this.endpoints.filter(spec => spec.available(ctx));
  }

  hasEndpoint(endpoint: string): boolean {
    return this.byEndpoint.has(endpoint);
  }

  /**
   * Returns a strictly allowlisted timeline step name for `channel_service_events.name` so console
   * timelines distinguish endpoints (`platform_call:tasks/create`, `platform_call:list`) without ever
   * persisting untrusted strings or tool arguments.
   */
  recordedStepName(rawArgs: unknown): string {
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return PLATFORM_CALL_TOOL_NAME;
    const input = rawArgs as Record<string, unknown>;
    const endpoint = typeof input.endpoint === 'string' ? input.endpoint.trim() : '';
    if (endpoint && this.byEndpoint.has(endpoint)) return `${PLATFORM_CALL_TOOL_NAME}:${endpoint}`;
    if (input.action === 'list') return `${PLATFORM_CALL_TOOL_NAME}:list`;
    return PLATFORM_CALL_TOOL_NAME;
  }

  async execute(rawArgs: unknown, ctx: PlatformCallContext): Promise<unknown> {
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
      return {
        error: 'invalid_arguments',
        detail: 'platform_call requires an object with action ("list", "describe", or "call").',
      };
    }
    const input = rawArgs as Record<string, unknown>;
    for (const key of Object.keys(input)) {
      if (!TOP_LEVEL_FIELDS.has(key)) {
        return {
          error: 'invalid_arguments',
          detail: `Unexpected field "${key}" on platform_call. Allowed top-level fields: action, domain, endpoint, arguments.`,
        };
      }
    }

    const action = typeof input.action === 'string' ? input.action.trim() : '';
    if (action !== 'list' && action !== 'describe' && action !== 'call') {
      return {
        error: 'invalid_arguments',
        detail: 'action must be one of "list", "describe", or "call".',
      };
    }

    if (action === 'list') {
      if (input.domain !== undefined && typeof input.domain !== 'string') {
        return { error: 'invalid_arguments', detail: 'domain must be a string.' };
      }
      const allowed = this.availableEndpoints(ctx);
      const domains = [...new Set(allowed.map(e => e.domain))];
      const requestedDomain = typeof input.domain === 'string' ? input.domain.trim().toLowerCase() : '';
      const filtered = requestedDomain ? allowed.filter(e => e.domain.toLowerCase() === requestedDomain) : allowed;
      return {
        domains,
        ...(requestedDomain ? { domain: requestedDomain } : {}),
        total: filtered.length,
        endpoints: filtered.map(e => ({
          endpoint: e.endpoint,
          domain: e.domain,
          summary: e.summary,
        })),
        hint: 'Call platform_call with action="describe" and endpoint="<domain>/<name>" for exact JSON Schema and call example.',
      };
    }

    const endpoint = typeof input.endpoint === 'string' ? input.endpoint.trim() : '';
    if (!endpoint) {
      return {
        error: 'invalid_arguments',
        detail: `endpoint is required for action="${action}". Call action="list" to see authorized endpoints.`,
      };
    }

    const spec = this.byEndpoint.get(endpoint);
    if (!spec || !spec.available(ctx)) {
      return {
        error: 'tool_not_allowed',
        endpoint,
        detail: 'This endpoint is not available or not authorized in the current turn. Call platform_call with action="list" to inspect currently authorized endpoints.',
      };
    }

    if (action === 'describe') {
      const schema = spec.schema();
      const example = spec.example?.();
      return {
        endpoint: spec.endpoint,
        domain: spec.domain,
        summary: spec.summary,
        ...(spec.description ? { description: spec.description } : {}),
        arguments_schema: schema,
        ...(example !== undefined ? { example: { action: 'call', endpoint: spec.endpoint, arguments: example } } : {}),
      };
    }

    // action === 'call'
    const schema = spec.schema();
    const example = spec.example?.();
    const requiredFields = Array.isArray(schema.required) ? (schema.required as string[]) : [];
    let callArgs: Json;
    if (input.arguments === undefined) {
      if (requiredFields.length > 0) {
        return buildValidationErrorPayload(
          'invalid_arguments',
          spec.endpoint,
          schema,
          example,
          `Missing arguments object. Required fields: ${requiredFields.join(', ')}.`,
        );
      }
      callArgs = {};
    } else if (!input.arguments || typeof input.arguments !== 'object' || Array.isArray(input.arguments)) {
      return buildValidationErrorPayload(
        'invalid_arguments',
        spec.endpoint,
        schema,
        example,
        'arguments must be a JSON object.',
      );
    } else {
      callArgs = input.arguments as Json;
    }

    try {
      if (spec.validateArgs) {
        spec.validateArgs(callArgs);
      } else if (spec.validateSchema !== false) {
        validate(schema, callArgs);
      }
    } catch (error) {
      if (error instanceof HttpError && error.status === 400) {
        return buildValidationErrorPayload(error.code, spec.endpoint, schema, example, error.detail);
      }
      throw error;
    }

    try {
      const result = await spec.execute(callArgs, ctx);
      if (
        result
        && typeof result === 'object'
        && !Array.isArray(result)
        && typeof (result as Record<string, unknown>).error === 'string'
        && isValidationErrorCode(String((result as Record<string, unknown>).error))
        && !(result as Record<string, unknown>).expected_arguments
      ) {
        return {
          ...(result as Record<string, unknown>),
          endpoint: spec.endpoint,
          hint: `Arguments did not match ${spec.endpoint}. Review expected_arguments below or call platform_call with action="describe" and endpoint="${spec.endpoint}".`,
          expected_arguments: buildExpectedArgumentsHint(spec.endpoint, schema, example),
        };
      }
      return result;
    } catch (error) {
      if (error instanceof HttpError && error.status === 400 && isValidationErrorCode(error.code)) {
        return buildValidationErrorPayload(error.code, spec.endpoint, schema, example, error.detail);
      }
      throw error;
    }
  }
}

export interface ManagementPlatformEndpointOptions {
  allowQuery: (operation: string, ctx: PlatformCallContext) => boolean;
  allowCommand: (operation: string, ctx: PlatformCallContext) => boolean;
  executeQuery: (operation: string, target: Json, args: Json, ctx: PlatformCallContext) => Promise<unknown>;
  executeCommand: (operation: string, target: Json, args: Json, expectedRevision: string, ctx: PlatformCallContext) => Promise<unknown>;
  /** Set true on project-scoped surfaces (such as Feishu groups) where every query execution requires `target.project_id`. */
  requireProjectTarget?: boolean;
}

/**
 * Registers all `query/<op>` and `management/<op>` endpoints from the single authoritative `src/management/catalog.ts`.
 * Shared by both group assistants and the management assistant.
 */
export function buildManagementPlatformEndpoints(options: ManagementPlatformEndpointOptions): PlatformEndpointSpec[] {
  const endpoints: PlatformEndpointSpec[] = [];

  for (const op of queries) {
    const described = describeManagementQuery(op, { requireProjectTarget: options.requireProjectTarget })!;
    endpoints.push({
      endpoint: `query/${op}`,
      domain: 'query',
      summary: described.summary,
      schema: () => described.schema,
      example: () => described.example,
      available: ctx => options.allowQuery(op, ctx),
      validateSchema: false,
      validateArgs: args => {
        const target = (args.target === undefined ? {} : args.target) as Json;
        const innerArgs = (args.arguments === undefined ? {} : args.arguments) as Json;
        for (const key of Object.keys(args)) {
          if (key !== 'target' && key !== 'arguments') {
            throw new HttpError(400, 'unexpected_management_field', undefined, { message: `Unexpected field "${key}". Use { target, arguments }.` });
          }
        }
        validateManagementQuery({ operation: op, target, arguments: innerArgs });
        validate(described.schema, { target, arguments: innerArgs });
      },
      execute: (args, ctx) => options.executeQuery(op, (args.target ?? {}) as Json, (args.arguments ?? {}) as Json, ctx),
    });
  }

  for (const op of Object.keys(commands)) {
    const described = describeManagementCommand(op)!;
    endpoints.push({
      endpoint: `management/${op}`,
      domain: 'management',
      summary: described.summary,
      description: described.description,
      schema: () => described.schema,
      example: () => described.example,
      available: ctx => options.allowCommand(op, ctx),
      validateSchema: false,
      validateArgs: args => {
        for (const key of Object.keys(args)) {
          if (key !== 'target' && key !== 'arguments' && key !== 'expected_revision') {
            throw new HttpError(400, 'unexpected_management_field', undefined, { message: `Unexpected field "${key}". Use { target, arguments, expected_revision }.` });
          }
        }
        validateManagementCommand({
          operation: op,
          target: args.target,
          arguments: args.arguments,
          expected_revision: args.expected_revision,
        });
      },
      execute: (args, ctx) => options.executeCommand(
        op,
        args.target as Json,
        args.arguments as Json,
        String(args.expected_revision),
        ctx,
      ),
    });
  }

  return endpoints;
}
