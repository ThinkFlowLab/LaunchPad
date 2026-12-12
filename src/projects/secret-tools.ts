import { HttpError, type Json } from '../core/security.js';
import type { Store } from '../storage/database.js';
import {
  addProjectSecretVariables,
  listProjectSecretEnvironments,
  projectSecretsConsolePath,
} from './secrets.js';

export const LIST_PROJECT_SECRETS_TOOL_NAME = 'list_project_secrets';
export const ADD_PROJECT_SECRETS_TOOL_NAME = 'add_project_secrets';

export const listProjectSecretsTool = {
  type: 'function',
  function: {
    name: LIST_PROJECT_SECRETS_TOOL_NAME,
    description: 'List configured project secret environments and variable metadata for this repository (plain values are included; secret values are never returned). On untrusted checkouts, only environments explicitly marked allow_untrusted_pr are shown.',
    parameters: {
      type: 'object',
      properties: {
        environment: {
          type: 'string',
          description: 'Optional environment name to filter by (case-insensitive).',
        },
      },
      additionalProperties: false,
    },
  },
};

export const addProjectSecretsTool = {
  type: 'function',
  function: {
    name: ADD_PROJECT_SECRETS_TOOL_NAME,
    description: 'Create a project secret environment or append variables to an existing environment on trusted checkouts. Omit `value` (or pass null) to register a pending placeholder that a human administrator can fill in securely via the console. Never overwrites already-filled variables and never returns secret values.',
    parameters: {
      type: 'object',
      properties: {
        environment: {
          type: 'string',
          description: 'Environment name (1-64 chars, letters/digits/._-, starting with letter or digit, e.g. staging, production).',
        },
        description: {
          type: 'string',
          description: 'Optional environment description (applied when creating a new environment).',
        },
        variables: {
          type: 'array',
          description: 'Variables to add to the environment (pass empty array to create an empty environment).',
          items: {
            type: 'object',
            properties: {
              name: {
                type: 'string',
                description: 'Variable name (letters/digits/underscore, starting with letter or underscore, e.g. API_KEY).',
              },
              description: {
                type: 'string',
                description: 'Optional description of the variable.',
              },
              is_secret: {
                type: 'boolean',
                description: 'True to encrypt and mask as a secret; false for a plain variable.',
              },
              value: {
                anyOf: [{ type: 'string' }, { type: 'null' }],
                description: 'Optional value. Omit or pass null to create a pending placeholder for human input in the console.',
              },
            },
            required: ['name', 'is_secret'],
            additionalProperties: false,
          },
        },
      },
      required: ['environment', 'variables'],
      additionalProperties: false,
    },
  },
};

export function projectSecretTools(trustedCheckout: boolean) {
  return trustedCheckout
    ? [listProjectSecretsTool, addProjectSecretsTool]
    : [listProjectSecretsTool];
}

export function isProjectSecretToolName(name: string): boolean {
  return name === LIST_PROJECT_SECRETS_TOOL_NAME || name === ADD_PROJECT_SECRETS_TOOL_NAME;
}

export async function executeProjectSecretTool(
  store: Store,
  repositoryId: string,
  taskId: string,
  trustedCheckout: boolean,
  name: string,
  args: Json,
  options: { allowAdd?: boolean } = {},
): Promise<Json> {
  try {
    if (name === LIST_PROJECT_SECRETS_TOOL_NAME) {
      const envFilter = typeof args?.environment === 'string' && args.environment.trim()
        ? args.environment.trim()
        : undefined;
      const environments = await listProjectSecretEnvironments(store, repositoryId, {
        trusted: trustedCheckout,
        environment: envFilter,
      });
      return {
        repository_id: repositoryId,
        trusted_checkout: trustedCheckout,
        console_path: projectSecretsConsolePath(repositoryId),
        environments,
      };
    }

    if (name === ADD_PROJECT_SECRETS_TOOL_NAME) {
      if (!trustedCheckout) {
        return {
          error: 'secret_untrusted_denied',
          detail: 'Creating or adding project secret environments and variables is disabled on untrusted checkouts.',
        };
      }
      if (options.allowAdd === false) {
        return {
          error: 'secret_add_forbidden',
          detail: 'This role cannot create or modify project secret environments or variables.',
        };
      }
      return await addProjectSecretVariables(store, repositoryId, args, `task:${taskId}`) as unknown as Json;
    }

    return { error: 'unknown_tool' };
  } catch (err) {
    if (err instanceof HttpError) {
      return {
        error: err.code,
        ...(err.field ? { field: err.field } : {}),
        ...(err.detail ? { detail: err.detail } : {}),
      };
    }
    return { error: 'secret_tool_failed' };
  }
}
