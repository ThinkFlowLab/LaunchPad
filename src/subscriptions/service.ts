import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Store } from '../storage/database.js';
import { fail, randomId } from '../core/security.js';
import { TaskError } from '../agent/common.js';
import { DEFAULT_AGENT_TOOLS_ROOT, inspectCliAvailability, selectCompatibleCliVersion } from '../harness/agent-tools.js';
import {
  extractOAuthUrl,
  normalizeAuthCodeInput,
  parseAntigravityModelsOutput,
  parseAntigravityTokenDir,
  parseAntigravityUsageJson,
  probeAntigravityAcpModels,
  writeAntigravityTokenDir,
} from './antigravity.js';
import {
  isSubscriptionCli,
  SUBSCRIPTION_CLIS,
  subscriptionCliName,
  type AntigravityAccountContainerMetadata,
  type SealedSubscriptionCredentials,
  type SubscriptionAccountStatus,
  type SubscriptionAccountSummary,
  type SubscriptionAccountView,
  type SubscriptionCli,
  type SubscriptionCliInfo,
  type SubscriptionLoginStartResult,
  type SubscriptionModelOption,
  type UsageSnapshot,
} from './types.js';

const MAX_CONCURRENT_LOGIN_SESSIONS = 8;
const DEFAULT_LOGIN_TTL_MS = 10 * 60_000;
const DEFAULT_USAGE_CACHE_TTL_MS = 60_000;
const TOKEN_REFRESH_LEAD_MS = 5 * 60_000;
const LOGIN_URL_WAIT_MS = 15_000;
const LOGIN_COMPLETE_WAIT_MS = 45_000;
const COMMAND_TIMEOUT_MS = 45_000;

export interface CliCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface CliLoginProcess {
  readonly authUrl: string;
  complete(code: string, timeoutMs: number): Promise<CliCommandResult>;
  cancel(): void;
}

export interface CliSubscriptionServiceOptions {
  store: Store;
  toolsRoot?: string;
  resolveBinary?: (cli: SubscriptionCli) => string | null;
  /** Injectable runner for headless CLI commands (`usage --json`, `models`) in tests. */
  runCliCommand?: (binary: string, args: string[], homeDir: string, timeoutMs: number) => Promise<CliCommandResult>;
  /** Injectable ACP model/effort catalog prober (`agy acp` `configOptions`) in tests. */
  probeAcpModels?: (binary: string, homeDir: string, timeoutMs: number) => Promise<SubscriptionModelOption[] | null>;
  /** Injectable login spawner for `login --no-browser` in tests. */
  startCliLogin?: (binary: string, homeDir: string, timeoutMs: number) => Promise<CliLoginProcess>;
  clock?: () => number;
  usageCacheTtlMs?: number;
  loginSessionTtlMs?: number;
  onAccountDisabledOrDeleted?: (accountId: string) => void;
}

interface ActiveLoginSession {
  id: string;
  cli: SubscriptionCli;
  actorId: string;
  label: string | null;
  accountId: string | null;
  tmpHome: string;
  proc: CliLoginProcess;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  completing: boolean;
}

export interface FreshAccessTokenResult {
  accountId: string;
  accessToken: string;
  expiresAt: string | null;
  metadata: AntigravityAccountContainerMetadata;
}

function isoOrNull(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function safeJsonParse<T>(raw: unknown): T | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function sanitizeErrorDetail(raw: string): string {
  const cleaned = raw
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/1\/\/[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 300) || '操作失败';
}

function isolatedCliEnv(homeDir: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: homeDir,
    XDG_CONFIG_HOME: join(homeDir, '.config'),
    XDG_CACHE_HOME: join(homeDir, '.cache'),
    XDG_DATA_HOME: join(homeDir, '.local', 'share'),
    TMPDIR: join(homeDir, 'tmp'),
    LANG: 'C.UTF-8',
    DBUS_SESSION_BUS_ADDRESS: '',
    ...(process.env.HTTP_PROXY ? { HTTP_PROXY: process.env.HTTP_PROXY } : {}),
    ...(process.env.HTTPS_PROXY ? { HTTPS_PROXY: process.env.HTTPS_PROXY } : {}),
    ...(process.env.NO_PROXY ? { NO_PROXY: process.env.NO_PROXY } : {}),
    ...(process.env.http_proxy ? { http_proxy: process.env.http_proxy } : {}),
    ...(process.env.https_proxy ? { https_proxy: process.env.https_proxy } : {}),
    ...(process.env.no_proxy ? { no_proxy: process.env.no_proxy } : {}),
  };
}

function defaultRunCliCommand(binary: string, args: string[], homeDir: string, timeoutMs: number): Promise<CliCommandResult> {
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn(binary, args, {
      cwd: homeDir,
      env: isolatedCliEnv(homeDir),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(() => rejectDone(new Error('cli_command_timeout')));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', chunk => {
      if (stdout.length < 2 * 1024 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < 512 * 1024) stderr += chunk.toString('utf8');
    });
    child.once('error', err => finish(() => rejectDone(err)));
    child.once('exit', code => finish(() => resolveDone({ exitCode: code, stdout, stderr })));
  });
}

function defaultStartCliLogin(binary: string, homeDir: string, urlTimeoutMs: number): Promise<CliLoginProcess> {
  return new Promise((resolveStart, rejectStart) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(binary, ['--no-server', 'login', '--no-browser'], {
        cwd: homeDir,
        env: isolatedCliEnv(homeDir),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      rejectStart(err);
      return;
    }

    let combined = '';
    let stdout = '';
    let stderr = '';
    let started = false;
    let exited = false;
    let exitCode: number | null = null;
    const exitWaiters: Array<(res: CliCommandResult) => void> = [];

    const resolveExit = () => {
      const res = { exitCode, stdout, stderr };
      while (exitWaiters.length) exitWaiters.shift()!(res);
    };

    const urlTimer = setTimeout(() => {
      if (started) return;
      started = true;
      try { child.kill('SIGKILL'); } catch {}
      rejectStart(new Error('oauth_url_timeout'));
    }, urlTimeoutMs);
    urlTimer.unref?.();

    const maybeEmitUrl = () => {
      if (started) return;
      const url = extractOAuthUrl(combined);
      if (!url) return;
      started = true;
      clearTimeout(urlTimer);
      resolveStart({
        authUrl: url,
        complete(code: string, timeoutMs: number): Promise<CliCommandResult> {
          if (exited) return Promise.resolve({ exitCode, stdout, stderr });
          return new Promise((ok, no) => {
            const doneTimer = setTimeout(() => {
              try { child.kill('SIGKILL'); } catch {}
              no(new Error('login_complete_timeout'));
            }, timeoutMs);
            doneTimer.unref?.();
            exitWaiters.push(res => {
              clearTimeout(doneTimer);
              ok(res);
            });
            try {
              child.stdin.write(code + '\n');
              child.stdin.end();
            } catch (writeErr) {
              clearTimeout(doneTimer);
              no(writeErr);
            }
          });
        },
        cancel() {
          try { child.kill('SIGTERM'); } catch {}
          setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1000).unref?.();
        },
      });
    };

    child.stdout.on('data', chunk => {
      const str = chunk.toString('utf8');
      if (stdout.length < 512 * 1024) stdout += str;
      if (!started && combined.length < 64 * 1024) combined += str;
      maybeEmitUrl();
    });
    child.stderr.on('data', chunk => {
      const str = chunk.toString('utf8');
      if (stderr.length < 512 * 1024) stderr += str;
      if (!started && combined.length < 64 * 1024) combined += str;
      maybeEmitUrl();
    });
    child.stdin.on('error', () => {});
    child.once('error', err => {
      clearTimeout(urlTimer);
      if (!started) {
        started = true;
        rejectStart(err);
      } else {
        exited = true;
        exitCode = 1;
        stderr += `\n${err.message}`;
        resolveExit();
      }
    });
    child.once('exit', code => {
      clearTimeout(urlTimer);
      exited = true;
      exitCode = code;
      if (!started) {
        started = true;
        rejectStart(new Error(sanitizeErrorDetail(stderr || stdout || `login_exited_${code}`)));
      } else {
        resolveExit();
      }
    });
  });
}

function rowToAccountView(row: Record<string, any>): SubscriptionAccountView {
  const enabled = row.enabled === true || row.enabled === 1;
  const rawStatus = String(row.status || 'active') as SubscriptionAccountStatus;
  const status: SubscriptionAccountStatus = !enabled
    ? 'disabled'
    : (['active', 'expired', 'error', 'disabled'].includes(rawStatus) ? rawStatus : 'active');
  return {
    id: String(row.id),
    cli: String(row.cli) as SubscriptionCli,
    label: String(row.label),
    email: typeof row.email === 'string' && row.email ? row.email : null,
    auth_method: typeof row.auth_method === 'string' && row.auth_method ? row.auth_method : null,
    user_tier: typeof row.user_tier === 'string' && row.user_tier ? row.user_tier : null,
    status,
    status_detail: typeof row.status_detail === 'string' && row.status_detail ? row.status_detail : null,
    enabled,
    token_expires_at: isoOrNull(row.token_expires_at),
    usage: safeJsonParse<UsageSnapshot>(row.usage_snapshot_json),
    usage_checked_at: isoOrNull(row.usage_checked_at),
    models: safeJsonParse<SubscriptionModelOption[]>(row.models_snapshot_json) ?? [],
    models_checked_at: isoOrNull(row.models_checked_at),
    created_by: String(row.created_by || ''),
    created_at: isoOrNull(row.created_at) ?? new Date(0).toISOString(),
    updated_at: isoOrNull(row.updated_at) ?? new Date(0).toISOString(),
  };
}

export function accountViewToSummary(view: SubscriptionAccountView): SubscriptionAccountSummary {
  return {
    id: view.id,
    cli: view.cli,
    label: view.label,
    email: view.email,
    user_tier: view.user_tier,
    status: view.status,
    usage: view.usage,
    usage_checked_at: view.usage_checked_at,
    models: view.models,
    models_checked_at: view.models_checked_at,
  };
}

export function accountContainerMetadata(row: Record<string, any>): AntigravityAccountContainerMetadata {
  return {
    auth_method: typeof row.auth_method === 'string' && row.auth_method.trim() ? row.auth_method.trim() : 'consumer',
    email: typeof row.email === 'string' && row.email.trim() ? row.email.trim() : null,
    project_id: typeof row.project_id === 'string' && row.project_id.trim() ? row.project_id.trim() : null,
    region: typeof row.region === 'string' && row.region.trim() ? row.region.trim() : null,
    user_tier: typeof row.user_tier === 'string' && row.user_tier.trim() ? row.user_tier.trim() : null,
  };
}

/**
 * Platform-level multi-account CLI subscription pool service.
 * Stores OAuth credentials encrypted with `SecretBox` (AES-256-GCM + AAD `cli-subscription:<id>`) in PostgreSQL,
 * runs headless login / native token refresh / usage / models queries in ephemeral `0700` temp directories on the
 * control plane, and serves refreshed access tokens to the UDS passthrough relay via per-account single-flight locks.
 */
export class CliSubscriptionService {
  readonly store: Store;
  private readonly toolsRoot: string;
  private readonly customResolveBinary?: (cli: SubscriptionCli) => string | null;
  private readonly runCliCommand: (binary: string, args: string[], homeDir: string, timeoutMs: number) => Promise<CliCommandResult>;
  private readonly probeAcpModels: (binary: string, homeDir: string, timeoutMs: number) => Promise<SubscriptionModelOption[] | null>;
  private readonly startCliLogin: (binary: string, homeDir: string, timeoutMs: number) => Promise<CliLoginProcess>;
  private readonly clock: () => number;
  private readonly usageCacheTtlMs: number;
  private readonly loginSessionTtlMs: number;
  private readonly onAccountDisabledOrDeleted?: (accountId: string) => void;

  private readonly loginSessions = new Map<string, ActiveLoginSession>();
  private readonly refreshInFlight = new Map<string, Promise<FreshAccessTokenResult>>();
  private readonly usageInFlight = new Map<string, Promise<SubscriptionAccountView>>();
  private readonly modelsInFlight = new Map<string, Promise<SubscriptionAccountView>>();

  constructor(options: CliSubscriptionServiceOptions) {
    this.store = options.store;
    this.toolsRoot = options.toolsRoot ?? process.env.BOT_AGENT_TOOLS_DIR ?? DEFAULT_AGENT_TOOLS_ROOT;
    this.customResolveBinary = options.resolveBinary;
    this.runCliCommand = options.runCliCommand ?? defaultRunCliCommand;
    this.probeAcpModels = options.probeAcpModels
      ?? ((binary, homeDir, timeoutMs) => probeAntigravityAcpModels(binary, homeDir, isolatedCliEnv(homeDir), timeoutMs));
    this.startCliLogin = options.startCliLogin ?? defaultStartCliLogin;
    this.clock = options.clock ?? (() => Date.now());
    this.usageCacheTtlMs = options.usageCacheTtlMs ?? DEFAULT_USAGE_CACHE_TTL_MS;
    this.loginSessionTtlMs = options.loginSessionTtlMs ?? DEFAULT_LOGIN_TTL_MS;
    this.onAccountDisabledOrDeleted = options.onAccountDisabledOrDeleted;
  }

  resolveBinary(cli: SubscriptionCli): string | null {
    if (this.customResolveBinary) return this.customResolveBinary(cli);
    if (cli === 'antigravity_cli') {
      const envBin = process.env.BOT_ANTIGRAVITY_CLI_BIN?.trim();
      if (envBin && existsSync(envBin)) return envBin;
      try {
        return selectCompatibleCliVersion(this.toolsRoot, 'antigravity_cli').host_executable;
      } catch {
        return null;
      }
    }
    return null;
  }

  supportedClisStatus(): SubscriptionCliInfo[] {
    return SUBSCRIPTION_CLIS.map(cli => {
      const envBin = cli === 'antigravity_cli' ? process.env.BOT_ANTIGRAVITY_CLI_BIN?.trim() : '';
      const hasEnvBin = Boolean(envBin && existsSync(envBin));
      const toolStatus = inspectCliAvailability(this.toolsRoot, cli);
      const customBin = this.customResolveBinary ? this.customResolveBinary(cli) : null;
      const installed = Boolean(customBin || hasEnvBin || toolStatus.available);
      return {
        cli,
        name: subscriptionCliName(cli),
        installed,
        selected_version: toolStatus.selected_version ?? (installed ? 'custom' : null),
      };
    });
  }

  private requireBinary(cli: SubscriptionCli): string {
    const bin = this.resolveBinary(cli);
    if (!bin) {
      throw new TaskError(
        'cli_subscription_binary_missing',
        'waiting_configuration',
        `尚未在工具卷中安装 ${subscriptionCliName(cli)}，请先到「系统设置 → 工作电脑与工具 → Agent CLI 工具卷」安装后再登录。`,
      );
    }
    return bin;
  }

  private createEphemeralHome(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), `bot-clisub-${prefix}-`));
    return dir;
  }

  private removeEphemeralHome(dir: string): void {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }

  async listAccounts(options: { cli?: SubscriptionCli; enabledOnly?: boolean } = {}): Promise<SubscriptionAccountView[]> {
    const sql = this.store.pg.sql;
    const rows = options.cli && options.enabledOnly
      ? await sql`SELECT * FROM cli_subscription_accounts WHERE cli=${options.cli} AND enabled=true ORDER BY created_at ASC, id ASC`
      : options.cli
        ? await sql`SELECT * FROM cli_subscription_accounts WHERE cli=${options.cli} ORDER BY created_at ASC, id ASC`
        : options.enabledOnly
          ? await sql`SELECT * FROM cli_subscription_accounts WHERE enabled=true ORDER BY created_at ASC, id ASC`
          : await sql`SELECT * FROM cli_subscription_accounts ORDER BY created_at ASC, id ASC`;
    return rows.map(rowToAccountView);
  }

  async listAccountSummaries(cli?: SubscriptionCli): Promise<SubscriptionAccountSummary[]> {
    const accounts = await this.listAccounts({ cli, enabledOnly: true });
    return accounts.map(accountViewToSummary);
  }

  async getAccount(id: string): Promise<SubscriptionAccountView | null> {
    const [row] = await this.store.pg.sql`SELECT * FROM cli_subscription_accounts WHERE id=${id}`;
    return row ? rowToAccountView(row) : null;
  }

  async resolveAccountForRun(cli: SubscriptionCli, explicitAccountId?: string | null): Promise<{
    account: SubscriptionAccountView;
    metadata: AntigravityAccountContainerMetadata;
  }> {
    const sql = this.store.pg.sql;
    if (explicitAccountId && explicitAccountId.trim()) {
      const id = explicitAccountId.trim();
      const [row] = await sql`SELECT * FROM cli_subscription_accounts WHERE id=${id} AND cli=${cli}`;
      if (!row) {
        throw new TaskError('subscription_account_unavailable', 'waiting_configuration', `指定的 ${subscriptionCliName(cli)} 订阅账号不存在。`);
      }
      if (row.enabled !== true && row.enabled !== 1) {
        throw new TaskError('subscription_account_unavailable', 'waiting_configuration', `订阅账号「${String(row.label)}」已停用，请启用或切换其他订阅账号。`);
      }
      return { account: rowToAccountView(row), metadata: accountContainerMetadata(row) };
    }
    const [row] = await sql`SELECT * FROM cli_subscription_accounts WHERE cli=${cli} AND enabled=true ORDER BY created_at ASC, id ASC LIMIT 1`;
    if (!row) {
      throw new TaskError(
        'subscription_account_required',
        'waiting_configuration',
        `尚未配置可用的 ${subscriptionCliName(cli)} 订阅账号，请平台管理员在「系统设置 → 共享模型 → CLI 订阅账号」中完成登录。`,
      );
    }
    return { account: rowToAccountView(row), metadata: accountContainerMetadata(row) };
  }

  private cleanupLoginSession(sessionId: string): void {
    const session = this.loginSessions.get(sessionId);
    if (!session) return;
    this.loginSessions.delete(sessionId);
    clearTimeout(session.timer);
    session.proc.cancel();
    this.removeEphemeralHome(session.tmpHome);
  }

  async startLogin(
    actorId: string,
    input: { cli: SubscriptionCli; label?: string | null; account_id?: string | null },
  ): Promise<SubscriptionLoginStartResult> {
    if (!isSubscriptionCli(input.cli)) return fail(400, 'invalid_subscription_cli');
    if (this.loginSessions.size >= MAX_CONCURRENT_LOGIN_SESSIONS) {
      return fail(429, 'subscription_login_sessions_full');
    }
    let accountId: string | null = null;
    if (input.account_id) {
      const existing = await this.getAccount(input.account_id);
      if (!existing || existing.cli !== input.cli) return fail(404, 'subscription_account_not_found');
      accountId = existing.id;
    }
    const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 80) : null;
    const binary = this.requireBinary(input.cli);
    const tmpHome = this.createEphemeralHome('login');

    let proc: CliLoginProcess;
    try {
      proc = await this.startCliLogin(binary, tmpHome, LOGIN_URL_WAIT_MS);
    } catch (err: any) {
      this.removeEphemeralHome(tmpHome);
      return fail(502, 'subscription_login_start_failed', sanitizeErrorDetail(String(err?.message || err)));
    }

    const sessionId = randomId();
    const expiresAt = this.clock() + this.loginSessionTtlMs;
    const timer = setTimeout(() => this.cleanupLoginSession(sessionId), this.loginSessionTtlMs);
    timer.unref?.();

    this.loginSessions.set(sessionId, {
      id: sessionId,
      cli: input.cli,
      actorId,
      label,
      accountId,
      tmpHome,
      proc,
      expiresAt,
      timer,
      completing: false,
    });

    return {
      session_id: sessionId,
      cli: input.cli,
      auth_url: proc.authUrl,
      expires_at: new Date(expiresAt).toISOString(),
      account_id: accountId,
    };
  }

  async completeLogin(
    actorId: string,
    sessionId: string,
    input: { code: string; label?: string | null },
  ): Promise<SubscriptionAccountView> {
    const session = this.loginSessions.get(sessionId);
    if (!session || session.actorId !== actorId) {
      return fail(404, 'subscription_login_session_not_found');
    }
    if (session.completing) {
      return fail(409, 'subscription_login_in_progress');
    }
    if (this.clock() > session.expiresAt) {
      this.cleanupLoginSession(sessionId);
      return fail(410, 'subscription_login_expired');
    }
    const code = normalizeAuthCodeInput(input.code);
    if (!code) {
      return fail(400, 'invalid_authorization_code');
    }

    session.completing = true;
    clearTimeout(session.timer);
    try {
      const result = await session.proc.complete(code, LOGIN_COMPLETE_WAIT_MS);
      const creds = parseAntigravityTokenDir(session.tmpHome);
      if (result.exitCode !== 0 || !creds || !creds.access_token) {
        const detail = sanitizeErrorDetail(result.stderr || result.stdout || `exit_${result.exitCode ?? 'unknown'}`);
        return fail(502, 'subscription_login_failed', detail);
      }

      const explicitLabel = typeof input.label === 'string' && input.label.trim()
        ? input.label.trim().slice(0, 80)
        : session.label;
      const nowIso = new Date(this.clock()).toISOString();
      const email = creds.id_token_email ?? null;
      const authMethod = creds.auth_method || 'consumer';
      const expiresAt = creds.expiry ? new Date(creds.expiry) : null;

      let accountId = session.accountId;
      if (accountId) {
        const existing = await this.getAccount(accountId);
        if (!existing) return fail(404, 'subscription_account_not_found');
        const sealed = this.store.secrets.seal(creds as unknown as Record<string, unknown>, 'cli-subscription:' + accountId);
        const nextLabel = explicitLabel ?? existing.label;
        await this.store.pg.transaction(async sql => {
          await sql`UPDATE cli_subscription_accounts
            SET label=${nextLabel}, email=${email ?? existing.email}, auth_method=${authMethod},
                project_id=${creds.project_id ?? null}, region=${creds.region ?? null}, user_tier=${creds.user_tier ?? existing.user_tier},
                status='active', status_detail=NULL, credentials_enc=${sealed}, token_expires_at=${expiresAt},
                updated_at=${nowIso}
            WHERE id=${accountId}`;
        });
        await this.store.changes.changed('cli_subscription_accounts');
        // Evict any in-flight refresh/usage/models jobs started under the previous credentials so
        // post-reauth refresh runs immediately with the new credentials rather than coalescing onto stale work.
        this.refreshInFlight.delete(accountId);
        this.usageInFlight.delete(accountId);
        this.modelsInFlight.delete(accountId);
        this.store.audit(actorId, 'cli_subscription.reauthenticated', `${session.cli}:${accountId}`);
      } else {
        accountId = randomId();
        const defaultLabel = explicitLabel || email || `${subscriptionCliName(session.cli)} 订阅账号`;
        const sealed = this.store.secrets.seal(creds as unknown as Record<string, unknown>, 'cli-subscription:' + accountId);
        await this.store.pg.transaction(async sql => {
          await sql`INSERT INTO cli_subscription_accounts
            (id, cli, label, email, auth_method, project_id, region, user_tier, status, status_detail, credentials_enc, token_expires_at, enabled, created_by, created_at, updated_at)
            VALUES (${accountId}, ${session.cli}, ${defaultLabel}, ${email}, ${authMethod}, ${creds.project_id ?? null}, ${creds.region ?? null}, ${creds.user_tier ?? null}, 'active', NULL, ${sealed}, ${expiresAt}, true, ${actorId}, ${nowIso}, ${nowIso})`;
        });
        await this.store.changes.changed('cli_subscription_accounts');
        this.store.audit(actorId, 'cli_subscription.created', `${session.cli}:${accountId}`);
      }

      // Best-effort initial quota & models snapshot so the UI immediately shows remaining quota and selectable models.
      await this.refreshAccount(accountId, { force: true, includeModels: true }).catch(() => {});
      const finalView = await this.getAccount(accountId);
      if (!finalView) return fail(500, 'subscription_account_not_found');
      return finalView;
    } finally {
      this.loginSessions.delete(sessionId);
      session.proc.cancel();
      this.removeEphemeralHome(session.tmpHome);
    }
  }

  cancelLogin(actorId: string, sessionId: string): boolean {
    const session = this.loginSessions.get(sessionId);
    if (!session || session.actorId !== actorId) return false;
    this.cleanupLoginSession(sessionId);
    return true;
  }

  async updateAccount(
    id: string,
    patch: { label?: string; enabled?: boolean },
    actorId: string,
  ): Promise<SubscriptionAccountView> {
    const existing = await this.getAccount(id);
    if (!existing) return fail(404, 'subscription_account_not_found');
    const nextLabel = patch.label !== undefined ? patch.label.trim().slice(0, 80) : existing.label;
    if (!nextLabel) return fail(400, 'invalid_subscription_label');
    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled;
    const nowIso = new Date(this.clock()).toISOString();
    await this.store.pg.transaction(async sql => {
      await sql`UPDATE cli_subscription_accounts
        SET label=${nextLabel}, enabled=${nextEnabled}, updated_at=${nowIso}
        WHERE id=${id}`;
    });
    if (!nextEnabled) {
      this.onAccountDisabledOrDeleted?.(id);
    }
    this.store.audit(actorId, 'cli_subscription.updated', `${existing.cli}:${id}:${nextEnabled ? 'enabled' : 'disabled'}`);
    return (await this.getAccount(id))!;
  }

  async deleteAccount(id: string, actorId: string): Promise<boolean> {
    const existing = await this.getAccount(id);
    if (!existing) return false;
    await this.store.pg.transaction(async sql => {
      await sql`DELETE FROM cli_subscription_accounts WHERE id=${id}`;
    });
    await this.store.changes.changed('cli_subscription_accounts');
    this.refreshInFlight.delete(id);
    this.usageInFlight.delete(id);
    this.modelsInFlight.delete(id);
    this.onAccountDisabledOrDeleted?.(id);
    this.store.audit(actorId, 'cli_subscription.deleted', `${existing.cli}:${id}`);
    return true;
  }

  private openSealedCredentials(id: string, sealed: string): SealedSubscriptionCredentials {
    const opened = this.store.secrets.open(sealed, 'cli-subscription:' + id) as unknown as SealedSubscriptionCredentials;
    if (!opened || typeof opened !== 'object' || typeof opened.access_token !== 'string') {
      throw new TaskError('subscription_credentials_corrupted', 'waiting_configuration', '订阅账号凭据损坏，请重新登录。');
    }
    return opened;
  }

  private async persistUpdatedTokenIfChanged(
    accountId: string,
    expectedCredentialsEnc: string,
    before: SealedSubscriptionCredentials,
    tmpHome: string,
    extra: {
      usage?: UsageSnapshot;
      models?: SubscriptionModelOption[];
      clearError?: boolean;
    } = {},
  ): Promise<{ creds: SealedSubscriptionCredentials; applied: boolean }> {
    const after = parseAntigravityTokenDir(tmpHome);
    const merged: SealedSubscriptionCredentials = after && after.access_token
      ? {
          ...before,
          ...after,
          // Keep refresh_token if the CLI wrote back an access-only update without refresh_token.
          refresh_token: after.refresh_token || before.refresh_token,
          id_token_email: after.id_token_email ?? before.id_token_email,
          project_id: after.project_id ?? before.project_id,
          region: after.region ?? before.region,
          user_tier: after.user_tier ?? before.user_tier,
        }
      : before;

    const credsChanged = merged.access_token !== before.access_token
      || merged.refresh_token !== before.refresh_token
      || merged.expiry !== before.expiry
      || merged.id_token_email !== before.id_token_email;
    const nowIso = new Date(this.clock()).toISOString();
    const sealed = credsChanged
      ? this.store.secrets.seal(merged as unknown as Record<string, unknown>, 'cli-subscription:' + accountId)
      : null;
    const expiresAt = merged.expiry ? new Date(merged.expiry) : null;
    const planTier = extra.usage?.plan ?? merged.user_tier ?? null;

    // CAS guard on `credentials_enc` ensures an in-flight refresh/usage/models job started before a re-login
    // can never overwrite the newly authenticated credentials or status.
    let applied = false;
    await this.store.pg.transaction(async sql => {
      const hasUsage = Boolean(extra.usage);
      const hasModels = Boolean(extra.models);
      const clearStatus = hasUsage || Boolean(extra.clearError);
      if (!sealed && !hasUsage && !hasModels && !clearStatus) {
        const [exists] = await sql`SELECT id FROM cli_subscription_accounts WHERE id=${accountId} AND credentials_enc=${expectedCredentialsEnc}`;
        applied = Boolean(exists);
        return;
      }
      const nextCredentialsEnc = sealed ?? expectedCredentialsEnc;
      const usageJson = extra.usage ? JSON.stringify(extra.usage) : null;
      const usageCheckedAt = extra.usage?.checked_at ?? null;
      const modelsJson = extra.models ? JSON.stringify(extra.models) : null;
      const modelsCheckedAt = extra.models ? nowIso : null;
      const rows = await sql`UPDATE cli_subscription_accounts
        SET credentials_enc=${nextCredentialsEnc},
            token_expires_at=CASE WHEN ${Boolean(sealed)} THEN ${expiresAt} ELSE token_expires_at END,
            email=CASE WHEN ${Boolean(sealed)} THEN coalesce(${merged.id_token_email ?? null}, email) ELSE email END,
            auth_method=CASE WHEN ${Boolean(sealed)} THEN coalesce(${merged.auth_method || null}, auth_method) ELSE auth_method END,
            project_id=CASE WHEN ${Boolean(sealed)} THEN coalesce(${merged.project_id ?? null}, project_id) ELSE project_id END,
            region=CASE WHEN ${Boolean(sealed)} THEN coalesce(${merged.region ?? null}, region) ELSE region END,
            user_tier=coalesce(${planTier}, user_tier),
            usage_snapshot_json=CASE WHEN ${hasUsage} THEN ${usageJson} ELSE usage_snapshot_json END,
            usage_checked_at=CASE WHEN ${hasUsage} THEN ${usageCheckedAt} ELSE usage_checked_at END,
            models_snapshot_json=CASE WHEN ${hasModels} THEN ${modelsJson} ELSE models_snapshot_json END,
            models_checked_at=CASE WHEN ${hasModels} THEN ${modelsCheckedAt} ELSE models_checked_at END,
            status=CASE WHEN ${clearStatus} THEN 'active' ELSE status END,
            status_detail=CASE WHEN ${clearStatus} THEN NULL ELSE status_detail END,
            updated_at=${nowIso}
        WHERE id=${accountId} AND credentials_enc=${expectedCredentialsEnc}
        RETURNING id`;
      applied = rows.length > 0;
    });
    if (sealed && applied) {
      await this.store.changes.changed('cli_subscription_accounts');
    }
    return { creds: merged, applied };
  }

  /**
   * Returns a live Google OAuth access token for the control-plane UDS relay, transparently refreshing
   * via `agy` inside a single-flight lock when nearing expiry or forced after an upstream 401.
   * Re-checks `enabled` on every call so disabling/deleting an account revokes container access immediately.
   */
  async getFreshAccessToken(accountId: string, options: { forceRefresh?: boolean } = {}): Promise<FreshAccessTokenResult> {
    const [row] = await this.store.pg.sql`SELECT * FROM cli_subscription_accounts WHERE id=${accountId}`;
    if (!row || (row.enabled !== true && row.enabled !== 1)) {
      throw new TaskError('subscription_account_unavailable', 'waiting_configuration', '订阅账号不存在或已停用。');
    }
    const creds = this.openSealedCredentials(accountId, String(row.credentials_enc));
    const expiryMs = creds.expiry ? Date.parse(creds.expiry) : NaN;
    const stillFresh = !options.forceRefresh
      && Boolean(creds.access_token)
      && Number.isFinite(expiryMs)
      && expiryMs - this.clock() > TOKEN_REFRESH_LEAD_MS;

    if (stillFresh) {
      return {
        accountId,
        accessToken: creds.access_token,
        expiresAt: creds.expiry,
        metadata: accountContainerMetadata(row),
      };
    }

    const existingFlight = this.refreshInFlight.get(accountId);
    if (existingFlight) return existingFlight;

    const flight = (async (): Promise<FreshAccessTokenResult> => {
      const [latestRow] = await this.store.pg.sql`SELECT * FROM cli_subscription_accounts WHERE id=${accountId}`;
      if (!latestRow || (latestRow.enabled !== true && latestRow.enabled !== 1)) {
        throw new TaskError('subscription_account_unavailable', 'waiting_configuration', '订阅账号不存在或已停用。');
      }
      const cli = String(latestRow.cli) as SubscriptionCli;
      const expectedCredentialsEnc = String(latestRow.credentials_enc);
      const latestCreds = this.openSealedCredentials(accountId, expectedCredentialsEnc);
      const latestExpiry = latestCreds.expiry ? Date.parse(latestCreds.expiry) : NaN;
      if (!options.forceRefresh && latestCreds.access_token && Number.isFinite(latestExpiry) && latestExpiry - this.clock() > TOKEN_REFRESH_LEAD_MS) {
        return {
          accountId,
          accessToken: latestCreds.access_token,
          expiresAt: latestCreds.expiry,
          metadata: accountContainerMetadata(latestRow),
        };
      }

      const binary = this.requireBinary(cli);
      const tmpHome = this.createEphemeralHome('refresh');
      try {
        // When forcing a refresh on a non-expired access token (e.g. after upstream 401), expire the staged copy
        // so `agy` unconditionally invokes its native OAuth refresh flow using the sealed refresh_token.
        const stagedCreds: SealedSubscriptionCredentials = options.forceRefresh && latestCreds.refresh_token
          ? {
              ...latestCreds,
              expiry: new Date(this.clock() - 60_000).toISOString(),
              files: undefined,
            }
          : latestCreds;
        writeAntigravityTokenDir(tmpHome, stagedCreds);

        const res = await this.runCliCommand(binary, ['--no-server', 'usage', '--json'], tmpHome, COMMAND_TIMEOUT_MS);
        let usage: UsageSnapshot | undefined;
        if (res.exitCode === 0) {
          try {
            usage = parseAntigravityUsageJson(res.stdout, new Date(this.clock()).toISOString());
          } catch {}
        }
        const persisted = await this.persistUpdatedTokenIfChanged(accountId, expectedCredentialsEnc, latestCreds, tmpHome, {
          usage,
          clearError: res.exitCode === 0,
        });
        const updated = persisted.creds;
        if (!persisted.applied) {
          // A concurrent re-login replaced credentials while this refresh was in flight; use the newer row if active.
          const [newestRow] = await this.store.pg.sql`SELECT * FROM cli_subscription_accounts WHERE id=${accountId}`;
          if (newestRow && (newestRow.enabled === true || newestRow.enabled === 1)) {
            const newestCreds = this.openSealedCredentials(accountId, String(newestRow.credentials_enc));
            if (newestCreds.access_token) {
              return {
                accountId,
                accessToken: newestCreds.access_token,
                expiresAt: newestCreds.expiry,
                metadata: accountContainerMetadata(newestRow),
              };
            }
          }
          throw new TaskError('subscription_account_unavailable', 'waiting_configuration', '订阅账号不存在或已停用。');
        }
        const updatedExpiry = updated.expiry ? Date.parse(updated.expiry) : NaN;
        const refreshedOk = res.exitCode === 0
          || (Boolean(updated.access_token) && updated.access_token !== latestCreds.access_token && (!Number.isFinite(updatedExpiry) || updatedExpiry > this.clock()));
        if (!refreshedOk) {
          const detail = sanitizeErrorDetail(res.stderr || res.stdout || `refresh_exit_${res.exitCode ?? 'unknown'}`);
          const isAuthRevoked = /expired|revoked|invalid_grant|not signed in|invalid authentication/i.test(detail);
          // Early refresh failure (within the 5-minute lead window): fall back to the still-valid token until it expires
          // rather than disrupting an active run due to a transient quota-endpoint failure.
          const stillUsable = !options.forceRefresh
            && !isAuthRevoked
            && Boolean(latestCreds.access_token)
            && Number.isFinite(latestExpiry)
            && latestExpiry > this.clock();
          if (stillUsable) {
            return {
              accountId,
              accessToken: latestCreds.access_token,
              expiresAt: latestCreds.expiry,
              metadata: accountContainerMetadata(latestRow),
            };
          }
          await this.store.pg.sql`UPDATE cli_subscription_accounts
            SET status=${isAuthRevoked ? 'expired' : 'error'}, status_detail=${detail}, updated_at=${new Date(this.clock()).toISOString()}
            WHERE id=${accountId} AND credentials_enc=${expectedCredentialsEnc}`;
          throw new TaskError('subscription_token_refresh_failed', 'waiting_configuration', `订阅凭据刷新失败：${detail}`);
        }
        return {
          accountId,
          accessToken: updated.access_token,
          expiresAt: updated.expiry,
          metadata: {
            ...accountContainerMetadata(latestRow),
            ...(updated.id_token_email ? { email: updated.id_token_email } : {}),
            ...(usage?.plan ? { user_tier: usage.plan } : {}),
          },
        };
      } finally {
        this.removeEphemeralHome(tmpHome);
      }
    })();

    this.refreshInFlight.set(accountId, flight);
    try {
      return await flight;
    } finally {
      if (this.refreshInFlight.get(accountId) === flight) {
        this.refreshInFlight.delete(accountId);
      }
    }
  }

  async refreshUsage(accountId: string, options: { force?: boolean } = {}): Promise<SubscriptionAccountView> {
    const [row] = await this.store.pg.sql`SELECT * FROM cli_subscription_accounts WHERE id=${accountId}`;
    if (!row) return fail(404, 'subscription_account_not_found');
    const current = rowToAccountView(row);
    if (!options.force && current.usage && current.usage_checked_at) {
      const age = this.clock() - Date.parse(current.usage_checked_at);
      if (Number.isFinite(age) && age >= 0 && age < this.usageCacheTtlMs) {
        return current;
      }
    }
    const existingFlight = this.usageInFlight.get(accountId);
    if (existingFlight) return existingFlight;

    const flight = (async (): Promise<SubscriptionAccountView> => {
      const [freshRow] = await this.store.pg.sql`SELECT * FROM cli_subscription_accounts WHERE id=${accountId}`;
      if (!freshRow) return fail(404, 'subscription_account_not_found');
      const cli = String(freshRow.cli) as SubscriptionCli;
      const expectedCredentialsEnc = String(freshRow.credentials_enc);
      const binary = this.requireBinary(cli);
      const creds = this.openSealedCredentials(accountId, expectedCredentialsEnc);
      const tmpHome = this.createEphemeralHome('usage');
      try {
        writeAntigravityTokenDir(tmpHome, creds);
        const res = await this.runCliCommand(binary, ['--no-server', 'usage', '--json'], tmpHome, COMMAND_TIMEOUT_MS);
        if (res.exitCode !== 0) {
          const detail = sanitizeErrorDetail(res.stderr || res.stdout || `usage_exit_${res.exitCode ?? 'unknown'}`);
          const isExpired = /expired|revoked|invalid_grant|not signed in|invalid authentication/i.test(detail);
          await this.store.pg.sql`UPDATE cli_subscription_accounts
            SET status=${isExpired ? 'expired' : 'error'}, status_detail=${detail}, updated_at=${new Date(this.clock()).toISOString()}
            WHERE id=${accountId} AND credentials_enc=${expectedCredentialsEnc}`;
          return fail(502, isExpired ? 'subscription_credentials_expired' : 'subscription_usage_fetch_failed', detail);
        }
        let usage: UsageSnapshot;
        try {
          usage = parseAntigravityUsageJson(res.stdout, new Date(this.clock()).toISOString());
        } catch (err: any) {
          const detail = sanitizeErrorDetail(String(err?.message || 'invalid_usage_json'));
          return fail(502, 'subscription_usage_parse_failed', detail);
        }
        await this.persistUpdatedTokenIfChanged(accountId, expectedCredentialsEnc, creds, tmpHome, { usage, clearError: true });
        return (await this.getAccount(accountId))!;
      } finally {
        this.removeEphemeralHome(tmpHome);
      }
    })();

    this.usageInFlight.set(accountId, flight);
    try {
      return await flight;
    } finally {
      if (this.usageInFlight.get(accountId) === flight) {
        this.usageInFlight.delete(accountId);
      }
    }
  }

  async refreshModels(accountId: string, options: { force?: boolean } = {}): Promise<SubscriptionAccountView> {
    const [row] = await this.store.pg.sql`SELECT * FROM cli_subscription_accounts WHERE id=${accountId}`;
    if (!row) return fail(404, 'subscription_account_not_found');
    const current = rowToAccountView(row);
    if (!options.force && current.models.length > 0 && current.models_checked_at) {
      const age = this.clock() - Date.parse(current.models_checked_at);
      if (Number.isFinite(age) && age >= 0 && age < this.usageCacheTtlMs) {
        return current;
      }
    }
    const existingFlight = this.modelsInFlight.get(accountId);
    if (existingFlight) return existingFlight;

    const flight = (async (): Promise<SubscriptionAccountView> => {
      const [freshRow] = await this.store.pg.sql`SELECT * FROM cli_subscription_accounts WHERE id=${accountId}`;
      if (!freshRow) return fail(404, 'subscription_account_not_found');
      const cli = String(freshRow.cli) as SubscriptionCli;
      const expectedCredentialsEnc = String(freshRow.credentials_enc);
      const binary = this.requireBinary(cli);
      const creds = this.openSealedCredentials(accountId, expectedCredentialsEnc);
      const tmpHome = this.createEphemeralHome('models');
      try {
        writeAntigravityTokenDir(tmpHome, creds);
        const res = await this.runCliCommand(binary, ['--no-server', 'models'], tmpHome, COMMAND_TIMEOUT_MS);
        if (res.exitCode !== 0) {
          const detail = sanitizeErrorDetail(res.stderr || res.stdout || `models_exit_${res.exitCode ?? 'unknown'}`);
          return fail(502, 'subscription_models_fetch_failed', detail);
        }
        const parsedModels = parseAntigravityModelsOutput(res.stdout);
        // Probe real ACP `configOptions` to source per-model `thought_level` options (since `agy models`
        // emits `<id>\t<displayName>` with no effort levels).
        const acpModels = await this.probeAcpModels(binary, tmpHome, Math.min(COMMAND_TIMEOUT_MS, 20_000)).catch(() => null);
        let models: SubscriptionModelOption[];
        if (acpModels && acpModels.length) {
          const acpById = new Map(acpModels.map(m => [m.id, m]));
          const merged = new Map<string, SubscriptionModelOption>();
          for (const item of parsedModels) {
            const acpMatch = acpById.get(item.id);
            merged.set(item.id, {
              id: item.id,
              display_name: item.display_name || acpMatch?.display_name || item.id,
              efforts: acpMatch ? acpMatch.efforts : item.efforts,
              default_effort: acpMatch ? acpMatch.default_effort : item.default_effort,
              ...((item.recommended || acpMatch?.recommended) ? { recommended: true } : {}),
            });
          }
          for (const acpItem of acpModels) {
            if (!merged.has(acpItem.id)) merged.set(acpItem.id, acpItem);
          }
          models = [...merged.values()];
        } else {
          models = parsedModels;
        }
        await this.persistUpdatedTokenIfChanged(accountId, expectedCredentialsEnc, creds, tmpHome, { models });
        return (await this.getAccount(accountId))!;
      } finally {
        this.removeEphemeralHome(tmpHome);
      }
    })();

    this.modelsInFlight.set(accountId, flight);
    try {
      return await flight;
    } finally {
      if (this.modelsInFlight.get(accountId) === flight) {
        this.modelsInFlight.delete(accountId);
      }
    }
  }

  async refreshAccount(
    accountId: string,
    options: { force?: boolean; includeModels?: boolean } = {},
  ): Promise<SubscriptionAccountView> {
    let view = await this.refreshUsage(accountId, { force: options.force });
    if (options.includeModels !== false) {
      try {
        view = await this.refreshModels(accountId, { force: options.force });
      } catch {
        // Keep fresh usage snapshot even if model listing transiently fails.
      }
    }
    return view;
  }

  close(): void {
    for (const id of [...this.loginSessions.keys()]) {
      this.cleanupLoginSession(id);
    }
  }
}
