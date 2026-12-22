import type { Store, Row } from '../storage/database.js';
import type { Json } from '../core/security.js';
import { resolvePersonalIdentityByPrincipal } from '../identity/personal-identity.js';
import { channelGet } from '../channels/repo.js';
import { FeishuAdapter } from '../channels/feishu.js';
import { configuredRedactor, publicText, registeredRedactor } from '../core/redaction.js';
import { verifiedOrigin } from '../onboarding/public-url.js';
import type { DelegateDecision } from './guardrails.js';

export type PersonalDelegateCardKind = 'shadow' | 'escalation' | 'missing_auth' | 'receipt' | 'script_circuit_open';

export interface PersonalDelegateNotification {
  kind: PersonalDelegateCardKind;
  runId: string;
  delegateName: string;
  repositoryFullName: string;
  prNumber: number;
  prTitle?: string;
  prUrl?: string;
  headSha: string;
  decision?: DelegateDecision | null;
  executedActions?: string[];
  githubUrls?: string[];
  escalationReason?: string | null;
  detail?: string | null;
  rebuttalComment?: {
    authorLogin?: string | null;
    bodyExcerpt?: string | null;
    htmlUrl?: string | null;
  } | null;
  missingDelegationAccountId?: string | null;
  missingDelegationAppName?: string | null;
  consoleOrigin?: string | null;
}

export type PersonalFeishuCardSender = (
  target: { openId: string; connector: string; card: Json; idempotencyKey: string },
) => Promise<void>;

function safeMd(text: string): string {
  return String(text || '').replace(/\r/g, '').trim();
}

/**
 * Neutralizes untrusted user text (e.g. PR comments) before embedding into Feishu card Markdown so
 * attackers cannot inject clickable phishing links, images, headings, or unclosed code fences.
 */
export function escapeUntrustedFeishuMarkdown(text: string, maxChars = 400): string {
  const normalized = String(text || '')
    .replace(/\r/g, '')
    .replace(/```+|~~~+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim()
    .split('\n')
    .slice(0, 6)
    .join('\n')
    .slice(0, maxChars);
  return normalized.replace(/[\\`*_{}[\]()<>#!|~]/g, ch => `\\${ch}`);
}

function buildLinkButton(label: string, url: string, type: 'primary' | 'default' = 'default'): Json {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: label },
    type,
    behaviors: [{ type: 'open_url', default_url: url }],
  };
}

function formatDecisionLines(decision: DelegateDecision | null | undefined): string[] {
  if (!decision) return [];
  const lines: string[] = [];
  const planned: string[] = [];
  if (decision.review_event && decision.review_event !== 'NONE') {
    planned.push(`Review: \`${decision.review_event}\``);
  }
  if (decision.add_labels.length) {
    planned.push(`添加标签: ${decision.add_labels.map(l => `\`${l}\``).join('、')}`);
  }
  if (decision.remove_labels.length) {
    planned.push(`移除标签: ${decision.remove_labels.map(l => `\`${l}\``).join('、')}`);
  }
  if (planned.length) {
    lines.push(`**建议动作**：${planned.join(' · ')}`);
  }
  if (decision.summary) {
    lines.push(`**判断摘要**：\n${safeMd(decision.summary).slice(0, 1800)}`);
  }
  return lines;
}

export function buildPersonalDelegateFeishuCard(
  notification: PersonalDelegateNotification,
): Json {
  const baseOrigin = (notification.consoleOrigin || '').replace(/\/+$/, '');
  const delegatesUrl = baseOrigin ? `${baseOrigin}/#/me/delegates` : '';
  const prLabel = `${notification.repositoryFullName}#${notification.prNumber}`;
  const prLinkLine = notification.prUrl
    ? `**PR**：[${prLabel}${notification.prTitle ? ` · ${safeMd(notification.prTitle)}` : ''}](${notification.prUrl})`
    : `**PR**：${prLabel}${notification.prTitle ? ` · ${safeMd(notification.prTitle)}` : ''}`;
  const shaLine = `**提交**：\`${notification.headSha.slice(0, 12)}\``;

  let title = '个人代理通知';
  let template: 'blue' | 'orange' | 'green' | 'wathet' = 'blue';
  const lines: string[] = [prLinkLine, shaLine];
  if (notification.rebuttalComment?.bodyExcerpt || notification.rebuttalComment?.authorLogin) {
    const authorLabel = notification.rebuttalComment.authorLogin
      ? `@${escapeUntrustedFeishuMarkdown(notification.rebuttalComment.authorLogin, 80)}`
      : 'PR 评论者';
    const excerpt = escapeUntrustedFeishuMarkdown(notification.rebuttalComment.bodyExcerpt || '', 400);
    lines.push(excerpt ? `**触发复议评论（${authorLabel}）**：\n> ${excerpt.replace(/\n/g, '\n> ')}` : `**触发复议评论**：${authorLabel}`);
  }
  const buttons: Json[] = [];

  if (notification.kind === 'shadow') {
    title = `个人代理试跑（Shadow）：${notification.delegateName}`;
    template = 'wathet';
    lines.push('当前代理处于 **Shadow（试跑）模式**，未向 GitHub 写入任何操作。');
    lines.push(...formatDecisionLines(notification.decision));
    if (notification.detail) lines.push(`**护栏预检说明**：${safeMd(notification.detail)}`);
    if (notification.prUrl) buttons.push(buildLinkButton('查看 PR', notification.prUrl, 'default'));
    if (delegatesUrl) buttons.push(buildLinkButton('管理个人代理', delegatesUrl, 'primary'));
  } else if (notification.kind === 'missing_auth') {
    title = `个人代理待完成工作 App 授权：${notification.delegateName}`;
    template = 'orange';
    lines.push(
      `仓库 **${notification.repositoryFullName}** 对应的工作 GitHub App${notification.missingDelegationAppName ? `（**${safeMd(notification.missingDelegationAppName)}**）` : ''}尚未完成本人授权，或授权已失效/撤销，因此本次未代签执行。`,
    );
    if (notification.detail) lines.push(`**详情**：${safeMd(notification.detail)}`);
    lines.push(...formatDecisionLines(notification.decision));
    if (baseOrigin && notification.missingDelegationAccountId) {
      const authUrl = `${baseOrigin}/auth/github/delegate/start?account_id=${encodeURIComponent(notification.missingDelegationAccountId)}&return_to=${encodeURIComponent('/#/me/delegates')}`;
      buttons.push(buildLinkButton('前往该工作 App 授权', authUrl, 'primary'));
    }
    if (delegatesUrl) buttons.push(buildLinkButton('打开个人代理设置', delegatesUrl, 'default'));
  } else if (notification.kind === 'escalation') {
    title = `个人代理需要你人工确认：${notification.delegateName}`;
    template = 'orange';
    if (notification.escalationReason) {
      lines.push(`**转人工原因**：\`${safeMd(notification.escalationReason)}\``);
    }
    if (notification.escalationReason === 'comment_rebuttal_requires_human_override') {
      lines.push('代理在 PR 评论复议中建议放行或修改标签，但默认防注入护栏已拦截自动改判；请本人复核开发者回复后决定是否手动在 GitHub 处理。');
    }
    if (notification.detail) {
      lines.push(`**说明**：${safeMd(notification.detail)}`);
    }
    lines.push(...formatDecisionLines(notification.decision));
    const targetUrl = notification.rebuttalComment?.htmlUrl || notification.prUrl || '';
    if (targetUrl) buttons.push(buildLinkButton(notification.rebuttalComment?.htmlUrl ? '查看复议评论并处理' : '前往 GitHub 处理', targetUrl, 'primary'));
    if (delegatesUrl) buttons.push(buildLinkButton('查看运行记录', delegatesUrl, 'default'));
  } else if (notification.kind === 'script_circuit_open') {
    title = `个人代理筛选脚本报错超限已熔断：${notification.delegateName}`;
    template = 'orange';
    if (notification.escalationReason) {
      lines.push(`**错误类型**：\`${safeMd(notification.escalationReason)}\``);
    }
    if (notification.detail) {
      lines.push(`**诊断详情**：${safeMd(notification.detail)}`);
    }
    lines.push('为防止故障脚本持续消耗模型配额，今日后续脚本报错将自动跳过（0 LLM 成本）；请前往个人代理设置修复或清空筛选脚本。');
    if (notification.prUrl) buttons.push(buildLinkButton('查看 PR', notification.prUrl, 'default'));
    if (delegatesUrl) buttons.push(buildLinkButton('打开个人代理设置', delegatesUrl, 'primary'));
  } else {
    title = `个人代理已代签执行：${notification.delegateName}`;
    template = 'green';
    if (notification.executedActions?.length) {
      lines.push(`**已执行动作**：${notification.executedActions.map(a => `\`${a}\``).join('、')}`);
    }
    lines.push(...formatDecisionLines(notification.decision));
    const targetUrl = notification.githubUrls?.[0] || notification.prUrl || '';
    if (targetUrl) buttons.push(buildLinkButton('查看 GitHub 结果', targetUrl, 'primary'));
    if (delegatesUrl) buttons.push(buildLinkButton('管理个人代理', delegatesUrl, 'default'));
  }

  const elements: Json[] = [
    { tag: 'markdown', content: lines.join('\n\n') },
  ];
  if (buttons.length) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      background_style: 'default',
      columns: buttons.map(button => ({
        tag: 'column',
        width: 'auto',
        elements: [button],
      })),
    });
  }

  return {
    schema: '2.0',
    config: { width_mode: 'default', update_multi: false, enable_forward: false },
    header: {
      title: { tag: 'plain_text', content: title.slice(0, 120) },
      subtitle: { tag: 'plain_text', content: `LaunchPad 个人代理 · ${notification.repositoryFullName}` },
      template,
    },
    body: { elements },
  };
}

/**
 * Sends a Feishu DM card to the personal delegate's owner using their active Feishu identity binding.
 * Never throws on delivery failure (logs warning & returns `{ delivered: false }`) so a Feishu outage
 * does not roll back a completed personal delegate run record.
 */
export async function sendPersonalDelegateFeishuDm(
  store: Store,
  ownerPrincipalId: string,
  notification: PersonalDelegateNotification,
  options: {
    sendCard?: PersonalFeishuCardSender;
    fetch?: typeof fetch;
    consoleOrigin?: string | null;
  } = {},
): Promise<{ delivered: boolean; reason?: string }> {
  const profile = resolvePersonalIdentityByPrincipal(store, ownerPrincipalId);
  const feishuLinks = profile?.feishu ?? [];
  if (!feishuLinks.length) {
    return { delivered: false, reason: 'no_feishu_binding' };
  }

  const consoleOrigin = options.consoleOrigin ?? notification.consoleOrigin ?? verifiedOrigin(store) ?? null;
  const redactor = configuredRedactor(store);
  const card = buildPersonalDelegateFeishuCard({
    ...notification,
    consoleOrigin,
    detail: notification.detail ? publicText(notification.detail, redactor) : notification.detail,
  });
  const idempotencyKey = `pd-${notification.runId}-${notification.kind}`;

  if (options.sendCard) {
    const first = feishuLinks[0]!;
    try {
      await options.sendCard({
        openId: first.open_id,
        connector: first.connector,
        card,
        idempotencyKey,
      });
      return { delivered: true };
    } catch (error) {
      console.warn('[personal-delegates] custom Feishu DM sender failed:', error instanceof Error ? error.message : error);
      return { delivered: false, reason: 'send_failed' };
    }
  }

  for (const link of feishuLinks) {
    const connector = await channelGet(
      store,
      "SELECT * FROM channel_connectors WHERE id || ':' || app_id = ? AND provider = 'feishu' AND enabled = 1",
      link.connector,
    );
    if (!connector) continue;
    const credRow = await channelGet(store, 'SELECT sealed FROM channel_credentials WHERE id = ?', connector.credential_ref);
    if (!credRow?.sealed) continue;
    try {
      const secret = store.secrets.open(String(credRow.sealed), 'channel-credential:' + String(connector.credential_ref));
      const adapter = new FeishuAdapter(connector as Row, secret, options.fetch, undefined, () => registeredRedactor(store));
      await adapter.send(
        {
          receive_id: link.open_id,
          receive_id_type: 'open_id',
          content: card,
          message_type: 'interactive',
        },
        idempotencyKey,
      );
      return { delivered: true };
    } catch (error) {
      console.warn(
        '[personal-delegates] Feishu DM delivery failed:',
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  return { delivered: false, reason: 'no_active_feishu_connector' };
}
