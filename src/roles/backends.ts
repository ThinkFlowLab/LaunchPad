import { existsSync } from 'node:fs';
import { icodeProductId, workswarmProductId } from '../../runner/acp-products.mjs';
import { antigravityCliProductId } from '../../runner/agent-products.mjs';
import type { Store, Row } from '../storage/database.js';
import {
  DEFAULT_AGENT_TOOLS_ROOT,
  inspectAgentTools,
} from '../harness/agent-tools.js';
import { subscriptionStatusView, type CliConfigSnapshot, type LocalConfigCli } from '../harness/subscription.js';
import { getStoreSubscriptionService } from '../subscriptions/gateway.js';
import type { SubscriptionAccountSummary } from '../subscriptions/types.js';
import { openModel, readVisibleModel, selectedModel, servesProject } from '../agent/model.js';
import { readModel } from '../models/repo.js';
import { oldRows } from '../tasks/repo/shape.js';
import { stop, TaskError } from '../agent/common.js';
import { modelProtocol } from '../models/catalog.js';
import { testUpstreamModel } from '../app/model-probe.js';
import { type Json } from '../core/security.js';
import { harnesses, listedHarnesses, type RegisteredRoleHarness } from './harness.js';
import { liveRoleConfiguration, type RoleConfiguration } from './definition.js';

export const recommendedBackend = 'pi';
const names: Record<string, string> = {
  pi: 'Pi',
  claude_code: 'Claude Code',
  codex: 'Codex',
  [antigravityCliProductId]: 'Antigravity CLI',
  [icodeProductId]: 'iCode',
  [workswarmProductId]: 'WorkSwarm',
};

export interface ModelConnectivityStatus {
  state: 'untested' | 'ok' | 'failed';
  source: 'probe' | 'relay' | null;
  model_id: string | null;
  model_name: string | null;
  checked_at: string | null;
  http_status: number | null;
  error: string | null;
  detail: string | null;
}

export interface BackendResolvedModel {
  id: string;
  name: string;
  source: 'project' | 'workflow' | 'role';
}

export interface BackendRuntimeStatus {
  /** `tool_volume`: inspected through the agent-tools volume. `declaration`: the driver declared where it runs (#1042). */
  source: 'tool_volume' | 'declaration';
  ready: boolean;
  status: 'ready' | 'unavailable';
  volume_root: string;
  volume_present: boolean;
  cli_installed: boolean;
  installed_versions: string[];
  compatible_versions: string[];
  incompatible_versions: string[];
  selected_version: string | null;
  compatible_range: string;
  tested_version: string;
  node_version: string | null;
  config_override: boolean;
  model_relay_ready: boolean;
  model_count: number;
  resolved_model: BackendResolvedModel | null;
  connectivity: ModelConnectivityStatus;
  reason_code: string | null;
  reason: string | null;
  subscription: ReturnType<typeof subscriptionStatusView> | null;
  cli_subscriptions?: { cli: 'antigravity_cli'; accounts: SubscriptionAccountSummary[] } | null;
}

const emptyConnectivity = (): ModelConnectivityStatus => ({
  state: 'untested',
  source: null,
  model_id: null,
  model_name: null,
  checked_at: null,
  http_status: null,
  error: null,
  detail: null,
});

export async function recordModelProbeResult(store: Store, modelRow: Row, probe: Json): Promise<ModelConnectivityStatus> {
  const checkedAt = new Date().toISOString();
  const ok = probe.ok === true;
  const httpStatus = typeof probe.status === 'number' ? probe.status : null;
  const error = !ok && typeof probe.error === 'string' ? probe.error : null;
  const message = !ok && typeof probe.message === 'string' && probe.message.trim() ? probe.message.trim() : null;
  const detail = ok
    ? null
    : [httpStatus ? `HTTP ${httpStatus}` : null, error, message].filter(Boolean).join(' · ') || '上游模型连通探测失败';
  const entry = {
    ok,
    status: httpStatus,
    error,
    detail,
    checked_at: checkedAt,
    version: Number(modelRow.version ?? 1),
    model_updated_at: String(modelRow.updated_at ?? ''),
  };
  await store.settings.set(`model_probe:${String(modelRow.id)}`, entry);
  return {
    state: ok ? 'ok' : 'failed',
    source: 'probe',
    model_id: String(modelRow.id),
    model_name: String(modelRow.model_name),
    checked_at: checkedAt,
    http_status: httpStatus,
    error,
    detail,
  };
}

// Real terminal request states written by `finishModelRequest` / `recordExternalModelRequest`, plus legacy test aliases.
const connectivityOkStates = new Set(['received', 'external_received', 'external_usage_unknown', 'succeeded']);
const connectivityFailStates = new Set(['http_error', 'transport_error', 'invalid_response', 'failed']);
const connectivityTerminalStates = new Set([...connectivityOkStates, ...connectivityFailStates]);
const connectivityTailScanLimit = 64;

export async function modelConnectivity(
  store: Store,
  repositoryId: string | null,
  modelRow: Row | null | undefined,
  cache?: Map<string, ModelConnectivityStatus>,
): Promise<ModelConnectivityStatus> {
  if (!modelRow?.id) return emptyConnectivity();
  const modelId = String(modelRow.id);
  const modelName = String(modelRow.model_name ?? '');
  const updatedAt = String(modelRow.updated_at ?? '');
  const version = Number(modelRow.version ?? 1);
  const cacheKey = cache ? `${repositoryId ?? ''}:${modelId}:${version}:${updatedAt}` : '';
  const cached = cacheKey ? cache!.get(cacheKey) : undefined;
  if (cached) return cached;

  let probeCandidate: ModelConnectivityStatus | null = null;
  const savedProbe = store.settings.get(`model_probe:${modelId}`);
  if (savedProbe) {
    try {
      const saved = savedProbe as Record<string, any>;
      if (saved && saved.version === version && saved.model_updated_at === updatedAt && typeof saved.checked_at === 'string') {
        probeCandidate = {
          state: saved.ok === true ? 'ok' : 'failed',
          source: 'probe',
          model_id: modelId,
          model_name: modelName,
          checked_at: saved.checked_at,
          http_status: typeof saved.status === 'number' ? saved.status : null,
          error: typeof saved.error === 'string' ? saved.error : null,
          detail: typeof saved.detail === 'string' ? saved.detail : null,
        };
      }
    } catch {}
  }

  let relayCandidate: ModelConnectivityStatus | null = null;
  if (repositoryId) {
    // The latest finished request since the model last changed (`model_request_repo_model`); ties by id.
    const sql = store.pg.sql, since = Date.parse(updatedAt);
    const tail = async (limit: number) => oldRows(await sql`SELECT state, http_status, requested_at, finished_at FROM model_requests
      WHERE repository_id=${repositoryId} AND model_id=${modelId}
        ${Number.isNaN(since) ? sql`` : sql`AND requested_at>=${new Date(since)}`}
      ORDER BY requested_at DESC, id DESC LIMIT ${limit}`);
    const [latest] = await tail(1);
    const terminal = (r: Row) => connectivityTerminalStates.has(String(r.state ?? ''));
    const req = !latest || terminal(latest) ? latest : (await tail(connectivityTailScanLimit)).find(terminal);
    if (req) {
      const reqState = String(req.state ?? '');
      const ok = connectivityOkStates.has(reqState);
      const httpStatus = typeof req.http_status === 'number' ? req.http_status : null;
      const checkedAt = String(req.finished_at || req.requested_at || '');
      const errCode = httpStatus ? `HTTP ${httpStatus}` : (reqState && reqState !== 'failed' ? reqState : 'relay_request_failed');
      relayCandidate = {
        state: ok ? 'ok' : 'failed',
        source: 'relay',
        model_id: modelId,
        model_name: modelName,
        checked_at: checkedAt || null,
        http_status: httpStatus,
        error: ok ? null : errCode,
        detail: ok ? null : (httpStatus ? `最近一次模型请求失败（HTTP ${httpStatus}）` : '最近一次模型请求失败'),
      };
    }
  }

  let result: ModelConnectivityStatus;
  if (probeCandidate && relayCandidate) {
    result = (relayCandidate.checked_at ?? '') > (probeCandidate.checked_at ?? '') ? relayCandidate : probeCandidate;
  } else if (probeCandidate) {
    result = probeCandidate;
  } else if (relayCandidate) {
    result = relayCandidate;
  } else {
    result = {
      state: 'untested',
      source: null,
      model_id: modelId,
      model_name: modelName,
      checked_at: null,
      http_status: null,
      error: null,
      detail: null,
    };
  }
  if (cacheKey) cache!.set(cacheKey, result);
  return result;
}

export async function probeRepositoryModel(
  store: Store,
  repositoryId: string,
  options: { role?: string; modelId?: string; workflow?: string } = {},
): Promise<ModelConnectivityStatus> {
  const workflow = options.workflow || 'development.issue';
  let row: Row | undefined;
  if (options.modelId) {
    row = await readVisibleModel(store, repositoryId, options.modelId);
    if (!row?.api_key) return stop('role_model_not_available', 'waiting_configuration', `模型 ${options.modelId} 不可用或缺少凭据。`);
  } else if (options.role) {
    const config = await liveRoleConfiguration(store, repositoryId);
    const roleDef = config.roles.find(r => r.role_id === options.role);
    if (roleDef?.model_profile_ref?.model_id) {
      row = await readVisibleModel(store, repositoryId, roleDef.model_profile_ref.model_id);
      if (!row?.api_key) return stop('role_model_not_available', 'waiting_configuration', `角色 ${options.role} 指定的模型不可用或缺少凭据。`);
    }
  }
  if (!row) {
    const selected = await selectedModel(store, repositoryId, workflow);
    row = await readVisibleModel(store, repositoryId, selected.id);
    if (!row?.api_key) return stop('model_not_configured', 'waiting_configuration', '项目尚未配置可用默认模型。');
  }
  const opened = openModel(store, row);
  const proto = modelProtocol(store, row as any);
  const probe = await testUpstreamModel(String(row.api_url), opened.key, String(row.model_name), {
    interface_type: proto.interface_type,
    auth_header: proto.auth_header,
  });
  return recordModelProbeResult(store, row, probe);
}

const cliReasonMessages: Record<string, (label: string, root: string, range: string, versions: string[]) => string> = {
  agent_tools_volume_missing: (label, root) =>
    `只读工具卷 ${root} 未挂载；需挂载 agent-tools 卷并安装 ${label} CLI。`,
  platform_arch_unsupported: (label) =>
    `当前主机架构暂不支持容器内 ${label} CLI 工具卷。`,
  cli_not_installed: (label, root, range) =>
    `工具卷 ${root} 中尚未安装 ${label} CLI（兼容范围 ${range}）。`,
  cli_version_incompatible: (label, _root, range, versions) =>
    `工具卷中已安装的 ${label} 版本（${versions.join('、') || '无'}）不在兼容范围 ${range} 内。`,
};

interface BackendProjectOptions {
  connectivityCache?: Map<string, ModelConnectivityStatus>;
  configuration: RoleConfiguration;
  modelCount: number;
  defaultModel: () => ReturnType<typeof selectedModel>;
}
interface BackendProjectReads {
  connectivityCache: Map<string, ModelConnectivityStatus>;
  configuration: RoleConfiguration;
  modelCount: number;
  defaultModel: () => Promise<{ model: Awaited<ReturnType<typeof selectedModel>>; row: Row | undefined }>;
}

/** The model a backend would relay to, with the same default model and configuration as the other rows. */
async function backendModel(cli: string, store?: Store, repositoryId?: string, project?: BackendProjectReads) {
  let modelCount = store ? 0 : 1;
  let resolvedModel: BackendResolvedModel | null = null;
  let resolvedModelRow: Row | null = null;
  let modelErrorCode: string | null = null;
  const supportedApis = harnesses.find(h => h.id === cli)?.model_api ?? [];
  const isCompatible = (row: Row | null | undefined) => {
    if (!row || !store || !supportedApis.length) return Boolean(row);
    const proto = modelProtocol(store, row as any);
    return supportedApis.includes(proto.interface_type);
  };

  if (store && repositoryId && project) {
    modelCount = project.modelCount;
    try {
      const { model, row } = await project.defaultModel();
      if (row && isCompatible(row)) {
        resolvedModel = { id: String(model.id), name: String(model.model), source: 'project' };
        resolvedModelRow = row;
      } else if (row) {
        modelErrorCode = 'harness_model_api_unsupported';
      }
    } catch (err) {
      modelErrorCode = err instanceof TaskError ? err.code : 'model_not_configured';
    }
    if (!resolvedModel) {
      const boundRoles = project.configuration.roles.filter(
        r => r.enabled && r.harness_ref.id === cli && r.harness_ref.model_source !== 'local_config',
      );
      if (boundRoles.length > 0) {
        const rows = await Promise.all(boundRoles.map(r =>
          r.model_profile_ref?.model_id ? readVisibleModel(store, repositoryId, r.model_profile_ref.model_id) : undefined,
        ));
        if (rows.every(r => Boolean(r?.api_key) && isCompatible(r))) {
          const first = rows[0]!;
          resolvedModel = { id: String(first.id), name: String(first.model_name), source: 'role' };
          resolvedModelRow = first;
          modelErrorCode = null;
        }
      }
    }
  }

  const modelRelayReady = store && repositoryId ? Boolean(resolvedModel) : modelCount > 0;
  const connectivity =
    store && repositoryId && resolvedModelRow
      ? await modelConnectivity(store, repositoryId, resolvedModelRow, project?.connectivityCache)
      : emptyConnectivity();

  return { modelCount, modelRelayReady, resolvedModel, connectivity, modelErrorCode, supportedApis };
}

function relayUnavailable(label: string, modelCount: number, modelErrorCode?: string | null, supportedApis: readonly string[] = []) {
  if (modelErrorCode === 'harness_model_api_unsupported') {
    const apis = supportedApis.length ? `（${label} 仅支持 ${supportedApis.join('、')}）` : '';
    return `项目默认模型使用的接口协议与 ${label} 不兼容${apis}，请在项目「模型」页添加兼容协议的模型，或为使用 ${label} 的角色单独指定兼容模型。`;
  }
  return modelCount > 0
    ? `项目已有 ${modelCount} 个带密钥模型，但尚未选择项目默认模型（请在项目设置选择默认模型，或为使用 ${label} 的角色单独指定模型）。`
    : '项目尚未配置可用于容器内模型中转的上游模型与凭据。';
}

async function containerCliStatus(
  cli: LocalConfigCli,
  store?: Store,
  repositoryId?: string,
  toolsRoot?: string,
  cliConfig?: CliConfigSnapshot | null,
  project?: BackendProjectReads,
): Promise<BackendRuntimeStatus> {
  const root = toolsRoot ?? process.env.BOT_AGENT_TOOLS_DIR ?? DEFAULT_AGENT_TOOLS_ROOT;
  const inspected = inspectAgentTools(root);
  const info = inspected.clis[cli];
  const label = names[cli] ?? cli;
  const overrideVar = cli === 'claude_code' ? 'BOT_CLAUDE_CODE_CONFIG' : 'BOT_CODEX_CONFIG';
  const configOverride = Boolean(process.env[overrideVar]);
  const installedVersions = [...info.compatible_versions, ...info.incompatible_versions];

  const { modelCount, modelRelayReady, resolvedModel, connectivity, modelErrorCode, supportedApis } = await backendModel(cli, store, repositoryId, project);
  const localConfigView = subscriptionStatusView(cli, cliConfig);
  const usesLocalConfig = Boolean(
    project?.configuration.roles.some(
      r => r.enabled && r.harness_ref.id === cli && r.harness_ref.model_source === 'local_config',
    ),
  );
  const displayRoot = inspected.container_root;
  let reasonCode: string | null = null;
  let reason: string | null = null;
  if (!configOverride && !info.available) {
    reasonCode = info.reason ?? 'cli_not_installed';
    const formatter = cliReasonMessages[reasonCode];
    reason = formatter
      ? formatter(label, displayRoot, info.compatible_range, installedVersions)
      : `${label} 工具卷不可用（${reasonCode}）。`;
  } else if (!modelRelayReady && !configOverride && !usesLocalConfig) {
    reasonCode = modelErrorCode ?? 'model_not_configured';
    reason = relayUnavailable(label, modelCount, modelErrorCode, supportedApis);
  }

  const ready = reasonCode === null;
  return {
    source: 'tool_volume',
    ready,
    status: ready ? 'ready' : 'unavailable',
    volume_root: displayRoot,
    volume_present: inspected.volume_present,
    cli_installed: installedVersions.length > 0 || configOverride,
    installed_versions: installedVersions,
    compatible_versions: info.compatible_versions,
    incompatible_versions: info.incompatible_versions,
    selected_version: info.selected_version,
    compatible_range: info.compatible_range,
    tested_version: info.tested_version,
    node_version: info.node_version,
    config_override: configOverride,
    model_relay_ready: modelRelayReady || configOverride,
    model_count: modelCount,
    resolved_model: resolvedModel,
    connectivity,
    reason_code: reasonCode,
    reason,
    subscription: localConfigView,
  };
}

async function antigravityCliStatus(
  store?: Store,
  toolsRoot?: string,
): Promise<BackendRuntimeStatus> {
  const root = toolsRoot ?? process.env.BOT_AGENT_TOOLS_DIR ?? DEFAULT_AGENT_TOOLS_ROOT;
  const inspected = inspectAgentTools(root);
  const info = inspected.clis.antigravity_cli;
  const label = names[antigravityCliProductId] ?? 'Antigravity CLI';
  const envBin = process.env.BOT_ANTIGRAVITY_CLI_BIN?.trim() || '';
  const configOverride = Boolean(envBin && existsSync(envBin));
  const installedVersions = [...info.compatible_versions, ...info.incompatible_versions];
  const displayRoot = inspected.container_root;
  const accounts = store ? await getStoreSubscriptionService(store).listAccountSummaries('antigravity_cli') : [];
  const hasAccounts = store ? accounts.length > 0 : true;

  let reasonCode: string | null = null;
  let reason: string | null = null;
  if (!configOverride && !info.available) {
    reasonCode = info.reason ?? 'cli_not_installed';
    const formatter = cliReasonMessages[reasonCode];
    reason = formatter
      ? formatter(label, displayRoot, info.compatible_range, installedVersions)
      : `${label} 工具卷不可用（${reasonCode}）。`;
  } else if (!hasAccounts) {
    reasonCode = 'subscription_account_required';
    reason = '尚未登录可用的 Antigravity CLI 订阅账号，请平台管理员在「系统设置 → 共享模型 → CLI 订阅账号」中完成登录。';
  }

  const ready = reasonCode === null;
  return {
    source: 'tool_volume',
    ready,
    status: ready ? 'ready' : 'unavailable',
    volume_root: displayRoot,
    volume_present: inspected.volume_present,
    cli_installed: installedVersions.length > 0 || configOverride,
    installed_versions: installedVersions,
    compatible_versions: info.compatible_versions,
    incompatible_versions: info.incompatible_versions,
    selected_version: info.selected_version,
    compatible_range: info.compatible_range,
    tested_version: info.tested_version,
    node_version: null,
    config_override: configOverride,
    model_relay_ready: hasAccounts,
    model_count: accounts.length,
    resolved_model: null,
    connectivity: emptyConnectivity(),
    reason_code: reasonCode,
    reason,
    subscription: null,
    cli_subscriptions: { cli: 'antigravity_cli', accounts },
  };
}

async function acpReleaseStatus(id: typeof icodeProductId | typeof workswarmProductId, store?: Store, repositoryId?: string, toolsRoot?: string,
  project?: BackendProjectReads): Promise<BackendRuntimeStatus> {
  const root = toolsRoot ?? process.env.BOT_AGENT_TOOLS_DIR ?? DEFAULT_AGENT_TOOLS_ROOT;
  const inspected = inspectAgentTools(root);
  const info = inspected.clis[id];
  const icode = id === icodeProductId;
  const name = info.name;
  const tested = info.tested_version;
  let reasonCode: string | null = info.available ? null : (info.reason ?? 'acp_product_not_installed');
  let reason: string | null = null;
  if (reasonCode === 'agent_tools_volume_missing') {
    reason = `工具卷 ${DEFAULT_AGENT_TOOLS_ROOT} 未挂载，无法安装 ${name}。`;
  } else if (reasonCode === 'icode_arch_unsupported' || reasonCode === 'platform_arch_unsupported') {
    reason = icode ? '当前项目电脑架构没有受支持的 iCode Linux 离线包。' : `当前主机架构暂不支持 ${name}。`;
  } else if (reasonCode === 'acp_product_not_selected') {
    reason = `尚未选用 ${name} 版本，请由平台管理员选用已安装的版本。`;
  } else if (reasonCode === 'acp_product_not_installed') {
    reason = info.removed
      ? `${name} 已由平台管理员移除，请到「系统设置 → 工作电脑与工具」重新安装。`
      : info.last_error
        ? `${name} 自动安装失败（${info.last_error}），请到「系统设置 → 工作电脑与工具」查看原因并重试。`
        : `尚未安装 ${name} ${tested}，请到「系统设置 → 工作电脑与工具」安装或等待控制面自动安装完成。`;
  } else if (reasonCode === 'acp_product_invalid') {
    reason = `无法读取当前选用的 ${name} 版本。请检查工具卷中的安装并重新安装或选用已验证的版本。`;
  }
  const model = await backendModel(id, store, repositoryId, project);
  if (info.selected_version && !model.modelRelayReady) {
    reasonCode = model.modelErrorCode ?? 'model_not_configured';
    reason = relayUnavailable(name, model.modelCount, model.modelErrorCode, model.supportedApis);
  }
  return {
    source: 'tool_volume', ready: reasonCode === null, status: reasonCode === null ? 'ready' : 'unavailable',
    volume_root: DEFAULT_AGENT_TOOLS_ROOT, volume_present: inspected.volume_present, cli_installed: info.compatible_versions.length > 0,
    installed_versions: info.compatible_versions, compatible_versions: info.compatible_versions, incompatible_versions: info.incompatible_versions,
    selected_version: info.selected_version, compatible_range: info.compatible_range, tested_version: tested,
    node_version: null, config_override: false, model_relay_ready: model.modelRelayReady,
    model_count: model.modelCount, resolved_model: model.resolvedModel, connectivity: model.connectivity,
    reason_code: reasonCode, reason, subscription: null,
  };
}

// #1042: a driver that declares `environment: 'workspace'` and task tools runs inside the project computer, but its
// install path is its own (a driver registered by integration code, outside the Agent tool volume). Nothing in the console inspects that path
// yet, so its readiness row states exactly that instead of leaving the backend without any status.
function declaredRuntimeStatus(h: RegisteredRoleHarness): BackendRuntimeStatus {
  return {
    source: 'declaration',
    ready: true,
    status: 'ready',
    volume_root: '',
    volume_present: false,
    cli_installed: false,
    installed_versions: [],
    compatible_versions: [],
    incompatible_versions: [],
    selected_version: null,
    compatible_range: '',
    tested_version: h.version,
    node_version: null,
    config_override: false,
    model_relay_ready: true,
    model_count: 0,
    resolved_model: null,
    connectivity: emptyConnectivity(),
    reason_code: null,
    reason: null,
    subscription: null,
  };
}

export async function agentBackends(store?: Store, repositoryId?: string, toolsRoot?: string, cliConfig?: CliConfigSnapshot | null,
  options?: BackendProjectOptions) {
  let project: BackendProjectReads | undefined;
  if (store && repositoryId) {
    const sql = store.pg.sql;
    const [configuration, modelCount] = options ? [options.configuration, options.modelCount] : await Promise.all([
      liveRoleConfiguration(store, repositoryId),
      sql`SELECT count(*) n FROM models m WHERE m.api_key IS NOT NULL AND ${servesProject(sql, repositoryId)}`
        .then(rows => Number(rows[0]?.n ?? 0)),
    ]);
    let resolved: ReturnType<BackendProjectReads['defaultModel']> | undefined;
    const defaultModel = async () => {
      const model = await (options ? options.defaultModel() : selectedModel(store, repositoryId));
      return { model, row: await readModel(sql, model.id) };
    };
    project = { configuration, modelCount, connectivityCache: options?.connectivityCache ?? new Map(), defaultModel: () => resolved ??= defaultModel() };
  }
  return Promise.all(listedHarnesses()
    .sort((a, b) => Number(b.id === recommendedBackend) - Number(a.id === recommendedBackend))
    .map(async h => {
      // The readiness row comes from what the driver declares (#1042): a tool-volume CLI is inspected there, any other
      // driver that declares workspace execution reports its declaration, and a control-plane driver has no volume to
      // report. Adding a backend no longer means editing a list of two ids.
      const runtime_status = h.id === icodeProductId || h.id === workswarmProductId
        ? await acpReleaseStatus(h.id, store, repositoryId, toolsRoot, project)
        : h.id === antigravityCliProductId
        ? await antigravityCliStatus(store, toolsRoot)
        : h.tool_volume
        ? await containerCliStatus(h.tool_volume as LocalConfigCli, store, repositoryId, toolsRoot, cliConfig, project)
        // Task tools alone do not place a driver in the project computer: a control-plane driver reports its evidence
        // through the platform and has no workspace install path to describe (#1192 review F2).
        : h.environment === 'workspace' && h.capabilities.raw_evidence === 'task_tools' ? declaredRuntimeStatus(h) : null;
      return {
        id: h.id,
        name: names[h.id] ?? h.id,
        available: true,
        recommended: h.id === recommendedBackend,
        version: h.version,
        kinds: h.kinds,
        model_source: h.externalModel ? 'external_harness' : 'project',
        supported_model_sources: h.id === antigravityCliProductId ? ['cli_subscription'] : h.tool_volume ? ['gateway', 'local_config'] : ['gateway'],
        supported_model_apis: h.model_api,
        integration_issue: null,
        runtime_status,
      };
    }));
}
export const plannedBackend = (_id: string) => false;
