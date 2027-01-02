import { fail, HttpError, randomId, text, type Json } from '../core/security.js';
import type { Row, Store } from '../storage/database.js';
import { validateFilterScript } from '../events/sandbox.js';
import { channelGet, channelRun, channelTransaction } from './repo.js';
import type { ChannelEventSubscriptions } from './event-subscriptions.js';
import type { ChannelService } from './service.js';

export const SCRIPT_PROPOSAL_CARD_PREFIX = 'escript:';
export const SCRIPT_PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;

export interface ScriptDryRunDiffSummary {
  scanned_events: number;
  stage1_matched: number;
  before: { ignore: number; match: number; unknown: number; error: number; estimated_triggers: number } | null;
  after: { ignore: number; match: number; unknown: number; error: number; estimated_triggers: number };
}

function formatCountsLine(label: string, counts: { ignore: number; match: number; unknown: number; error: number; estimated_triggers: number }): string {
  return `**${label}**：命中 \`${counts.match}\` · 忽略 \`${counts.ignore}\` · 未知 \`${counts.unknown}\` · 报错 \`${counts.error}\` · 预计触发 \`${counts.estimated_triggers}\` 次`;
}

function truncateScriptPreview(script: string, maxChars = 1600): string {
  const safe = script.replace(/```/g, '``\\`').trim();
  if (safe.length <= maxChars) return safe;
  return safe.slice(0, maxChars) + '\n// …（已截断，完整脚本将在点击应用后写入）';
}

export function buildScriptProposalCard(input: {
  proposalId: string;
  subscriptionName: string;
  expectedRevision: number;
  summary: string;
  proposedScript: string;
  dryRun: ScriptDryRunDiffSummary;
}): Json {
  const lines = [
    `**订阅**：${input.subscriptionName}（当前版本 v${input.expectedRevision}）`,
    `**修改说明**：${input.summary}`,
    `**近 7 天历史试跑对比**（扫描 ${input.dryRun.scanned_events} 条，基础粗筛命中 ${input.dryRun.stage1_matched} 条）：`,
    input.dryRun.before
      ? formatCountsLine('原脚本', input.dryRun.before)
      : '**原脚本**：未配置脚本（基础粗筛后全部触发）',
    formatCountsLine('新脚本', input.dryRun.after),
    '**拟更新脚本**：\n```javascript\n' + truncateScriptPreview(input.proposedScript) + '\n```',
    '点击下方按钮将实时校验**点击人本人**的订阅管理权限及版本一致性后落库；忽略不会改动任何配置。',
  ];

  // Must use `{ card, act }` keys so FeishuAdapter.normalize maps them to `event.card_action`.
  const applyButton: Json = {
    tag: 'button',
    type: 'primary',
    text: { tag: 'plain_text', content: '应用更新后的筛选脚本' },
    behaviors: [{
      type: 'callback',
      value: { card: `${SCRIPT_PROPOSAL_CARD_PREFIX}${input.proposalId}`, act: 'apply' },
    }],
    confirm: {
      title: { tag: 'plain_text', content: '确认应用筛选脚本更新' },
      text: {
        tag: 'plain_text',
        content: `确认将上述筛选脚本应用到事件订阅「${input.subscriptionName}」（v${input.expectedRevision} -> v${input.expectedRevision + 1}）吗？`,
      },
    },
  };

  const dismissButton: Json = {
    tag: 'button',
    type: 'default',
    text: { tag: 'plain_text', content: '忽略此次建议' },
    behaviors: [{
      type: 'callback',
      value: { card: `${SCRIPT_PROPOSAL_CARD_PREFIX}${input.proposalId}`, act: 'dismiss' },
    }],
  };

  return {
    schema: '2.0',
    config: { width_mode: 'default', update_multi: true, enable_forward: false },
    header: {
      title: { tag: 'plain_text', content: `筛选脚本更新建议 · ${input.subscriptionName}` },
      subtitle: { tag: 'plain_text', content: 'LaunchPad 受控审批（防自动改写）' },
      template: 'blue',
    },
    body: {
      elements: [
        { tag: 'markdown', content: lines.join('\n\n') },
        {
          tag: 'column_set',
          flex_mode: 'none',
          background_style: 'default',
          columns: [
            { tag: 'column', width: 'auto', elements: [applyButton] },
            { tag: 'column', width: 'auto', elements: [dismissButton] },
          ],
        },
      ],
    },
  };
}

export function buildScriptProposalReceiptCard(input: {
  subscriptionName: string;
  status: 'applied' | 'dismissed' | 'expired';
  summary: string;
  actorLabel?: string | null;
  detail: string;
}): Json {
  const template = input.status === 'applied' ? 'green' : input.status === 'dismissed' ? 'grey' : 'orange';
  const titlePrefix = input.status === 'applied'
    ? '已应用筛选脚本更新'
    : input.status === 'dismissed'
      ? '已忽略脚本更新建议'
      : '脚本更新建议已失效';
  const lines = [
    `**订阅**：${input.subscriptionName}`,
    `**说明**：${input.summary}`,
    ...(input.actorLabel ? [`**操作人**：${input.actorLabel}`] : []),
    `**结果**：${input.detail}`,
  ];
  return {
    schema: '2.0',
    config: { width_mode: 'default', update_multi: true, enable_forward: false },
    header: {
      title: { tag: 'plain_text', content: `${titlePrefix} · ${input.subscriptionName}` },
      subtitle: { tag: 'plain_text', content: 'LaunchPad 筛选脚本受控审批回执' },
      template,
    },
    body: {
      elements: [{ tag: 'markdown', content: lines.join('\n\n') }],
    },
  };
}

export async function createEventScriptProposal(input: {
  store: Store;
  subscriptions: ChannelEventSubscriptions;
  subscription: Row;
  chat: Row;
  proposedScript: string;
  summary: string;
  sourceDeliveryId?: string | null;
  deliverCard?: (card: Json, idempotencyKey: string) => Promise<void>;
  nowMs?: number;
}): Promise<Json> {
  const now = input.nowMs ?? Date.now();
  const cleanSummary = text(input.summary, 300);
  const validation = await validateFilterScript(input.proposedScript);
  if (!validation.valid) {
    return fail(400, 'channel_event_filter_script_invalid', 'filter_script', {
      detail: validation.reason,
      error_code: validation.error_code,
      line: validation.line ?? null,
    });
  }

  const diff = await input.subscriptions.compareScriptDryRunForSubscription(input.subscription, input.proposedScript);
  const proposalId = randomId();
  const expectedRevision = Number(input.subscription.revision);
  const currentScript = typeof input.subscription.filter_script === 'string' && input.subscription.filter_script.trim()
    ? input.subscription.filter_script
    : null;
  const expiresAt = now + SCRIPT_PROPOSAL_TTL_MS;

  await channelRun(
    input.store,
    `INSERT INTO channel_event_script_proposals
      (id, subscription_id, chat_id, connector_id, expected_revision, current_script, proposed_script,
       summary, dry_run_summary, source_delivery_id, status, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    proposalId,
    String(input.subscription.id),
    String(input.chat.id),
    String(input.chat.connector_id),
    expectedRevision,
    currentScript,
    input.proposedScript,
    cleanSummary,
    JSON.stringify(diff),
    input.sourceDeliveryId ?? null,
    expiresAt,
    now,
  );

  const card = buildScriptProposalCard({
    proposalId,
    subscriptionName: String(input.subscription.name),
    expectedRevision,
    summary: cleanSummary,
    proposedScript: input.proposedScript,
    dryRun: diff,
  });

  if (input.deliverCard) {
    await input.deliverCard(card, `escript-proposal-${proposalId}`);
  }

  return {
    status: 'proposal_sent',
    proposal_id: proposalId,
    subscription_id: String(input.subscription.id),
    expected_revision: expectedRevision,
    expires_at: new Date(expiresAt).toISOString(),
    dry_run_comparison: diff,
    dependencies: validation.dependencies,
    card_sent: Boolean(input.deliverCard),
  };
}

function resolveClickingPrincipalId(
  store: Store,
  connector: Row,
  actorTenant: string,
  actorId: string,
): string | null {
  const cleanActor = String(actorId || '').trim();
  const cleanTenant = String(actorTenant || '').trim();
  if (!cleanActor || !cleanTenant) return null;
  const found = store.directory.identityOf({
    provider: 'feishu',
    host: 'open.feishu.cn',
    connector: `${connector.id}:${connector.app_id}`,
    external_tenant: cleanTenant,
    external_actor: cleanActor,
  });
  if (!found || found.status !== 'active') return null;
  if (found.expires_at !== null && found.expires_at <= Date.now()) return null;
  return String(found.principal_id);
}

/**
 * Handles Feishu `card.action.trigger` callback for `card = 'escript:<proposalId>'` (`act = 'apply' | 'dismiss'`).
 * Always authenticates the CLICKING user's real LaunchPad identity and verifies `eventSubscriptions.assertCanManageChat`
 * (matching Web console authorization) plus optimistic `expected_revision` before saving the updated script.
 */
export async function handleEventScriptProposalCardCallback(
  service: ChannelService,
  connector: Row,
  event: {
    event_id: string;
    chat_id: string;
    actor_id: string;
    actor_tenant: string;
  },
  proposalId: string,
  act: string,
  nowMs = Date.now(),
): Promise<Json> {
  const toast = (type: 'info' | 'success' | 'warning' | 'error', content: string) => ({ toast: { type, content } });
  if (act !== 'apply' && act !== 'dismiss') {
    return toast('warning', '不支持的卡片操作');
  }

  const proposal = await channelGet(service.store, 'SELECT * FROM channel_event_script_proposals WHERE id=?', proposalId);
  if (!proposal) return toast('warning', '脚本更新建议卡不存在或已失效');

  const chat = await channelGet(service.store, 'SELECT * FROM channel_chats WHERE id=?', String(proposal.chat_id));
  if (!chat || String(proposal.connector_id) !== String(connector.id) || String(chat.chat_id) !== event.chat_id) {
    return toast('warning', '脚本更新建议卡与当前会话不匹配');
  }

  const subRow = await channelGet(
    service.store,
    "SELECT * FROM channel_event_subscriptions WHERE id=? AND state<>'deleted'",
    String(proposal.subscription_id),
  );
  const subName = String(subRow?.name ?? '事件订阅');
  const summary = String(proposal.summary ?? '');

  if (proposal.status === 'applied') {
    return {
      ...toast('info', '该筛选脚本更新已应用'),
      card: {
        type: 'raw',
        data: buildScriptProposalReceiptCard({
          subscriptionName: subName,
          status: 'applied',
          summary,
          detail: '该脚本更新已生效（重复点击已忽略）。',
        }),
      },
    };
  }
  if (proposal.status === 'dismissed') {
    return {
      ...toast('info', '该建议已忽略'),
      card: {
        type: 'raw',
        data: buildScriptProposalReceiptCard({
          subscriptionName: subName,
          status: 'dismissed',
          summary,
          detail: '已忽略此次脚本更新建议，订阅配置未变动。',
        }),
      },
    };
  }
  if (proposal.status === 'expired' || Number(proposal.expires_at) <= nowMs) {
    if (proposal.status === 'pending') {
      await channelRun(service.store, "UPDATE channel_event_script_proposals SET status='expired' WHERE id=? AND status='pending'", proposalId);
    }
    return {
      ...toast('warning', '脚本更新建议已过期'),
      card: {
        type: 'raw',
        data: buildScriptProposalReceiptCard({
          subscriptionName: subName,
          status: 'expired',
          summary,
          detail: '建议已超过 24 小时有效期，请重新在对话或控制台更新脚本。',
        }),
      },
    };
  }
  if (!subRow) {
    await channelRun(service.store, "UPDATE channel_event_script_proposals SET status='expired' WHERE id=? AND status='pending'", proposalId);
    return {
      ...toast('warning', '目标事件订阅已删除'),
      card: {
        type: 'raw',
        data: buildScriptProposalReceiptCard({
          subscriptionName: subName,
          status: 'expired',
          summary,
          detail: '目标事件订阅已不存在，无法应用更新。',
        }),
      },
    };
  }

  // Strictly resolve the CLICKING person's own LaunchPad identity and real management authority.
  const clickingPrincipalId = resolveClickingPrincipalId(service.store, connector, event.actor_tenant, event.actor_id);
  if (!clickingPrincipalId) {
    return toast('warning', '请先在 LaunchPad 绑定本人的飞书账号后再点击确认');
  }
  let clickingActor;
  try {
    // The person's own actor for this chat: every active scope of theirs, confined to the organizations this Feishu app is
    // allowlisted for (a restricted app must never act on another organization's projects, #424). A card click has no session
    // to read a tenant from, so no tenant is chosen here and `assertCanManageChat` authorizes the chat's own resources on
    // their own. `resolvePrincipalActor` with a tenant would drop every tenant-scoped grant and refuse a governor who may
    // configure this group, leaving only the binding's own owner and platform administrators able to confirm a proposal;
    // without any confinement a person of another organization could confirm one for a chat whose app is restricted.
    clickingActor = service.personalActor(clickingPrincipalId, chat, 'im');
    await service.eventSubscriptions.assertCanManageChat(clickingActor, chat);
  } catch (error) {
    const errCode = error instanceof HttpError ? error.code : 'channel_event_subscription_forbidden';
    if (errCode === 'channel_event_subscription_forbidden') {
      return toast('error', '你没有管理当前会话事件订阅的权限');
    }
    return toast('error', '权限校验未通过，无法修改该事件订阅');
  }

  const userRow = service.store.directory.user(clickingPrincipalId);
  const actorLabel = String(userRow?.username ?? clickingPrincipalId);

  if (act === 'dismiss') {
    const res = await channelRun(
      service.store,
      `UPDATE channel_event_script_proposals
       SET status='dismissed', consumed_at=?, consumed_by_principal_id=?
       WHERE id=? AND status='pending'`,
      nowMs,
      clickingPrincipalId,
      proposalId,
    );
    if (!res.changes) return toast('info', '该建议已被处理');
    service.store.audit(clickingPrincipalId, 'channel.event_subscription.script_proposal_dismissed', String(subRow.id), String(chat.id));
    return {
      ...toast('info', '已忽略此次脚本更新建议'),
      card: {
        type: 'raw',
        data: buildScriptProposalReceiptCard({
          subscriptionName: subName,
          status: 'dismissed',
          summary,
          actorLabel,
          detail: '已忽略此次建议，未改动现有订阅脚本。',
        }),
      },
    };
  }

  // Apply path: check optimistic expected_revision and atomically apply inside one transaction.
  if (Number(subRow.revision) !== Number(proposal.expected_revision)) {
    await channelRun(service.store, "UPDATE channel_event_script_proposals SET status='expired' WHERE id=? AND status='pending'", proposalId);
    return {
      ...toast('warning', '订阅在此期间已被其他操作修改，旧建议已失效'),
      card: {
        type: 'raw',
        data: buildScriptProposalReceiptCard({
          subscriptionName: subName,
          status: 'expired',
          summary,
          detail: `订阅版本已由 v${proposal.expected_revision} 变为 v${subRow.revision}，为防止覆盖更新，本次建议已失效。`,
        }),
      },
    };
  }

  // Pre-validate script outside transaction (QuickJS WASM worker).
  const proposedScript = String(proposal.proposed_script ?? '');
  const validation = await validateFilterScript(proposedScript);
  if (!validation.valid) {
    return toast('error', `脚本校验未通过：${validation.reason || '语法无效'}`);
  }

  try {
    const updatedRow = await channelTransaction(service.store, async () => {
      const claimed = await channelRun(
        service.store,
        `UPDATE channel_event_script_proposals
         SET status='applied', consumed_at=?, consumed_by_principal_id=?
         WHERE id=? AND status='pending'`,
        nowMs,
        clickingPrincipalId,
        proposalId,
      );
      if (!claimed.changes) return fail(409, 'script_proposal_already_handled');
      return service.eventSubscriptions.applyProposedFilterScript(
        clickingActor,
        subRow,
        chat,
        proposedScript,
        Number(proposal.expected_revision),
      );
    });
    service.store.audit(
      clickingPrincipalId,
      'channel.event_subscription.script_proposal_applied',
      `${subRow.id}:rev${updatedRow.revision}`,
      String(chat.id),
    );
    return {
      ...toast('success', `已应用筛选脚本更新（v${updatedRow.revision}）`),
      card: {
        type: 'raw',
        data: buildScriptProposalReceiptCard({
          subscriptionName: subName,
          status: 'applied',
          summary,
          actorLabel,
          detail: `筛选脚本已更新并生效（当前版本 v${updatedRow.revision}）。`,
        }),
      },
    };
  } catch (error) {
    const errCode = error instanceof HttpError ? error.code : 'apply_failed';
    if (errCode === 'script_proposal_already_handled') {
      return toast('info', '该脚本更新建议已被处理');
    }
    if (errCode === 'channel_event_subscription_revision_conflict') {
      await channelRun(service.store, "UPDATE channel_event_script_proposals SET status='expired' WHERE id=? AND status='pending'", proposalId);
      return {
        ...toast('warning', '订阅已被并发修改，旧建议已失效'),
        card: {
          type: 'raw',
          data: buildScriptProposalReceiptCard({
            subscriptionName: subName,
            status: 'expired',
            summary,
            detail: '订阅在此期间被其他操作更新，请刷新后重新确认。',
          }),
        },
      };
    }
    return toast('error', `应用脚本失败（${errCode}）`);
  }
}
