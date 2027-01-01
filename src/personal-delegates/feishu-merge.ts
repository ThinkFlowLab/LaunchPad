import type { Store, Row } from '../storage/database.js';
import { fail, HttpError, randomId, type Json } from '../core/security.js';
import { Redactor } from '../agent/common.js';
import { GitHub, revokeInstallationToken } from '../github/client.js';
import { readAccount, readRepository } from '../tasks/repo/reads.js';
import { verifiedOrigin } from '../onboarding/public-url.js';
import { applicationAllowsTenant } from '../channels/applications.js';
import {
  resolvePersonalIdentityByFeishu,
  resolvePersonalIdentityByPrincipal,
} from '../identity/personal-identity.js';
import { evaluatePersonalGitHubPermission } from './permissions.js';
import {
  getDelegationCoverageForRepositories,
  resolvePersonalDelegationToken,
} from './auth.js';
import { PersonalDelegateGitHubClient } from './github-client.js';
import { resolveMergeRoute, type MergeDispatchRoute } from '../github/merge-dispatch.js';

export type PersonalMergeMethod = 'merge' | 'squash' | 'rebase' | 'enqueue';

export const PREPARE_PERSONAL_PR_MERGE_TOOL_NAME = 'prepare_personal_pr_merge';

export const preparePersonalPrMergeTool = {
  type: 'function',
  function: {
    name: PREPARE_PERSONAL_PR_MERGE_TOOL_NAME,
    description:
      'Verify a pull request\'s live head_sha and the requesting user\'s personal GitHub merge permission/delegation, ' +
      'then send an interactive Feishu Card 2.0 confirmation card so the maintainer can click Confirm to merge or enqueue ' +
      'the PR (supporting both GitHub native Merge Queue and LaunchPad platform serial merge queue) ' +
      'using their own personal GitHub token and GitHub native permissions (independent of the project Bot capability_ceiling). ' +
      'Never merges or enqueues silently without human click confirmation. Set shared_card=true only on scheduled group/DM digest cards ' +
      'where any authorized maintainer clicking will be checked against their own personal identity and permissions.',
    parameters: {
      type: 'object',
      properties: {
        repository: { type: 'string', description: 'Authorized repository full name (owner/repo).' },
        pr_number: { type: 'integer', minimum: 1, description: 'Open pull request number.' },
        merge_method: {
          type: 'string',
          enum: ['merge', 'squash', 'rebase', 'enqueue'],
          description: 'Merge method or merge queue enqueue (default "merge").',
        },
        expected_head_sha: {
          type: 'string',
          maxLength: 64,
          description: 'Optional expected 40-char head SHA to guard against new commits before confirmation.',
        },
        shared_card: {
          type: 'boolean',
          description: 'When true (scheduled digest card), any authorized maintainer clicking Confirm uses their own personal identity/permissions/token. Defaults to false (locked to the requesting user).',
        },
      },
      required: ['repository', 'pr_number'],
      additionalProperties: false,
    },
  },
};

export interface PersonalMergeTicketRow {
  id: string;
  connector_id: string;
  chat_id: string;
  repository_id: string;
  pr_number: number;
  head_sha: string;
  pr_title: string;
  pr_url: string;
  merge_method: PersonalMergeMethod;
  requester_principal_id: string | null;
  requester_open_id: string | null;
  expires_at: string;
  consumed_at: string | null;
  consumed_by_principal_id: string | null;
  consumed_result: Json | null;
}

function toIso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return String(v ?? '');
}

function mapTicket(row: Record<string, unknown>): PersonalMergeTicketRow {
  let result: Json | null = null;
  if (row.consumed_result) {
    result = typeof row.consumed_result === 'string'
      ? JSON.parse(row.consumed_result)
      : row.consumed_result as Json;
  }
  return {
    id: String(row.id),
    connector_id: String(row.connector_id),
    chat_id: String(row.chat_id),
    repository_id: String(row.repository_id),
    pr_number: Number(row.pr_number),
    head_sha: String(row.head_sha),
    pr_title: String(row.pr_title ?? ''),
    pr_url: String(row.pr_url ?? ''),
    merge_method: (['merge', 'squash', 'rebase', 'enqueue'].includes(String(row.merge_method))
      ? String(row.merge_method)
      : 'merge') as PersonalMergeMethod,
    requester_principal_id: row.requester_principal_id == null ? null : String(row.requester_principal_id),
    requester_open_id: row.requester_open_id == null ? null : String(row.requester_open_id),
    expires_at: toIso(row.expires_at),
    consumed_at: row.consumed_at == null ? null : toIso(row.consumed_at),
    consumed_by_principal_id: row.consumed_by_principal_id == null ? null : String(row.consumed_by_principal_id),
    consumed_result: result,
  };
}

function methodLabel(method: PersonalMergeMethod): string {
  if (method === 'enqueue') return '加入合并队列（Merge Queue）';
  if (method === 'rebase') return 'Rebase 合入';
  if (method === 'squash') return 'Squash 合入';
  return 'Merge 合入';
}

async function fetchLivePrBasic(
  store: Store,
  repository: Row,
  prNumber: number,
  apiUrl?: string,
  options: { resolveRoute?: boolean } = {},
): Promise<{
  number: number;
  nodeId: string | null;
  title: string;
  htmlUrl: string;
  state: string;
  draft: boolean;
  headSha: string;
  baseRef: string;
  mergeable: boolean | null;
  mergeableState: string;
  authorLogin: string;
  mergeRoute: MergeDispatchRoute | null;
  platformQueue: { mergeMethod: string; paused: boolean } | null;
}> {
  const github = new GitHub(store, repository, new Redactor(), async () => {}, apiUrl);
  github.purpose = 'personal_merge_preflight';
  const account = await readAccount(store, String(repository.account_id));
  const isApp = account?.type === 'github_app';
  await github.connect(
    false,
    isApp ? { pull_requests: 'read', metadata: 'read' } : undefined,
    isApp && options.resolveRoute ? { contents: 'read' } : undefined,
    false,
  );
  try {
    const pr = await github.request('GET', github.path(`/pulls/${prNumber}`));
    const baseRef = String(pr?.base?.ref ?? '');
    let mergeRoute: MergeDispatchRoute | null = null;
    let platformQueue: { mergeMethod: string; paused: boolean } | null = null;
    if (options.resolveRoute) {
      const resolved = await resolveMergeRoute(store, github, String(repository.id), baseRef || 'main').catch(() => null);
      if (resolved?.ok) {
        mergeRoute = resolved.route;
        if (resolved.route === 'platform_queue' && resolved.platformConfig?.enabled) {
          platformQueue = {
            mergeMethod: resolved.platformConfig.merge_method,
            paused: resolved.platformConfig.paused,
          };
        }
      }
    }
    return {
      number: Number(pr?.number ?? prNumber),
      nodeId: typeof pr?.node_id === 'string' && pr.node_id ? pr.node_id : null,
      title: String(pr?.title ?? ''),
      htmlUrl: String(pr?.html_url ?? `https://github.com/${repository.full_name}/pull/${prNumber}`),
      state: String(pr?.state ?? 'open').toLowerCase(),
      draft: Boolean(pr?.draft),
      headSha: String(pr?.head?.sha ?? ''),
      baseRef,
      mergeable: typeof pr?.mergeable === 'boolean' ? pr.mergeable : null,
      mergeableState: String(pr?.mergeable_state ?? 'unknown'),
      authorLogin: typeof pr?.user?.login === 'string' ? pr.user.login : '',
      mergeRoute,
      platformQueue,
    };
  } finally {
    if (github.token && isApp) {
      await revokeInstallationToken(apiUrl || 'https://api.github.com', github.token).catch(() => false);
    }
  }
}

export function buildPersonalMergeConfirmationCard(input: {
  ticketId: string;
  repositoryFullName: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  headSha: string;
  baseRef: string;
  mergeMethod: PersonalMergeMethod;
  requesterLogin?: string | null;
  sharedCard?: boolean;
  platformQueue?: { mergeMethod: string; paused: boolean } | null;
  routeUnknown?: boolean;
}): Json {
  const label = `${input.repositoryFullName}#${input.prNumber}`;
  const isPlatformQueue = Boolean(input.platformQueue);
  const effectiveMethodText = isPlatformQueue
    ? `加入 LaunchPad 平台合并队列（串行门禁通过后自动 ${input.platformQueue!.mergeMethod} 合入）`
    : methodLabel(input.mergeMethod);
  const lines = [
    `**PR**：[${label} · ${input.prTitle}](${input.prUrl})`,
    `**目标分支**：\`${input.baseRef || 'main'}\` · **提交**：\`${input.headSha.slice(0, 12)}\``,
    `**合入方式**：${effectiveMethodText}`,
    ...(isPlatformQueue && input.platformQueue!.paused
      ? ['⚠️ 当前目标分支的平台合并队列处于**暂停**状态，目前无法入队；请先在控制台恢复队列后再点击确认。']
      : []),
    ...(input.routeUnknown
      ? ['ℹ️ 暂未能读取目标分支的合并队列配置；点击确认时将以你的个人 GitHub 权限实时核验路由（若已启用队列会自动入队，不会绕过队列）。']
      : []),
    input.sharedCard
      ? '点击下方按钮将使用**点击人本人**的 GitHub 原生权限与个人源头权限表实时校验后执行（不受项目 Bot 上限限制）。'
      : `仅限发起人${input.requesterLogin ? `（**@${input.requesterLogin}**）` : ''}本人点击确认，将使用本人的 GitHub 原生权限与个人工作 App 授权执行。`,
  ];

  const isQueueAction = isPlatformQueue || input.mergeMethod === 'enqueue';
  const buttons: Json[] = [
    {
      tag: 'button',
      type: 'primary',
      text: { tag: 'plain_text', content: isQueueAction ? '确认加入合并队列' : '确认合入 PR' },
      behaviors: [{
        type: 'callback',
        value: { card_id: `pmerge:${input.ticketId}`, act: 'confirm' },
      }],
      confirm: {
        title: { tag: 'plain_text', content: isQueueAction ? '确认以个人身份加入合并队列' : '确认以个人身份执行合入' },
        text: {
          tag: 'plain_text',
          content: `将以你的 GitHub 身份对 ${label}（${input.headSha.slice(0, 10)}）执行「${effectiveMethodText}」。确认继续吗？`,
        },
      },
    },
  ];
  if (input.prUrl) {
    buttons.push({
      tag: 'button',
      type: 'default',
      text: { tag: 'plain_text', content: '查看 PR' },
      behaviors: [{ type: 'open_url', default_url: input.prUrl }],
    });
  }

  return {
    schema: '2.0',
    config: { width_mode: 'default', update_multi: true, enable_forward: false },
    header: {
      title: { tag: 'plain_text', content: `确认合入 ${label}` },
      subtitle: { tag: 'plain_text', content: 'LaunchPad 个人权限交互合入' },
      template: 'blue',
    },
    body: {
      elements: [
        { tag: 'markdown', content: lines.join('\n\n') },
        {
          tag: 'column_set',
          flex_mode: 'none',
          background_style: 'default',
          columns: buttons.map(button => ({ tag: 'column', width: 'auto', elements: [button] })),
        },
      ],
    },
  };
}

export function buildPersonalMergeGuidanceCard(input: {
  title: string;
  body: string;
  actionLabel?: string;
  actionUrl?: string | null;
  secondaryLabel?: string;
  secondaryUrl?: string | null;
}): Json {
  const buttons: Json[] = [];
  if (input.actionLabel && input.actionUrl) {
    buttons.push({
      tag: 'button',
      type: 'primary',
      text: { tag: 'plain_text', content: input.actionLabel },
      behaviors: [{ type: 'open_url', default_url: input.actionUrl }],
    });
  }
  if (input.secondaryLabel && input.secondaryUrl) {
    buttons.push({
      tag: 'button',
      type: 'default',
      text: { tag: 'plain_text', content: input.secondaryLabel },
      behaviors: [{ type: 'open_url', default_url: input.secondaryUrl }],
    });
  }
  const elements: Json[] = [{ tag: 'markdown', content: input.body }];
  if (buttons.length) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      background_style: 'default',
      columns: buttons.map(button => ({ tag: 'column', width: 'auto', elements: [button] })),
    });
  }
  return {
    schema: '2.0',
    config: { width_mode: 'default', update_multi: false, enable_forward: false },
    header: {
      title: { tag: 'plain_text', content: input.title },
      subtitle: { tag: 'plain_text', content: 'LaunchPad 个人身份与权限引导' },
      template: 'orange',
    },
    body: { elements },
  };
}

export function buildPersonalMergeReceiptCard(input: {
  repositoryFullName: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  headSha: string;
  mergeMethod: PersonalMergeMethod;
  actorLogin: string;
  detail: string;
}): Json {
  const label = `${input.repositoryFullName}#${input.prNumber}`;
  const elements: Json[] = [
    {
      tag: 'markdown',
      content: [
        `**PR**：[${label} · ${input.prTitle}](${input.prUrl})`,
        `**提交**：\`${input.headSha.slice(0, 12)}\` · **方式**：${methodLabel(input.mergeMethod)}`,
        `**执行人**：@${input.actorLogin}（个人 GitHub 权限）`,
        `**结果**：${input.detail}`,
      ].join('\n\n'),
    },
  ];
  if (input.prUrl) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      background_style: 'default',
      columns: [{
        tag: 'column',
        width: 'auto',
        elements: [{
          tag: 'button',
          type: 'default',
          text: { tag: 'plain_text', content: '查看 PR' },
          behaviors: [{ type: 'open_url', default_url: input.prUrl }],
        }],
      }],
    });
  }
  return {
    schema: '2.0',
    config: { width_mode: 'default', update_multi: true, enable_forward: false },
    header: {
      title: { tag: 'plain_text', content: `已完成：${label}` },
      subtitle: { tag: 'plain_text', content: `由 @${input.actorLogin} 通过个人权限执行` },
      template: 'green',
    },
    body: { elements },
  };
}

export interface PreparePersonalMergeOptions {
  store: Store;
  connectorId: string;
  connectorAppId: string;
  chatId: string;
  actorPrincipalId?: string | null;
  actorOpenId?: string | null;
  actorTenant?: string | null;
  resolveRepository: (selected: unknown) => Row;
  deliverCard?: (card: Json, idempotencyKey: string) => Promise<void>;
  githubUrl?: string;
  consoleOrigin?: string | null;
}

function resolveFeishuPersonalProfile(
  store: Store,
  connectorKey: string,
  tenant: string | null | undefined,
  openId: string,
) {
  const cleanOpenId = String(openId || '').trim();
  if (!cleanOpenId) return null;
  const cleanTenant = typeof tenant === 'string' ? tenant.trim() : '';
  if (cleanTenant) {
    const found = store.directory.identityOf({
      provider: 'feishu',
      host: 'open.feishu.cn',
      connector: connectorKey,
      external_tenant: cleanTenant,
      external_actor: cleanOpenId,
    });
    if (!found || found.status !== 'active') return null;
    if (found.expires_at !== null && found.expires_at <= Date.now()) return null;
    return resolvePersonalIdentityByPrincipal(store, found.principal_id);
  }
  return resolvePersonalIdentityByFeishu(store, { openId: cleanOpenId, connector: connectorKey });
}

/**
 * Tool handler for `prepare_personal_pr_merge`: checks live PR state, validates requester personal permissions
 * and working-App delegation (when not a shared digest card), creates a `personal_merge_confirmations` ticket
 * locked to `(repository, pr_number, head_sha)`, and delivers a Feishu Card JSON 2.0 confirmation card.
 */
export async function executePreparePersonalPrMerge(
  options: PreparePersonalMergeOptions,
  args: Json,
): Promise<Json> {
  const prNumber = Number(args?.pr_number);
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
    return { error: 'invalid_arguments', detail: 'pr_number must be a positive integer.' };
  }
  const methodExplicit = args?.merge_method !== undefined;
  const methodRaw = !methodExplicit ? 'merge' : String(args.merge_method).trim();
  if (!['merge', 'squash', 'rebase', 'enqueue'].includes(methodRaw)) {
    return { error: 'invalid_arguments', detail: 'merge_method must be merge, squash, rebase, or enqueue.' };
  }
  let mergeMethod = methodRaw as PersonalMergeMethod;
  const sharedCard = args?.shared_card === true;
  const expectedHeadSha = typeof args?.expected_head_sha === 'string' && args.expected_head_sha.trim()
    ? args.expected_head_sha.trim()
    : null;

  const repository = options.resolveRepository(args?.repository);
  const repositoryId = String(repository.id);
  const accountId = String(repository.account_id);
  const fullName = String(repository.full_name);
  const baseOrigin = (options.consoleOrigin ?? verifiedOrigin(options.store) ?? '').replace(/\/+$/, '');
  const delegatesUrl = baseOrigin ? `${baseOrigin}/#/me/delegates` : null;
  const identityUrl = baseOrigin ? `${baseOrigin}/#/identity` : null;

  const livePr = await fetchLivePrBasic(options.store, repository, prNumber, options.githubUrl, { resolveRoute: true });
  if (livePr.state !== 'open') {
    return { error: 'pr_not_open', detail: `${fullName}#${prNumber} is ${livePr.state}, cannot merge.` };
  }
  if (livePr.draft) {
    return { error: 'pr_is_draft', detail: `${fullName}#${prNumber} is still a draft PR.` };
  }
  if (!livePr.headSha) {
    return { error: 'pr_head_missing', detail: `Could not resolve head SHA for ${fullName}#${prNumber}.` };
  }
  if (expectedHeadSha && livePr.headSha !== expectedHeadSha) {
    return {
      error: 'head_sha_drifted',
      detail: `${fullName}#${prNumber} head SHA is now ${livePr.headSha} (expected ${expectedHeadSha}).`,
      current_head_sha: livePr.headSha,
    };
  }

  let requesterPrincipalId: string | null = null;
  let requesterOpenId: string | null = null;
  let requesterLogin: string | null = null;

  if (!sharedCard) {
    requesterOpenId = options.actorOpenId ? String(options.actorOpenId) : null;
    if (options.actorPrincipalId) {
      requesterPrincipalId = String(options.actorPrincipalId);
    } else if (options.actorOpenId) {
      const resolved = resolveFeishuPersonalProfile(
        options.store,
        `${options.connectorId}:${options.connectorAppId}`,
        options.actorTenant,
        options.actorOpenId,
      );
      requesterPrincipalId = resolved?.principal_id ?? null;
    }

    if (!requesterPrincipalId) {
      const card = buildPersonalMergeGuidanceCard({
        title: '请先绑定个人身份后再合入',
        body: `要以本人 GitHub 权限合入 **${fullName}#${prNumber}**，请先在 LaunchPad 绑定你的飞书与 GitHub 账号。`,
        actionLabel: '前往绑定身份',
        actionUrl: identityUrl,
      });
      await options.deliverCard?.(card, `pmerge-guide-id-${randomId()}`);
      return {
        status: 'authorization_required',
        reason: 'feishu_identity_unbound',
        guidance_url: identityUrl,
        card_sent: Boolean(options.deliverCard),
      };
    }

    const profile = resolvePersonalIdentityByPrincipal(options.store, requesterPrincipalId);
    if (!profile?.github) {
      const card = buildPersonalMergeGuidanceCard({
        title: '请先绑定 GitHub 账号',
        body: `你的 LaunchPad 账号尚未绑定 GitHub 身份，无法以个人权限合入 **${fullName}#${prNumber}**。`,
        actionLabel: '绑定 GitHub 账号',
        actionUrl: identityUrl,
      });
      await options.deliverCard?.(card, `pmerge-guide-gh-${randomId()}`);
      return {
        status: 'authorization_required',
        reason: 'github_identity_required',
        guidance_url: identityUrl,
        card_sent: Boolean(options.deliverCard),
      };
    }
    requesterLogin = profile.github.login;

    // Check channel-agnostic source personal permission table (pr.merge + interactive), independent of Bot ceiling!
    const perm = await evaluatePersonalGitHubPermission(options.store, {
      principalId: requesterPrincipalId,
      accountId,
      repositoryId,
      capability: 'pr.merge',
      triggerMode: 'interactive',
    });
    if (!perm.allowed) {
      const card = buildPersonalMergeGuidanceCard({
        title: '尚未在个人权限表开启「合入 PR」',
        body: `你在仓库 **${fullName}** 对应的个人 GitHub 源头权限表中尚未开启 \`pr.merge\`（interactive 模式）。开启后即可在飞书中通过本人权限确认合入（不受项目 Bot 上限限制）。`,
        actionLabel: '前往开启个人合入权限',
        actionUrl: delegatesUrl,
      });
      await options.deliverCard?.(card, `pmerge-guide-perm-${randomId()}`);
      return {
        status: 'permission_required',
        reason: perm.reason,
        guidance_url: delegatesUrl,
        card_sent: Boolean(options.deliverCard),
      };
    }

    // Verify working-App delegation readiness for this repository's working App.
    const coverage = await getDelegationCoverageForRepositories(options.store, requesterPrincipalId, {
      repositoryIds: [repositoryId],
      consoleOrigin: baseOrigin || undefined,
      returnTo: '/#/me/delegates',
    });
    const group = coverage.groups.find(g => g.account_id === accountId);
    if (!group || group.state !== 'ready') {
      const authUrl = group?.auth_start_url || delegatesUrl;
      const card = buildPersonalMergeGuidanceCard({
        title: '请先完成该仓库工作 App 的个人授权',
        body: `仓库 **${fullName}** 绑定的工作 GitHub App${group?.account_name ? `（**${group.account_name}**）` : ''}尚未完成你的个人授权（当前状态：\`${group?.state ?? 'missing'}\`）。完成后即可在飞书中确认合入。`,
        actionLabel: group?.auth_start_url ? '前往该工作 App 授权' : '前往个人代理与授权页',
        actionUrl: authUrl,
        secondaryLabel: group?.auth_start_url ? '打开个人权限设置' : undefined,
        secondaryUrl: group?.auth_start_url ? delegatesUrl : null,
      });
      await options.deliverCard?.(card, `pmerge-guide-app-${randomId()}`);
      return {
        status: 'authorization_required',
        reason: 'missing_personal_delegation',
        working_app_state: group?.state ?? 'missing',
        guidance_url: authUrl,
        card_sent: Boolean(options.deliverCard),
      };
    }
  }

  const platformQueue = livePr.platformQueue;
  if (!methodExplicit && (platformQueue || livePr.mergeRoute === 'github_native_queue')) {
    mergeMethod = 'enqueue';
  }

  const ticketId = randomId();
  const ttlMinutes = sharedCard ? 24 * 60 : 30;
  await options.store.pg.sql`
    INSERT INTO personal_merge_confirmations (
      id, connector_id, chat_id, repository_id, pr_number, head_sha,
      pr_title, pr_url, merge_method, requester_principal_id, requester_open_id,
      expires_at, created_at
    ) VALUES (
      ${ticketId}, ${options.connectorId}, ${options.chatId}, ${repositoryId},
      ${prNumber}, ${livePr.headSha}, ${livePr.title}, ${livePr.htmlUrl},
      ${mergeMethod}, ${requesterPrincipalId}, ${requesterOpenId},
      now() + (${ttlMinutes} * interval '1 minute'), now()
    )
  `;

  const card = buildPersonalMergeConfirmationCard({
    ticketId,
    repositoryFullName: fullName,
    prNumber,
    prTitle: livePr.title,
    prUrl: livePr.htmlUrl,
    headSha: livePr.headSha,
    baseRef: livePr.baseRef,
    mergeMethod,
    requesterLogin,
    sharedCard,
    platformQueue,
    routeUnknown: livePr.mergeRoute === null,
  });

  await options.deliverCard?.(card, `pmerge-confirm-${ticketId}`);
  return {
    status: 'confirmation_sent',
    ticket_id: ticketId,
    repository: fullName,
    pr_number: prNumber,
    head_sha: livePr.headSha,
    merge_method: mergeMethod,
    platform_merge_queue: Boolean(platformQueue),
    shared_card: sharedCard,
    card_sent: Boolean(options.deliverCard),
  };
}

/**
 * Handles Feishu `card.action.trigger` callback for `card_id = 'pmerge:<ticketId>'` and `act = 'confirm'`.
 * Always verifies the CLICKING user's own identity, own source `personal_github_permissions` (`pr.merge` + `interactive`),
 * own working-App `ghu_` token, and live PR `head_sha` (TOCTOU protection) — completely independent of project Bot ceiling.
 */
export async function handlePersonalMergeCardCallback(
  store: Store,
  connector: Row,
  event: {
    event_id: string;
    chat_id: string;
    actor_id: string;
    actor_tenant: string;
  },
  ticketId: string,
  options: { githubUrl?: string; consoleOrigin?: string | null } = {},
): Promise<Json> {
  const toast = (type: 'info' | 'success' | 'warning' | 'error', content: string) => ({ toast: { type, content } });
  const [rawTicket] = await store.pg.sql`
    SELECT * FROM personal_merge_confirmations WHERE id = ${ticketId} LIMIT 1
  `;
  if (!rawTicket) return toast('warning', '合入确认卡已失效或不存在');
  const ticket = mapTicket(rawTicket as Record<string, unknown>);

  if (ticket.connector_id !== String(connector.id) || ticket.chat_id !== event.chat_id) {
    return toast('warning', '合入确认卡与当前会话不匹配');
  }

  const repository = await readRepository(store, ticket.repository_id);
  if (!repository) return toast('warning', '目标仓库已不存在');
  const projectTenant = store.directory.project(ticket.repository_id)?.tenant_id;
  if (!applicationAllowsTenant(connector, projectTenant)) {
    return toast('error', '目标仓库不在当前飞书应用允许的组织范围内，无法通过此机器人执行合入');
  }
  const fullName = String(repository.full_name);
  const accountId = String(repository.account_id);

  if (ticket.consumed_at) {
    const consumedLogin = ticket.consumed_result && typeof ticket.consumed_result.actor_login === 'string'
      ? ticket.consumed_result.actor_login
      : 'maintainer';
    const receiptCard = buildPersonalMergeReceiptCard({
      repositoryFullName: fullName,
      prNumber: ticket.pr_number,
      prTitle: ticket.pr_title,
      prUrl: ticket.pr_url,
      headSha: ticket.head_sha,
      mergeMethod: ticket.merge_method,
      actorLogin: consumedLogin,
      detail: '该合入操作已完成（重复点击已忽略）。',
    });
    return { ...toast('info', '该合入操作已完成'), card: { type: 'raw', data: receiptCard } };
  }

  if (Date.parse(ticket.expires_at) <= Date.now()) {
    return toast('warning', '合入确认卡已过期，请重新发起确认');
  }

  // Always resolve the CLICKING user's own identity (never borrow anyone else's token!).
  const connectorKey = `${connector.id}:${connector.app_id}`;
  const clickingProfile = resolveFeishuPersonalProfile(store, connectorKey, event.actor_tenant, event.actor_id);
  const baseOrigin = (options.consoleOrigin ?? verifiedOrigin(store) ?? '').replace(/\/+$/, '');
  const delegatesUrl = baseOrigin ? `${baseOrigin}/#/me/delegates` : null;
  const identityUrl = baseOrigin ? `${baseOrigin}/#/identity` : null;

  if (!clickingProfile?.principal_id || !clickingProfile.github) {
    return {
      ...toast('warning', '请先在 LaunchPad 绑定本人的飞书与 GitHub 账号'),
      ...(identityUrl ? {} : {}),
    };
  }

  if (ticket.requester_principal_id && clickingProfile.principal_id !== ticket.requester_principal_id) {
    return toast('error', '仅限发起合入确认的本人点击执行');
  }

  // Enforce clicking user's OWN channel-agnostic source personal permission table (pr.merge + interactive).
  const perm = await evaluatePersonalGitHubPermission(store, {
    principalId: clickingProfile.principal_id,
    accountId,
    repositoryId: ticket.repository_id,
    capability: 'pr.merge',
    triggerMode: 'interactive',
  });
  if (!perm.allowed) {
    const hint = delegatesUrl ? `（请前往 ${delegatesUrl} 开启 pr.merge 交互权限）` : '';
    return toast('error', `你在本仓尚未开启个人 pr.merge 交互权限${hint}`);
  }

  // Verify clicking user's OWN working-App delegation token is active.
  try {
    await resolvePersonalDelegationToken(store, clickingProfile.principal_id, ticket.repository_id, {
      apiUrl: options.githubUrl,
    });
  } catch (err) {
    const code = err instanceof HttpError ? err.code : 'personal_delegation_unavailable';
    const authUrl = baseOrigin
      ? `${baseOrigin}/auth/github/delegate/start?account_id=${encodeURIComponent(accountId)}&return_to=${encodeURIComponent('/#/me/delegates')}`
      : delegatesUrl;
    const guideCard = buildPersonalMergeGuidanceCard({
      title: '请先完成该仓库工作 App 的个人授权',
      body: `你的账号尚未对 **${fullName}** 所属的工作 GitHub App 完成有效个人授权（\`${code}\`），因此本次未执行合入。授权后重新点击即可。`,
      actionLabel: '前往该工作 App 授权',
      actionUrl: authUrl,
      secondaryLabel: '打开个人权限设置',
      secondaryUrl: delegatesUrl,
    });
    return {
      ...toast('warning', '缺少该仓库工作 App 的个人授权，请先完成授权'),
      card: { type: 'raw', data: guideCard },
    };
  }

  // Re-check LIVE PR head_sha right before merging (TOCTOU protection).
  let livePr;
  try {
    livePr = await fetchLivePrBasic(store, repository, ticket.pr_number, options.githubUrl);
  } catch {
    return toast('error', '无法核对 PR 实时状态，本次未执行合入');
  }
  if (livePr.state !== 'open') {
    return toast('warning', `PR #${ticket.pr_number} 当前状态为 ${livePr.state}，无需合入`);
  }
  if (livePr.draft) {
    return toast('warning', `PR #${ticket.pr_number} 当前为 Draft 状态，不能合入`);
  }
  if (livePr.headSha !== ticket.head_sha) {
    return toast('warning', `PR #${ticket.pr_number} 已有新提交（${livePr.headSha.slice(0, 10)}），请刷新后再确认合入`);
  }

  // Atomically claim the confirmation ticket so concurrent double-clicks never merge twice.
  const claimed = await store.pg.sql`
    UPDATE personal_merge_confirmations
    SET consumed_at = now(), consumed_by_principal_id = ${clickingProfile.principal_id}
    WHERE id = ${ticket.id} AND consumed_at IS NULL
    RETURNING id
  `;
  if (!claimed.length) {
    return toast('info', '该合入操作正在处理或已完成');
  }

  // Execute strictly through PersonalDelegateGitHubClient (triggerMode='interactive', independent of Bot ceiling!).
  const client = new PersonalDelegateGitHubClient(store, {
    apiUrl: options.githubUrl,
  });

  try {
    const mergeResult = await client.mergePullRequest({
      principalId: clickingProfile.principal_id,
      repositoryId: ticket.repository_id,
      pullNumber: ticket.pr_number,
      expectedHeadSha: ticket.head_sha,
      mergeMethod: ticket.merge_method === 'enqueue' ? 'rebase' : ticket.merge_method,
      pullRequestNodeId: livePr.nodeId,
      useMergeQueue: ticket.merge_method === 'enqueue',
      triggerMode: 'interactive',
    });
    const detailText = mergeResult.enqueued
      ? (mergeResult.message
          ? (mergeResult.message.includes('平台合并队列')
              ? `${mergeResult.message} 平台将按序自动运行门禁，验证通过且主干与 PR 未变动后自动合入。`
              : mergeResult.message)
          : '已成功加入合并队列，验证通过后将自动合入。')
      : `已成功合入默认分支${mergeResult.sha ? `（merge commit \`${mergeResult.sha.slice(0, 12)}\`）` : ''}。`;

    await store.pg.sql`
      UPDATE personal_merge_confirmations
      SET consumed_result = ${JSON.stringify({ ...mergeResult, actor_login: clickingProfile.github.login })}::text::jsonb
      WHERE id = ${ticket.id}
    `;
    store.audit(
      clickingProfile.principal_id,
      'personal.pr.merged',
      `${fullName}#${ticket.pr_number}@${ticket.head_sha.slice(0, 12)}:${ticket.merge_method}`,
      ticket.repository_id,
    );

    const receiptCard = buildPersonalMergeReceiptCard({
      repositoryFullName: fullName,
      prNumber: ticket.pr_number,
      prTitle: livePr.title || ticket.pr_title,
      prUrl: livePr.htmlUrl || ticket.pr_url,
      headSha: ticket.head_sha,
      mergeMethod: ticket.merge_method,
      actorLogin: clickingProfile.github.login,
      detail: detailText,
    });
    return {
      ...toast('success', mergeResult.enqueued ? `已将 #${ticket.pr_number} 加入合并队列` : `已合入 #${ticket.pr_number}`),
      card: { type: 'raw', data: receiptCard },
    };
  } catch (error) {
    // Release ticket on upstream GitHub failure (e.g. branch protection / conflict) so maintainer can retry after fixing.
    await store.pg.sql`
      UPDATE personal_merge_confirmations
      SET consumed_at = NULL, consumed_by_principal_id = NULL
      WHERE id = ${ticket.id}
    `.catch(() => {});
    const message = error instanceof HttpError && error.detail
      ? String(error.detail)
      : error instanceof HttpError
        ? error.code
        : 'GitHub 合入请求失败';
    return toast('error', `合入失败：${message.slice(0, 120)}`);
  }
}
