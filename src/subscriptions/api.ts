import { superAdmin, type Actor } from '../app/auth.js';
import { fail, fields, type Json } from '../core/security.js';
import { TaskError } from '../agent/common.js';
import { CliSubscriptionService } from './service.js';
import { isSubscriptionCli, type SubscriptionCli } from './types.js';

function mapServiceError(err: unknown): never {
  if (err instanceof TaskError) {
    const status = err.code === 'cli_subscription_binary_missing' ? 503
      : err.code === 'subscription_account_unavailable' || err.code === 'subscription_account_required' ? 409
      : 502;
    return fail(status, err.code, err.detail);
  }
  throw err;
}

/**
 * Generic CLI subscription pool API (`/api/cli-subscriptions*`).
 * - Super administrators can list all accounts, initiate/complete/cancel headless OAuth login, refresh quota/models,
 *   rename/enable/disable, and delete accounts.
 * - Project administrators / users with project access can read ONLY non-sensitive summaries of enabled accounts
 *   (label, email, status, quota & reset times, available models) for role binding. Credentials are never returned.
 */
export async function cliSubscriptionsApi(
  service: CliSubscriptionService,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
): Promise<Json | undefined> {
  const path = url.pathname;
  if (!path.startsWith('/api/cli-subscriptions')) return undefined;

  if (path === '/api/cli-subscriptions') {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    const cliParam = url.searchParams.get('cli');
    let cli: SubscriptionCli | undefined;
    if (cliParam) {
      if (!isSubscriptionCli(cliParam)) return fail(400, 'invalid_subscription_cli');
      cli = cliParam;
    }
    const isSuper = user.role === 'super_admin';
    if (!isSuper && (!Array.isArray(user.repositories) || user.repositories.length === 0)) {
      return fail(403, 'forbidden');
    }
    const supportedClis = service.supportedClisStatus();
    if (isSuper) {
      const accounts = await service.listAccounts({ cli });
      return {
        can_manage: true,
        supported_clis: supportedClis as unknown as Json,
        accounts: accounts as unknown as Json,
      };
    }
    const accounts = await service.listAccountSummaries(cli);
    return {
      can_manage: false,
      supported_clis: supportedClis as unknown as Json,
      accounts: accounts as unknown as Json,
    };
  }

  // All write & login endpoints are strictly super-admin only.
  superAdmin(user);

  if (path === '/api/cli-subscriptions/login/start') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    fields(input, ['cli', 'label', 'account_id']);
    const cli = input.cli === undefined ? 'antigravity_cli' : input.cli;
    if (!isSubscriptionCli(cli)) return fail(400, 'invalid_subscription_cli');
    if (input.label !== undefined && input.label !== null && (typeof input.label !== 'string' || input.label.length > 80)) {
      return fail(400, 'invalid_subscription_label');
    }
    if (input.account_id !== undefined && input.account_id !== null && typeof input.account_id !== 'string') {
      return fail(400, 'invalid_subscription_account_id');
    }
    try {
      const started = await service.startLogin(user.id, {
        cli,
        label: typeof input.label === 'string' ? input.label : null,
        account_id: typeof input.account_id === 'string' ? input.account_id : null,
      });
      return started as unknown as Json;
    } catch (err) {
      return mapServiceError(err);
    }
  }

  if (path === '/api/cli-subscriptions/login/complete') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    fields(input, ['session_id', 'code', 'label']);
    if (typeof input.session_id !== 'string' || !input.session_id.trim()) return fail(400, 'invalid_session_id');
    if (typeof input.code !== 'string' || !input.code.trim()) return fail(400, 'invalid_authorization_code');
    if (input.label !== undefined && input.label !== null && (typeof input.label !== 'string' || input.label.length > 80)) {
      return fail(400, 'invalid_subscription_label');
    }
    try {
      const account = await service.completeLogin(user.id, input.session_id.trim(), {
        code: input.code,
        label: typeof input.label === 'string' ? input.label : null,
      });
      return { account: account as unknown as Json };
    } catch (err) {
      return mapServiceError(err);
    }
  }

  if (path === '/api/cli-subscriptions/login/cancel') {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    fields(input, ['session_id']);
    if (typeof input.session_id !== 'string' || !input.session_id.trim()) return fail(400, 'invalid_session_id');
    const cancelled = service.cancelLogin(user.id, input.session_id.trim());
    return { ok: true, cancelled };
  }

  const refreshMatch = /^\/api\/cli-subscriptions\/([a-f0-9]{48})\/refresh$/.exec(path);
  if (refreshMatch) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    fields(input, ['force', 'include_models']);
    if (input.force !== undefined && typeof input.force !== 'boolean') return fail(400, 'invalid_field', 'force');
    if (input.include_models !== undefined && typeof input.include_models !== 'boolean') {
      return fail(400, 'invalid_field', 'include_models');
    }
    try {
      const account = await service.refreshAccount(refreshMatch[1]!, {
        force: input.force !== false,
        includeModels: input.include_models !== false,
      });
      return { account: account as unknown as Json };
    } catch (err) {
      return mapServiceError(err);
    }
  }

  const itemMatch = /^\/api\/cli-subscriptions\/([a-f0-9]{48})$/.exec(path);
  if (itemMatch) {
    const id = itemMatch[1]!;
    if (method === 'PATCH') {
      fields(input, ['label', 'enabled']);
      if (input.label !== undefined && (typeof input.label !== 'string' || !input.label.trim() || input.label.length > 80)) {
        return fail(400, 'invalid_subscription_label');
      }
      if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
        return fail(400, 'invalid_field', 'enabled');
      }
      if (input.label === undefined && input.enabled === undefined) {
        return fail(400, 'empty_patch');
      }
      const account = await service.updateAccount(id, {
        ...(input.label !== undefined ? { label: input.label } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      }, user.id);
      return { account: account as unknown as Json };
    }
    if (method === 'DELETE') {
      const deleted = await service.deleteAccount(id, user.id);
      if (!deleted) return fail(404, 'subscription_account_not_found');
      return { ok: true, id };
    }
    return fail(405, 'method_not_allowed');
  }

  return undefined;
}
