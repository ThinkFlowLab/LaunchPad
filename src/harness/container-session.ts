import { acpProductExecutable, icodeProductId, workswarmProductId, type AcpProductManifest } from '../../runner/acp-products.mjs';
import { antigravityCliProductId } from '../../runner/agent-products.mjs';
import { RUNNER_TRANSFER_CHUNK_BYTES } from '../../runner/command-policy.mjs';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomId } from '../core/security.js';
import { HttpError } from '../core/security.js';
import { stop, TaskError } from '../agent/common.js';
import { pausedError } from '../maintenance/safe-shutdown.js';
import type { AgentSpec } from '../agent/runtime.js';
import type { RuntimeModel } from '../agent/model.js';
import { ReadTokens } from '../agent/read-token.js';
import type { Row } from '../storage/database.js';
import { sameRepositoryName } from '../management/repository-name.js';
import type { Workspace } from '../agent/workspace.js';
import { useWorkspace } from '../projects/workspace-cleanup.js';
import { createTaskToolDispatcher, deliverMailboxTokenReply, deliverMailboxToolReply, handleMailboxToolRequest, type TaskToolDispatcher } from '../roles/task-tools.js';
import { managerReadRetry, type ManagerRetryOptions, type ManagerRetryPolicy } from '../agent/manager-retry.js';
import { recordConversationCliVersion, recordRunCliVersion } from '../roles/role-run.js';
import { githubReadScopes, githubResources } from '../roles/permissions.js';
import { liveRoleConfiguration } from '../roles/definition.js';
import { readRepository } from '../tasks/repo/reads.js';
import { taskReadScopes } from '../tasks/management.js';
import { COMPATIBLE_CLI_RANGES, DEFAULT_AGENT_TOOLS_ROOT, selectCompatibleCliVersion, type AgentToolCli } from './agent-tools.js';
import type { HarnessModelSource } from './subscription.js';
import { sshAccess, type SshGrantPayload } from '../projects/ssh-access.js';
import { secretAccess, type SecretGrantPayload } from '../projects/secret-access.js';
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_OUTPUT_TOKENS } from '../models/catalog.js';
import { defaultModelGateway, registerModelGatewaySession, type FileBackedModelProvider } from './model-gateway.js';
import { antigravityAccess, getStoreSubscriptionService } from '../subscriptions/gateway.js';
import type { CliSubscriptionService } from '../subscriptions/service.js';
import type { AntigravityAccountContainerMetadata } from '../subscriptions/types.js';
import { LocalManager } from '../projects/local-manager.js';
import { LocalRunnerWorker } from '../projects/local-runner-worker.js';
import { toHarnessSkillSetConfig } from '../roles/skill-store.js';

/**
 * Low-level repository/command/sub-agent tools replaced by the container CLI's native tools and credential helpers.
 * Structured GitHub read tools (`github_read`, `github_search`, `read_job_log`) and versioned snapshot tools
 * (`read_version_file`, `compare_versions`) remain offered so partial GitHub policies and fixed-ref reads keep working.
 */
export const NATIVE_CLI_REPLACED_TOOLS = new Set([
  'read_file',
  'write_file',
  'run_command',
  'github_read_token',
  'start_agent',
]);

export function filterPlatformTools<T>(spec: AgentSpec<T>): any[] {
  const raw = spec.tools ?? [];
  if (spec.containerOptions?.keepRawTools) return raw;
  const finishNames = new Set(spec.finish ? (spec.finish.names ?? [spec.finish.name]) : []);
  return raw.filter(tool => {
    const name = tool?.function?.name;
    if (typeof name !== 'string' || !name) return false;
    if (finishNames.has(name)) return true;
    return !NATIVE_CLI_REPLACED_TOOLS.has(name);
  });
}

export const persistentCliStateWorkspaceId = (instanceId: string): string =>
  createHash('sha256').update('cli-state:' + instanceId).digest('hex').slice(0, 48);

export interface ContainerHarnessLaunch {
  modelSource?: HarnessModelSource;
  modelProvider?: string;
  claudeHomeOverride?: string;
  /** The runner protocol: a tool-volume CLI, or `acp` for an ACP product (iCode, WorkSwarm, Antigravity CLI) named by `acpProduct`. */
  cli: AgentToolCli | 'acp';
  acpProduct?: AcpProductManifest;
  /** When set, routes `/v1internal:*` over the shared ModelGatewayHub UDS/loopback via `antigravityAccess` instead of a platform model session. */
  antigravityRelay?: {
    accountId: string;
    metadata: AntigravityAccountContainerMetadata;
    model?: string;
    effort?: string;
    subscriptionService?: CliSubscriptionService;
    upstreamOrigin?: string;
    fetcher?: typeof fetch;
  };
  backendId?: string;
  acpLocalLeaseMs?: number;
  model?: string;
  systemPrompt?: string;
  maxTurns?: number;
  maxOutputTokens?: number;
  sessionId?: string | null;
  resume?: boolean;
  sessionKey?: string;
  stateWorkspaceIdOverride?: string;
  localWorkspaceRoot?: string;
  codexHomeOverride?: string;
  egress?: boolean;
  githubHost?: string;
  allowHttpGit?: boolean;
  extraEnv?: Record<string, string>;
  executableOverride?: {
    executable: string;
    args?: string[];
    nodeExecutable?: string;
    version?: string;
  };
  fileProvider?: FileBackedModelProvider;
  primaryModel?: RuntimeModel;
  gatewayTiming?: { firstByteMs: number; idleMs: number; keepaliveMs?: number };
  pollWaitMs?: number;
  /** Replaces managerReadRetry for mailbox tool/token replies; tests shorten it. */
  managerReadRetry?: ManagerRetryPolicy;
  manualCancel?: (reason: unknown) => void;
  onExit?: (exit: ContainerHarnessExit) => void;
}

export interface ContainerHarnessExit {
  state: string;
  exit_code: number | null;
  signal: string | null;
  error: string | null;
  stderr_tail: string;
}

export interface ContainerHarnessUpstreamHttpError {
  status: number;
  detail: string;
}

export interface RunningContainerHarness<T> {
  readonly started: Record<string, any>;
  readonly workspaceId: string;
  readonly stateWorkspaceId: string;
  readonly cliVersion: string;
  readonly platformTools: any[];
  readonly dispatcher: TaskToolDispatcher<T>;
  lastUpstreamHttpError(): ContainerHarnessUpstreamHttpError | null;
  writeStdin(chunk: string | Buffer, closeAfter?: boolean): Promise<void>;
  closeStdin(): Promise<void>;
  interrupt(mode?: 'graceful' | 'kill', graceMs?: number): Promise<void>;
  waitExit(): Promise<ContainerHarnessExit>;
}

interface RunnerTransport {
  kind: 'workspace' | 'local';
  workspaceId: string;
  stateWorkspaceId: string;
  egress: boolean;
  deliver: (request: Record<string, unknown>, extra?: { ssh?: SshGrantPayload; secrets?: SecretGrantPayload }) => Promise<any>;
  deliverCleanup: (request: Record<string, unknown>) => Promise<any>;
  log?: (entry: { type: string; [key: string]: unknown }) => void;
  reap: (instanceId: string, superseded: boolean) => Promise<void>;
  close?: () => void;
}

function createDirectLocalRunner(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(root + '/tasks', { recursive: true, mode: 0o700 });
  mkdirSync(root + '/project-notes', { recursive: true, mode: 0o700 });
  const worker = new LocalRunnerWorker({
    root,
    runnerScript: resolve(import.meta.dirname, '../../runner/runner.mjs'),
    extraEnvKeys: ['BOT_AGENT_TOOLS_DIR', 'BOT_SKILL_STORE_DIR', 'BOT_REAL_GH_BIN'],
  });
  const execute = async (input: Record<string, unknown>, timeoutMs = 90_000): Promise<any> => {
    const payload = { operation_id: randomId(), ...input };
    try {
      const parsed = await worker.execute(payload, timeoutMs);
      return parsed?.ok ? parsed.result : { error: parsed?.error || 'runner_operation_failed', ...(parsed?.detail ? { detail: parsed.detail } : {}) };
    } catch (error: any) {
      const msg = String(error?.message || error || '');
      if (msg === 'local_runner_timeout') throw error;
      if (msg === 'local_runner_invalid_response') return { error: 'local_runner_invalid_response' };
      return { error: 'local_runner_failed', detail: msg.replace(/^local_runner_failed:/, '') };
    }
  };
  return { execute, close: () => worker.close() };
}

async function resolveRunnerTransport<T>(spec: AgentSpec<T>, launch: ContainerHarnessLaunch): Promise<RunnerTransport> {
  const space: Workspace | undefined = spec.roleWorkspace ?? spec.pi?.workspace;
  if (space && typeof space.task?.workspace_id === 'string' && /^[a-f0-9]{48}$/.test(space.task.workspace_id)) {
    const workspaceId = String(space.task.workspace_id);
    const stateWorkspaceId = launch.stateWorkspaceIdOverride && /^[a-f0-9]{48}$/.test(launch.stateWorkspaceIdOverride)
      ? launch.stateWorkspaceIdOverride
      : spec.roleRun?.instance_id
        ? persistentCliStateWorkspaceId(spec.roleRun.instance_id)
        : workspaceId;
    if (stateWorkspaceId !== workspaceId) {
      await useWorkspace(spec.store, { ...space.task, workspace_id: stateWorkspaceId }, 'workspace_harness_start');
    }
    return {
      kind: 'workspace',
      workspaceId,
      stateWorkspaceId,
      egress: launch.egress ?? spec.containerOptions?.egress ?? false,
      deliver: (request, extra) => space.deliver(request, extra),
      deliverCleanup: request => space.deliverCleanup(request, 15_000),
      log: entry => space.log(entry),
      reap: async (instanceId, superseded) => {
        if (superseded) return;
        const intRes = await space.deliverCleanup({ type: 'workspace_harness_interrupt', mode: 'kill', instance_id: instanceId }, 15_000).catch(() => null);
        if (intRes?.stale_instance) return;
        await space.deliverCleanup({ type: 'reap' }, 15_000).catch(() => {});
      },
    };
  }

  if (launch.localWorkspaceRoot) {
    const localRunner = createDirectLocalRunner(launch.localWorkspaceRoot);
    const execLocal = localRunner.execute;
    const seed = spec.roleRun?.instance_id
      ? `${spec.task?.id ?? 'task'}:${spec.roleRun.instance_id}`
      : `${spec.task?.id ?? 'task'}:${randomId()}`;
    const workspaceId = /^[a-f0-9]{48}$/.test(String(spec.task?.workspace_id ?? ''))
      ? String(spec.task.workspace_id)
      : createHash('sha256').update('local-ws:' + seed).digest('hex').slice(0, 48);
    const stateWorkspaceId = launch.stateWorkspaceIdOverride && /^[a-f0-9]{48}$/.test(launch.stateWorkspaceIdOverride)
      ? launch.stateWorkspaceIdOverride
      : spec.roleRun?.instance_id
        ? persistentCliStateWorkspaceId(spec.roleRun.instance_id)
        : workspaceId;
    mkdirSync(join(launch.localWorkspaceRoot, 'tasks', workspaceId, 'repo'), { recursive: true, mode: 0o700 });
    return {
      kind: 'local',
      workspaceId,
      stateWorkspaceId,
      egress: launch.egress ?? spec.containerOptions?.egress ?? false,
      deliver: request => execLocal({ ...request, workspace_id: workspaceId }),
      deliverCleanup: request => execLocal({ ...request, workspace_id: workspaceId }, 15_000),
      log: spec.onHarnessEvent ? entry => spec.onHarnessEvent!(entry) : undefined,
      reap: async (instanceId, superseded) => {
        if (superseded) return;
        const intRes = await execLocal({ type: 'workspace_harness_interrupt', mode: 'kill', instance_id: instanceId, workspace_id: workspaceId }, 15_000).catch(() => null);
        if (intRes?.stale_instance) return;
        await execLocal({ type: 'reap', workspace_id: workspaceId }, 15_000).catch(() => {});
      },
      close: localRunner.close,
    };
  }

  return stop('container_workspace_required', 'waiting_environment', 'Claude Code 与 Codex 必须在项目容器或隔离运行容器中执行，当前运行未提供容器工作区。');
}

/** The GitHub read scopes a session may use now: read again for every token, since a task's scopes live in PostgreSQL. */
export function computeAllowedGithubScopes<T>(spec: AgentSpec<T>): () => Promise<string[]> {
  const repoId = String(spec.task?.repository_id ?? '');
  const roleId = spec.roleRun?.role;
  return async (): Promise<string[]> => {
    let scopes: string[] = [...githubResources];
    if (roleId) {
      const config = await liveRoleConfiguration(spec.store, repoId);
      const roleDef = config.roles.find(r => r.role_id === roleId);
      if (!roleDef || !roleDef.enabled) return [];
      scopes = githubReadScopes(roleDef.permissions);
    }
    // A task's own permissions grant every GitHub read (taskPermissions().github); the policies of its roles narrow them.
    if (spec.task?.id && spec.task.kind !== 'role.conversation' && (await spec.store.pg.sql`SELECT 1 FROM tasks WHERE id=${String(spec.task.id)}`).length) {
      const trs = await taskReadScopes(spec.store, spec.task);
      scopes = scopes.filter(s => trs.includes(s));
    }
    if(spec.harnessAccess)scopes=scopes.filter(scope=>spec.harnessAccess!.github.scopes.includes(scope));
    if(spec.containerOptions?.githubReadScopes){const live=spec.containerOptions.githubReadScopes();scopes=scopes.filter(scope=>live.includes(scope));}
    return scopes;
  };
}

export function githubHostFromApiUrl(apiUrl?: string): string {
  if (!apiUrl) return 'github.com';
  try {
    const parsed = new URL(apiUrl);
    if (parsed.hostname === 'api.github.com') return 'github.com';
    return parsed.host;
  } catch {
    return 'github.com';
  }
}

/**
 * Issues short-lived read-only GitHub installation tokens for container harnesses (`pi`, `claude_code`, `codex`).
 * Supports both fixed single-repository task sessions and dynamic multi-repository service assistant sessions (#1279):
 * every request re-checks live session repository scope and GitHub read scopes, redacts every minted token, and revokes
 * all tokens across all accessed repositories when the session finishes.
 */
export class ScopedReadTokens<T> {
  private readonly byRepository = new Map<string, ReadTokens>();
  private totalIssued = 0;
  private defaultRepository?: Row;
  private readonly scopes: () => Promise<string[]>;
  private initial: string[] = [];
  constructor(
    private readonly spec: AgentSpec<T>,
    private readonly maxIssued = 64,
  ) {
    this.scopes = computeAllowedGithubScopes(spec);
  }
  /** Reads the scopes the session starts with: the broker, or null when it has nothing to offer. */
  async open(): Promise<this | null> {
    this.defaultRepository = this.spec.task?.repository_id ? await readRepository(this.spec.store, String(this.spec.task.repository_id)) : undefined;
    this.initial = await this.scopes();
    return this.available ? this : null;
  }
  get available(): boolean {
    return Boolean((this.defaultRepository || this.spec.containerOptions?.resolveGithubRepository) && this.initial.length);
  }
  async issue(purpose: 'git' | 'gh', requestedRepository?: string): Promise<Record<string, unknown>> {
    const liveScopes = await this.scopes();
    if (!liveScopes.length) {
      this.spec.onDenied?.('github_read_token', 'github_read_token_not_allowed');
      return { error: 'github_read_token_not_allowed' };
    }
    if (purpose === 'git' && !liveScopes.includes('contents')) {
      this.spec.onDenied?.('github_read_token', 'github_read_token_not_allowed');
      return { error: 'github_read_token_not_allowed' };
    }

    const requested = typeof requestedRepository === 'string' && requestedRepository.trim() ? requestedRepository.trim() : undefined;
    const resolver = this.spec.containerOptions?.resolveGithubRepository;
    let targetRow: Row | null = null;
    if (requested) {
      if (resolver) {
        try { targetRow = resolver(requested); }
        catch (error) {
          if (error instanceof HttpError && [403, 404].includes(error.status)) targetRow = null;
          else throw error;
        }
      } else if (this.defaultRepository && sameRepositoryName(this.defaultRepository.full_name, requested)) {
        targetRow = this.defaultRepository;
      }
      if (!targetRow) {
        this.spec.onDenied?.('github_read_token', 'repository_out_of_scope');
        return { error: 'repository_out_of_scope' };
      }
    } else if (this.defaultRepository) {
      if (resolver) {
        try { targetRow = resolver(String(this.defaultRepository.full_name)); }
        catch (error) {
          if (error instanceof HttpError && [403, 404].includes(error.status)) targetRow = null;
          else throw error;
        }
        if (!targetRow) {
          this.spec.onDenied?.('github_read_token', 'repository_out_of_scope');
          return { error: 'repository_out_of_scope' };
        }
      } else {
        targetRow = this.defaultRepository;
      }
    } else {
      return {
        error: 'repository_required',
        instruction: 'Specify a target repository (for example `git clone https://<host>/<owner>/<repo>.git` or `gh -R <owner>/<repo> ...`).',
      };
    }

    if (this.totalIssued >= this.maxIssued) {
      return { error: 'github_read_token_limit' };
    }

    const repoId = String(targetRow.id);
    let tokens = this.byRepository.get(repoId);
    if (!tokens) {
      tokens = new ReadTokens(
        this.spec.store,
        targetRow,
        this.spec.redactor,
        this.spec.guard,
        this.spec.containerOptions?.githubApiUrl,
        this.initial,
        this.scopes,
        this.maxIssued,
      );
      this.byRepository.set(repoId, tokens);
    }

    try {
      const reply = purpose === 'git' ? await tokens.issueContents() : await tokens.issue();
      this.totalIssued++;
      return reply;
    } catch (error) {
      if (error instanceof TaskError && error.code === 'github_app_required') {
        return {
          error: 'github_app_required',
          instruction: 'This repository uses a bot PAT account; use the checkout_repository tool to check out its source code instead of git clone or gh.',
        };
      }
      throw error;
    }
  }
  async revoke(): Promise<void> {
    await Promise.allSettled([...this.byRepository.values()].map(tokens => tokens.revoke()));
    this.byRepository.clear();
  }
}

export async function withContainerHarnessSession<T, R>(
  spec: AgentSpec<T>,
  launch: ContainerHarnessLaunch,
  signal: AbortSignal,
  onStdoutChunk: (chunk: Buffer, rawCursor: number) => void | Promise<void>,
  drive: (session: RunningContainerHarness<T>) => Promise<R>,
): Promise<R> {
  const runAccess = spec.runAccess;
  if (!runAccess?.token) {
    return stop('run_token_invalid', 'failed', '容器内 Agent 运行缺少控制面签发的运行级身份令牌。');
  }
  const runToken = runAccess.token;
  spec.redactor.add(runToken);

  let executable: string;
  let executableArgs: string[] = [];
  let nodeExecutable: string | undefined;
  let cliVersion: string;

  if (launch.executableOverride) {
    executable = launch.executableOverride.executable;
    executableArgs = launch.executableOverride.args ?? [];
    nodeExecutable = launch.executableOverride.nodeExecutable;
    cliVersion = launch.executableOverride.version ?? (launch.cli === 'acp' ? '1' : COMPATIBLE_CLI_RANGES[launch.cli].tested);
  } else if (launch.cli === 'acp' && launch.acpProduct?.id === antigravityCliProductId) {
    const selected = selectCompatibleCliVersion(process.env.BOT_AGENT_TOOLS_DIR ?? DEFAULT_AGENT_TOOLS_ROOT, 'antigravity_cli');
    executable = selected.container_executable;
    nodeExecutable = selected.container_node_executable ?? undefined;
    cliVersion = selected.version;
  } else if (launch.cli === 'acp') {
    if (!launch.acpProduct) return stop('acp_product_not_installed', 'waiting_configuration');
    const { id, version } = launch.acpProduct;
    executable = `${DEFAULT_AGENT_TOOLS_ROOT}/acp/${id}/${version}/${acpProductExecutable(id)}`;
    cliVersion = version;
  } else {
    const selected = selectCompatibleCliVersion(process.env.BOT_AGENT_TOOLS_DIR ?? DEFAULT_AGENT_TOOLS_ROOT, launch.cli);
    executable = selected.container_executable;
    nodeExecutable = selected.container_node_executable ?? undefined;
    cliVersion = selected.version;
  }

  const transport = await resolveRunnerTransport(spec, launch);
  const platformTools = filterPlatformTools(spec);
  const dispatcher = createTaskToolDispatcher({ ...spec, tools: platformTools });

  const boundRunId = spec.runContext?.()?.run_id ?? spec.task?.trace_run_id;
  const [runRow] = boundRunId ? await spec.store.pg.sql`SELECT lease_epoch FROM task_runs WHERE id=${String(boundRunId)}` : [];
  if (runRow) {
    await recordRunCliVersion(spec.store, String(boundRunId), cliVersion);
  } else if (spec.task?.kind==='role.conversation') {
    await recordConversationCliVersion(spec.store, String(spec.task.id), launch.backendId ?? launch.cli, cliVersion);
  }
  const leaseEpoch = Number(runRow?.lease_epoch ?? spec.runContext?.()?.lease_epoch ?? 0);
  const runId = String(boundRunId ?? randomId());

  const acp = launch.cli === 'acp';
  const icode = acp && launch.acpProduct?.id === icodeProductId;
  const workswarm = acp && launch.acpProduct?.id === workswarmProductId;
  const localConfig = !acp && (launch.modelSource ?? spec.containerOptions?.modelSource) === 'local_config';
  const fileProvider = launch.fileProvider ?? spec.containerOptions?.fileProvider;
  if (!localConfig && !acp) {
    const required = launch.cli === 'codex' ? 'openai-responses' : 'anthropic-messages';
    const effective = fileProvider
      ? (fileProvider.interfaceType ?? (/\/messages$/.test(fileProvider.baseUrl.replace(/\/$/, '')) ? 'anthropic-messages' : /\/responses$/.test(fileProvider.baseUrl.replace(/\/$/, '')) ? 'openai-responses' : /\/chat\/completions$/.test(fileProvider.baseUrl.replace(/\/$/, '')) ? 'openai-chat-completions' : required))
      : launch.primaryModel?.protocol?.interface_type;
    if (effective && effective !== required) {
      stop(
        'harness_model_api_unsupported',
        'waiting_configuration',
        `${launch.cli} 仅支持 ${required} 协议模型，当前模型协议为 ${effective}；网关不执行跨协议格式转换。`,
      );
    }
  }
  // Safe shutdown (#1463): the CLI's next model request is its safe point. The gateway holds it, the CLI is killed with
  // its transcript (Claude Code) or rollout (Codex) up to its last tool result, and the run ends paused; the next run
  // resumes the native session and sends a short continue message.
  let paused: TaskError | null = null;
  // A driver that waits on its own protocol (Codex) ends through its manual cancel, which closes the dialect with this
  // reason and kills the CLI; the others see the reason when the poll loop stops.
  const pause = (detail?: string) => {
    paused ??= pausedError(detail); backgroundError ??= paused;
    if (launch.manualCancel && !cancelSignaled) { cancelSignaled = true; dispatcher.halt(); launch.manualCancel(paused); }
    notifyWake();
  };
  let lastUpstreamHttpError: ContainerHarnessUpstreamHttpError | null = null;
  const antigravityRelaySpec = launch.antigravityRelay;
  let antigravitySession: { drain: () => Promise<void>; close: () => Promise<void> } | undefined;
  let antigravityLoopback: { url: string; close: () => Promise<void> } | undefined;
  let antigravityGatewayUrl: string | null = null;
  let antigravitySocketPath: string | null = null;
  if (antigravityRelaySpec) {
    const useLoopback = transport.kind === 'local' || !defaultModelGateway.socketPath;
    if (useLoopback) {
      antigravityLoopback = await defaultModelGateway.acquireLoopbackHandle();
      antigravityGatewayUrl = antigravityLoopback.url;
    } else {
      antigravitySocketPath = defaultModelGateway.socketPath;
    }
    try {
      antigravitySession = antigravityAccess.register({
        store: spec.store,
        subscriptionService: antigravityRelaySpec.subscriptionService ?? getStoreSubscriptionService(spec.store),
        accountId: antigravityRelaySpec.accountId,
        task: spec.task,
        runId,
        runAccess,
        redactor: spec.redactor,
        configuredModel: antigravityRelaySpec.model,
        guard: spec.guard,
        beforeModel: spec.beforeModel,
        signal,
        ...(launch.gatewayTiming ? { timing: launch.gatewayTiming } : {}),
        ...(antigravityRelaySpec.upstreamOrigin ? { upstreamOrigin: antigravityRelaySpec.upstreamOrigin } : {}),
        ...(antigravityRelaySpec.fetcher ? { fetcher: antigravityRelaySpec.fetcher } : {}),
      });
    } catch (err) {
      await antigravityLoopback?.close();
      throw err;
    }
  }
  const modelGateway = !localConfig && !antigravityRelaySpec ? await registerModelGatewaySession({
    store: spec.store,
    task: spec.task,
    runId,
    leaseEpoch,
    runAccess,
    redactor: spec.redactor,
    primaryModel: launch.primaryModel,
    fileProvider,
    allowVisibleModels: !icode && !workswarm,
    ...(workswarm ? { allowedTools: new Set(platformTools.map(t => 'mcp_bot_' + t.function.name)) } : {}),
    guard: spec.guard,
    beforeModel: spec.beforeModel,
    maxOutputTokens: launch.maxOutputTokens ?? spec.maxOutputTokens,
    signal,
    ...(launch.gatewayTiming ? { timing: launch.gatewayTiming } : {}),
    preferLoopback: transport.kind === 'local',
    ...(spec.pause && !acp ? { pause: { requested: () => spec.pause!.requested(), parked: () => pause() } } : {}),
    onUpstreamHttpError: (status, detail, isSubagent, isCompaction) => {
      if (!isSubagent && !isCompaction) {
        lastUpstreamHttpError = { status, detail: spec.redactor.text(detail).slice(0, 500) };
      }
    },
    onUpstreamTransportError: (_reason, isSubagent, isCompaction) => {
      if (!isSubagent && !isCompaction) {
        lastUpstreamHttpError = null;
      }
    },
    onResponseComplete: (_summary, _tap, isSubagent, isCompaction) => {
      if (!isSubagent && !isCompaction) {
        lastUpstreamHttpError = null;
      }
    },
  }) : undefined;
  const effectiveGatewayUrl = modelGateway?.gatewayUrl ?? antigravityGatewayUrl;
  const effectiveSocketPath = modelGateway?.socketPath ?? antigravitySocketPath;
  // At the limit a CLI that only waits for its model reply pauses too: the reply is stopped before the CLI sees it.
  const offLimit = !acp && modelGateway ? spec.pause?.onLimit(() => { if (modelGateway.freeze()) pause('Paused for maintenance while waiting for a model reply; the request is sent again after the update.'); }) : undefined;

  // The CLI and the commands it runs in the computer may use this role's SSH targets while the run token stands (#1379).
  // A local runner has no agent socket, so it gets none.
  const sshGrant = transport.kind === 'workspace' && spec.roleRun && spec.task?.repository_id
    ? sshAccess.issue({
      store: spec.store, repository: String(spec.task.repository_id), task: String(spec.task.id), role: spec.roleRun.role,
      trusted: spec.harnessAccess?.trustedCheckout === true, live: () => { runAccess.check(runAccess.token); return true; },
    })
    : transport.kind === 'workspace' && spec.assistantSsh
      ? sshAccess.issueAssistant({
        store: spec.store,
        computerKey: spec.assistantSsh.computerKey,
        subject: spec.assistantSsh.subject,
        repository: spec.assistantSsh.repository ?? null,
        resolve: spec.assistantSsh.resolve,
        verify: spec.assistantSsh.verify,
        live: () => {
          try { runAccess.check(runAccess.token); return spec.assistantSsh!.live(); } catch { return false; }
        },
      })
      : null;
  const secretGrant = spec.roleRun && spec.task?.repository_id
    ? secretAccess.issue({
      store: spec.store, repository: String(spec.task.repository_id), task: String(spec.task.id), role: spec.roleRun.role,
      trusted: spec.harnessAccess?.trustedCheckout === true, live: () => { runAccess.check(runAccess.token); return true; },
    })
    : spec.assistantSecrets
      ? secretAccess.issueAssistant({
        store: spec.store,
        subject: spec.assistantSecrets.subject,
        actorId: spec.assistantSecrets.actorId,
        repository: spec.assistantSecrets.repository ?? null,
        defaultProject: spec.assistantSecrets.defaultProject ?? null,
        resolveProjects: spec.assistantSecrets.resolveProjects,
        verify: spec.assistantSecrets.verify,
        live: () => {
          try { runAccess.check(runAccess.token); return spec.assistantSecrets!.live(); } catch { return false; }
        },
      })
      : null;
  const githubApiUrl = spec.containerOptions?.githubApiUrl;
  const readTokens = await new ScopedReadTokens(spec, 64).open();

  const mcpTools = platformTools.map(t => ({
    name: t.function.name,
    description: t.function.description,
    inputSchema: t.function.parameters,
  }));

  const isLocalTransport = transport.kind === 'local'
    || (spec.roleWorkspace as any)?.manager instanceof LocalManager
    || (spec.pi?.workspace as any)?.manager instanceof LocalManager
    || spec.containerOptions?.manager instanceof LocalManager;
  const skillSetConfig = toHarnessSkillSetConfig(spec.harnessSkillSet, isLocalTransport);
  const instanceId = randomId();
  const harnessConfig = {
    instance_id: instanceId,
    harness: launch.cli,
    ...(acp ? { acp_product: launch.acpProduct, acp_local_lease_ms: launch.acpLocalLeaseMs } : {}),
    ...(icode || workswarm ? { acp_model: {
      interface_type: launch.primaryModel?.protocol?.interface_type ?? 'openai-chat-completions',
      context_window: launch.primaryModel?.capabilities?.context_window ?? DEFAULT_CONTEXT_WINDOW,
      max_output_tokens: (() => {
        const modelMax = launch.primaryModel?.capabilities?.max_output_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
        return spec.maxOutputTokens !== undefined ? Math.min(spec.maxOutputTokens, modelMax) : modelMax;
      })(),
      image_input: launch.primaryModel?.capabilities?.image_input ?? false,
    } } : {}),
    model_transport: localConfig ? 'local_config' : 'gateway',
    ...(localConfig ? { model_source: 'local_config' } : {}),
    ...(effectiveGatewayUrl ? { model_gateway_url: effectiveGatewayUrl } : {}),
    ...(effectiveSocketPath ? { model_gateway_socket: effectiveSocketPath } : {}),
    ...(antigravityRelaySpec ? {
      antigravity_account: antigravityRelaySpec.metadata,
      ...(antigravityRelaySpec.model ? { antigravity_model: antigravityRelaySpec.model } : {}),
      ...(antigravityRelaySpec.effort ? { antigravity_effort: antigravityRelaySpec.effort } : {}),
    } : {}),
    ...(!localConfig && launch.modelProvider ? { model_provider: launch.modelProvider } : {}),
    ...(launch.claudeHomeOverride ? { claude_home_override: launch.claudeHomeOverride } : {}),
    executable,
    ...(executableArgs.length ? { executable_args: executableArgs } : {}),
    ...(nodeExecutable ? { node_executable: nodeExecutable } : {}),
    run_token: runToken,
    ...(!localConfig && launch.model ? { model: launch.model } : {}),
    system_prompt: launch.systemPrompt ?? '',
    max_turns: spec.harnessAccess ? spec.harnessTurnLimit : launch.maxTurns ?? spec.maxTurns,
    execution_access: spec.harnessAccess,
    ...(skillSetConfig ? { skill_set: skillSetConfig } : {}),
    max_output_tokens: launch.maxOutputTokens ?? spec.maxOutputTokens ?? launch.primaryModel?.capabilities?.max_output_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    session_id: launch.sessionId ?? null,
    resume: Boolean(launch.resume),
    session_key: launch.sessionKey ?? spec.harnessSessionKey ?? 'default',
    state_workspace_id: transport.stateWorkspaceId,
    ...(launch.codexHomeOverride ? { codex_home_override: launch.codexHomeOverride } : {}),
    egress: transport.egress,
    github_host: launch.githubHost ?? githubHostFromApiUrl(githubApiUrl),
    allow_http_git: Boolean(launch.allowHttpGit ?? spec.containerOptions?.allowHttpGit),
    ...(launch.extraEnv || spec.containerOptions?.extraEnv || (transport.kind === 'local' && secretGrant && effectiveGatewayUrl)
      ? { extra_env: {
        ...(spec.containerOptions?.extraEnv ?? {}),
        ...(launch.extraEnv ?? {}),
        ...(transport.kind === 'local' && secretGrant && effectiveGatewayUrl
          ? { BOT_SECRET_GATEWAY_URL: effectiveGatewayUrl, BOT_SECRET_GRANT: secretGrant.payload.grant }
          : {}),
      } }
      : {}),
    mcp_tools: mcpTools,
  };

  const configBytes = Buffer.from(JSON.stringify(harnessConfig), 'utf8');
  if (configBytes.length > 2 * 1024 * 1024) {
    stop('agent_context_too_large', 'waiting_configuration', `容器 Harness 启动配置大小 ${configBytes.length} 字节，超过 2 MiB 上限。`);
  }
  for (let offset = 0; offset < configBytes.length || offset === 0; offset += RUNNER_TRANSFER_CHUNK_BYTES) {
    const saved = await transport.deliver({
      type: 'workspace_harness_config',
      base64: configBytes.subarray(offset, offset + RUNNER_TRANSFER_CHUNK_BYTES).toString('base64'),
      offset,
      final: offset + RUNNER_TRANSFER_CHUNK_BYTES >= configBytes.length,
    });
    if (saved?.error) {
      stop('execution_interrupted', 'waiting_environment', `写入容器 Harness 配置失败（${saved.detail || saved.error}）。`);
    }
    if (configBytes.length === 0) break;
  }

  let started: any;
  try {
    const startGrants = {
      ...(sshGrant ? { ssh: sshGrant.payload } : {}),
      ...(transport.kind === 'workspace' && secretGrant ? { secrets: secretGrant.payload } : {}),
    };
    started = await transport.deliver({ type: 'workspace_harness_start', instance_id: instanceId }, startGrants);
    if (!started?.started) {
      if (started?.error === 'claude_local_config_missing' || started?.error === 'codex_local_config_missing') {
        const detail = started.error === 'claude_local_config_missing'
          ? '项目电脑中缺少 /workspace/home/.claude/settings.json 或 /workspace/home/.claude/.credentials.json，不会回退到平台模型。'
          : '项目电脑中缺少 /workspace/home/.codex/config.toml 或 /workspace/home/.codex/auth.json，不会回退到平台模型。';
        stop(started.error, 'waiting_configuration', detail);
      }
      const reason = started?.detail || started?.error || (started?.state ? `state:${String(started.state)}` : 'startup_failed');
      stop('execution_interrupted', 'waiting_environment', `启动容器内 ${launch.backendId ?? launch.cli} 失败：${spec.redactor.text(String(reason))}。`);
    }
  } catch (error) {
    sshGrant?.close();
    secretGrant?.close();
    offLimit?.();
    await Promise.allSettled([
      transport.reap(instanceId, false),
      modelGateway?.close(),
      antigravitySession?.close(),
      antigravityLoopback?.close(),
      dispatcher.close(),
      readTokens?.revoke(),
    ]);
    transport.close?.();
    throw error;
  }
  const startedPid = typeof started?.pid === 'number' ? started.pid : null;
  const pollWaitMs = Number.isSafeInteger(launch.pollWaitMs) && (launch.pollWaitMs as number) >= 0
    ? Math.min(launch.pollWaitMs as number, 1000)
    : 150;

  let stdoutOffset = 0;
  let exitInfo: ContainerHarnessExit | null = null;
  let resolveExit!: (info: ContainerHarnessExit) => void;
  let rejectExit!: (error: unknown) => void;
  const exitPromise = new Promise<ContainerHarnessExit>((ok, no) => {
    resolveExit = ok;
    rejectExit = no;
  });
  exitPromise.catch(() => {});

  const answered = new Set<string>();
  const failed = new Set<string>();
  const inFlight = new Map<string, Promise<void>>();
  let backgroundError: unknown = null;
  let stopPolling = false;
  let superseded = false;
  let cancelSignaled = false;
  let wakePoll: (() => void) | null = null;
  let wakePending = false;
  const replyAbort = new AbortController();
  const mailboxRetry: ManagerRetryOptions = {
    policy: launch.managerReadRetry ?? managerReadRetry,
    log: transport.log,
    guard: spec.guard,
    signal: replyAbort.signal,
  };

  const notifyWake = () => {
    if (wakePoll) {
      const fn = wakePoll;
      wakePoll = null;
      fn();
    } else {
      wakePending = true;
    }
  };

  const waitNextPoll = (ms: number) => {
    if (wakePending || stopPolling) {
      wakePending = false;
      return Promise.resolve();
    }
    return new Promise<void>(resolveWait => {
      const timer = setTimeout(() => {
        if (wakePoll === done) wakePoll = null;
        resolveWait();
      }, ms);
      const done = () => {
        clearTimeout(timer);
        resolveWait();
      };
      wakePoll = done;
    });
  };

  const startBackground = (idKey: string, work: () => Promise<void>) => {
    if (answered.has(idKey) || failed.has(idKey) || inFlight.has(idKey) || backgroundError !== null) return;
    if (answered.size > 4096) {
      const oldest = answered.values().next().value;
      if (oldest) answered.delete(oldest);
    }
    const job = work()
      .then(() => { answered.add(idKey); }, err => {
        failed.add(idKey);
        backgroundError ??= err;
        if (!replyAbort.signal.aborted) replyAbort.abort(err);
      })
      .finally(() => { inFlight.delete(idKey); notifyWake(); });
    inFlight.set(idKey, job);
  };

  const collectKnownIds = (prefix: 'tool:' | 'token:', limit = 512): string[] => {
    const ids: string[] = [];
    const seen = new Set<string>();
    const add = (key: string) => {
      if (!key.startsWith(prefix)) return;
      const raw = key.slice(prefix.length);
      if (/^[a-f0-9]{48}$/.test(raw) && !seen.has(raw)) {
        seen.add(raw);
        ids.push(raw);
      }
    };
    for (const k of inFlight.keys()) { add(k); if (ids.length >= limit) return ids; }
    for (const k of failed) { add(k); if (ids.length >= limit) return ids; }
    const recent = [...answered];
    for (let i = recent.length - 1; i >= 0 && ids.length < limit; i--) add(recent[i]!);
    return ids;
  };

  const handleTokenRequest = async (tokenRequest: any) => {
    const id = String(tokenRequest?.id ?? '');
    if (!/^[a-f0-9]{48}$/.test(id)) stop('model_request_invalid');
    const purpose = tokenRequest?.purpose === 'gh' ? 'gh' : 'git';
    const requestedRepo = typeof tokenRequest?.repository === 'string' && tokenRequest.repository.trim()
      ? tokenRequest.repository.trim()
      : undefined;
    let reply: Record<string, unknown>;
    try {
      spec.runAccess!.check(tokenRequest?.token, 'github:read_token');
      await spec.guard();
      if (!readTokens) {
        spec.onDenied?.('github_read_token', 'github_read_token_not_allowed');
        reply = { error: 'github_read_token_not_allowed' };
      } else {
        reply = await readTokens.issue(purpose, requestedRepo);
      }
    } catch (error) {
      const code = String((error as any)?.code ?? 'github_read_token_unavailable');
      if (tokenRequest?.token !== runToken && /^(?:run_token_|lease_epoch_stale$)/.test(code)) {
        spec.onDenied?.('github_read_token', code);
        reply = { error: code };
      } else if (code === 'run_token_capability_denied') {
        spec.onDenied?.('github_read_token', code);
        reply = { error: 'github_read_token_not_allowed' };
      } else if (/^(?:run_token_|lease_epoch_stale$)/.test(code)) {
        await deliverMailboxTokenReply({ error: code }, id, request => transport.deliver(request), mailboxRetry).catch(() => {});
        throw error;
      } else if (error instanceof TaskError && ['github_app_required', 'github_read_token_not_allowed', 'github_read_token_limit', 'github_read_token_not_read_only'].includes(error.code)) {
        reply = { error: error.code };
      } else {
        await spec.guard();
        reply = { error: error instanceof TaskError ? error.code : 'github_read_token_unavailable' };
      }
    }
    await deliverMailboxTokenReply(reply, id, request => transport.deliver(request), mailboxRetry);
  };

  const drainStdoutFromPoll = (polled: any) => {
    if (typeof polled.stdout_base64 === 'string' && polled.stdout_base64.length > 0) {
      const bytes = Buffer.from(polled.stdout_base64, 'base64');
      stdoutOffset = Number.isSafeInteger(polled.next_offset) ? polled.next_offset : stdoutOffset + bytes.length;
      return onStdoutChunk(bytes, stdoutOffset);
    } else if (Number.isSafeInteger(polled.next_offset)) {
      stdoutOffset = polled.next_offset;
    }
  };

  const pollLoop = (async () => {
    let idlePolls = 0;
    let lastHeartbeat = 0;
    try {
      while (!stopPolling) {
        if (backgroundError !== null) throw backgroundError;
        wakePending = false;

        let renew = false;
        if (acp && !signal.aborted && !cancelSignaled && Date.now() - lastHeartbeat >= 1000) {
          try {
            runAccess.check(runToken);
            renew = true;
            lastHeartbeat = Date.now();
          } catch (error) {
            cancelSignaled = true;
            dispatcher.halt();
            launch.manualCancel?.(error);
            if (!launch.manualCancel) throw error;
          }
        }
        const polled = await transport.deliver({
          type: 'workspace_harness_poll',
          offset: stdoutOffset,
          instance_id: instanceId,
          wait_ms: pollWaitMs,
          known_tool_ids: collectKnownIds('tool:'),
          known_token_ids: collectKnownIds('token:'),
          ...(renew ? { lease_heartbeat: true } : {}),
        });
        if (polled?.error === 'disk_full') {
          stop('disk_full', 'waiting_environment', '项目容器工作卷空间不足，容器内 Agent 已停止。');
        }
        const leaseExpired = acp && polled?.state === 'interrupted' && polled.error === 'acp_lease_expired';
        if (polled?.error && !leaseExpired) {
          stop('execution_interrupted', 'waiting_environment', `轮询容器内 ${launch.backendId ?? launch.cli} 失败：${spec.redactor.text(String(polled.detail || polled.error))}。`);
        }
        if (
          polled?.state === 'superseded' ||
          (typeof polled?.instance_id === 'string' && polled.instance_id && polled.instance_id !== instanceId) ||
          (startedPid !== null && typeof polled?.pid === 'number' && polled.pid !== startedPid)
        ) {
          superseded = true;
          stop('execution_interrupted', 'waiting_environment', `容器内 ${launch.backendId ?? launch.cli} 会话已被新运行接管或进程身份不匹配。`);
        }

        if (leaseExpired && !cancelSignaled) {
          cancelSignaled = true;
          dispatcher.halt();
          await modelGateway?.close();
          await antigravitySession?.close();
        }

        const prevOffset = stdoutOffset;
        // The guard flushes usage already queued by the driver. Do not let a tool from this poll
        // overtake the PostgreSQL lookup that decides whether this chunk needs an external receipt.
        await drainStdoutFromPoll(polled);
        const hadStdout = stdoutOffset > prevOffset;

        if (backgroundError !== null) throw backgroundError;

        if (launch.manualCancel) {
          if (!cancelSignaled) {
            if (signal.aborted) {
              cancelSignaled = true;
              dispatcher.halt();
              launch.manualCancel(signal.reason ?? new TaskError('harness_cancelled', 'cancelled'));
            } else {
              try {
                await spec.guard();
              } catch (guardErr) {
                cancelSignaled = true;
                if (!replyAbort.signal.aborted) replyAbort.abort(guardErr);
                dispatcher.halt();
                launch.manualCancel(guardErr);
              }
            }
          }
        } else {
          await spec.guard();
          if (signal.aborted) throw signal.reason ?? new TaskError('harness_cancelled', 'cancelled');
        }

        let hadNewRequests = false;
        if (!cancelSignaled) {
          for (const tokenReq of polled.token_requests ?? []) {
            if (tokenReq?.stub) continue;
            const id = String(tokenReq?.id ?? '');
            if (id) {
              hadNewRequests = true;
              startBackground('token:' + id, () => handleTokenRequest(tokenReq));
            }
          }
        }

        for (const toolReq of polled.tool_requests ?? []) {
          if (toolReq?.stub) continue;
          const id = String(toolReq?.id ?? '');
          if (!id) continue;
          hadNewRequests = true;
          if (toolReq?.oversized) {
            startBackground('tool:' + id, async () => {
              await deliverMailboxToolReply(
                { error: 'tool_request_too_large' },
                id,
                chunk => transport.deliver(chunk),
                '发送超大工具请求错误回执时中断。',
                mailboxRetry,
              );
            });
            continue;
          }
          startBackground('tool:' + id, async () => {
            await handleMailboxToolRequest(dispatcher, spec.redactor, toolReq, chunk => transport.deliver(chunk), mailboxRetry);
          });
        }

        if (polled.has_more) {
          idlePolls = 0;
          continue;
        }

        if (['completed', 'failed', 'interrupted', 'missing'].includes(String(polled.state ?? ''))) {
          if (inFlight.size) await Promise.allSettled([...inFlight.values()]);
          await modelGateway?.drain();
          await antigravitySession?.drain();
          if (backgroundError !== null) throw backgroundError;
          // Drain any final stdout bytes emitted right before exit.
          if (Number.isSafeInteger(polled.stdout_size) && polled.stdout_size > stdoutOffset) continue;
          exitInfo = {
            state: String(polled.state),
            exit_code: typeof polled.exit_code === 'number' ? polled.exit_code : null,
            signal: typeof polled.signal === 'string' ? polled.signal : null,
            error: typeof polled.error === 'string' ? polled.error : null,
            stderr_tail: typeof polled.stderr_tail === 'string' ? spec.redactor.text(polled.stderr_tail) : '',
          };
          launch.onExit?.(exitInfo);
          resolveExit(exitInfo);
          return;
        }

        if (hadStdout || hadNewRequests) {
          idlePolls = 0;
          await waitNextPoll(15);
        } else {
          idlePolls++;
          await waitNextPoll(Math.min(300, 25 * (2 ** Math.min(idlePolls - 1, 4))));
        }
      }
    } catch (err) {
      rejectExit(err);
    }
  })();

  let stdinQueue: Promise<void> = Promise.resolve();
  const enqueueStdin = (work: () => Promise<void>) => {
    const next = stdinQueue.then(work, work);
    stdinQueue = next.catch(() => {});
    return next;
  };

  const writeStdin = (chunk: string | Buffer, closeAfter = false) =>
    enqueueStdin(async () => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      if (bytes.length === 0 && !closeAfter) return;
      for (let at = 0; at < bytes.length || at === 0; at += RUNNER_TRANSFER_CHUNK_BYTES) {
        const slice = bytes.subarray(at, at + RUNNER_TRANSFER_CHUNK_BYTES);
        const isLast = at + RUNNER_TRANSFER_CHUNK_BYTES >= bytes.length;
        const res = await transport.deliver({
          type: 'workspace_harness_stdin',
          instance_id: instanceId,
          ...(slice.length ? { base64: slice.toString('base64') } : {}),
          ...(closeAfter && isLast ? { final: true } : {}),
        });
        if (res?.stale_instance) {
          superseded = true;
          throw new TaskError('execution_interrupted', 'waiting_environment', 'harness_instance_superseded');
        }
        if (res?.error) throw new TaskError('execution_interrupted', 'waiting_environment', String(res.detail || res.error));
        if (bytes.length === 0) break;
      }
      notifyWake();
    });

  const closeStdin = () =>
    enqueueStdin(async () => {
      const send = signal.aborted || cancelSignaled || stopPolling ? transport.deliverCleanup : transport.deliver;
      await send({ type: 'workspace_harness_stdin', instance_id: instanceId, final: true }).catch(() => {});
      notifyWake();
    });

  const interrupt = async (mode: 'graceful' | 'kill' = 'graceful', graceMs?: number) => {
    const res = await transport.deliverCleanup({
      type: 'workspace_harness_interrupt',
      mode,
      instance_id: instanceId,
      ...(graceMs ? { grace_ms: graceMs } : {}),
    }).catch(() => null);
    if (res?.stale_instance) superseded = true;
    notifyWake();
  };

  const onAbort = () => {
    const reason = signal.reason ?? new TaskError('harness_cancelled', 'cancelled');
    if (!replyAbort.signal.aborted) replyAbort.abort(reason);
    dispatcher.halt();
    if (launch.manualCancel) {
      if (!cancelSignaled) {
        cancelSignaled = true;
        launch.manualCancel(reason);
      }
    } else {
      void interrupt('graceful', 1500);
    }
    notifyWake();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();

  const handle: RunningContainerHarness<T> = {
    started,
    workspaceId: transport.workspaceId,
    stateWorkspaceId: transport.stateWorkspaceId,
    cliVersion,
    platformTools,
    dispatcher,
    lastUpstreamHttpError: () => lastUpstreamHttpError,
    writeStdin,
    closeStdin,
    interrupt,
    waitExit: () => exitPromise,
  };

  try {
    return await drive(handle);
  } finally {
    offLimit?.();
    stopPolling = true;
    if (!replyAbort.signal.aborted) replyAbort.abort(paused ?? backgroundError ?? new TaskError('execution_interrupted', 'waiting_environment'));
    sshGrant?.close();
    secretGrant?.close();
    signal.removeEventListener('abort', onAbort);
    dispatcher.halt();
    notifyWake();
    // A paused CLI is killed while its request is still held, so it records no answer and no error for it (#1463).
    if (paused) await interrupt('kill');
    await Promise.allSettled([
      pollLoop,
      ...inFlight.values(),
      modelGateway?.close(),
      antigravitySession?.close(),
      antigravityLoopback?.close(),
      dispatcher.close(),
      readTokens?.revoke(),
      transport.reap(instanceId, superseded),
    ]);
    transport.close?.();
  }
}
