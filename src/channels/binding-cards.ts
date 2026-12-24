import type { Json } from '../core/security.js';

interface BindingApp {
  appName: string;
  enterprise: string;
}

export type BindingWarning = 'reauthorize' | 'no_projects';

export interface BindingCard {
  payload?: Json;
  fallbackText: string;
}

function cardSafeText(value: string): string {
  return value.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function organizationScope(orgNames: string[]) {
  const orgLabel = orgNames.join('、');
  const isMultiOrg = orgNames.length > 1;
  const scopeTag = !orgNames.length ? '全平台'
    : orgNames.length === 1 ? `仅限组织 ${orgLabel}`
    : orgNames.length === 2 ? `仅限 ${orgLabel}`
    : `仅限 ${orgNames.length} 个指定组织`;
  const scopeMarkdown = !orgNames.length
    ? undefined
    : isMultiOrg
      ? `仅限指定组织（**${cardSafeText(orgLabel)}**）内权限（超级管理员经此机器人也会剥离平台权限）`
      : `仅限 **${cardSafeText(orgLabel)}** 组织内权限（超级管理员经此机器人也会剥离平台权限）`;
  return { orgLabel, isMultiOrg, scopeTag, scopeMarkdown };
}

export function bindingPromptCard(input: BindingApp & {
  orgNames: string[];
  bindUrl: string;
  intro?: string;
}): BindingCard {
  const { appName, enterprise, orgNames, bindUrl } = input;
  const { orgLabel, isMultiOrg, scopeTag, scopeMarkdown } = organizationScope(orgNames);
  const fallbackScope = !orgNames.length
    ? '全平台（按你在控制台实际获准的项目权限生效，绑定本身不会增加项目权限）'
    : isMultiOrg
      ? `仅限指定组织（${orgLabel}）内权限（超级管理员经此机器人也会剥离平台权限，仅使用你在这些组织内的有效授权）`
      : `仅限组织 ${orgLabel} 内权限（超级管理员经此机器人也会剥离平台权限，仅使用你在该组织内的有效授权）`;
  const intro = input.intro ? `${input.intro}\n\n` : '';
  const plainLines = [
    `${intro}请先绑定飞书个人身份：`,
    `机器人：${appName}${enterprise ? `（${enterprise}）` : ''}`,
    `权限范围：${fallbackScope}`,
    bindUrl
      ? `1. 打开控制台绑定页（已自动锁定当前机器人），获取一次性 8 位绑定码（5 分钟有效）：\n${bindUrl}\n2. 回到本私聊直接发送该 8 位绑定码（例如 K7M9-P2XR）即可完成绑定。`
      : '1. 登录控制台，进入「个人设置 → 我的飞书 → 创建个人绑定」，选择当前机器人生成一次性 8 位绑定码（5 分钟有效）。\n2. 回到本私聊直接发送该 8 位绑定码（例如 K7M9-P2XR）即可完成绑定。',
    '支持本地账户与 GitHub 登录；绑定仅证明身份归属，不会增加项目权限。',
  ];
  const fallbackText = plainLines.join('\n\n');
  if (!bindUrl) return { fallbackText };
  const scopeLine = scopeMarkdown ?? '全平台（按控制台实际获准的项目权限生效）';
  const payload: Json = {
    schema: '2.0',
    config: { width_mode: 'default', update_multi: true, enable_forward: false },
    header: {
      title: { tag: 'plain_text', content: '绑定飞书个人身份' },
      subtitle: { tag: 'plain_text', content: enterprise ? `${appName} · ${enterprise}` : appName },
      template: 'blue',
      text_tag_list: [{ tag: 'text_tag', text: { tag: 'plain_text', content: scopeTag }, color: orgNames.length ? 'orange' : 'blue' }],
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: [
            ...(input.intro ? [cardSafeText(input.intro)] : []),
            `**机器人**：${cardSafeText(appName)}${enterprise ? `（${cardSafeText(enterprise)}）` : ''}`,
            `**权限范围**：${scopeLine}`,
            '1. 点击下方按钮前往控制台（已自动锁定当前机器人），获取一次性 **8 位绑定码**（5 分钟有效）。\n2. 回到本私聊直接发送该 8 位绑定码（例如 `K7M9-P2XR`）即可完成绑定。',
          ].join('\n\n'),
        },
        {
          tag: 'column_set', flex_mode: 'flow', horizontal_spacing: 'small',
          columns: [{
            tag: 'column', width: 'auto',
            elements: [{
              tag: 'button', type: 'primary', size: 'medium',
              text: { tag: 'plain_text', content: '前往控制台获取绑定码' },
              behaviors: [{ type: 'open_url', default_url: bindUrl }],
            }],
          }],
        },
        { tag: 'markdown', content: '支持本地账户与 GitHub 登录；绑定仅证明身份归属，不增加项目权限。', text_size: 'notation' },
      ],
    },
  };
  return { payload, fallbackText };
}

export function bindingSuccessCard(input: BindingApp & {
  orgNames: string[];
  accountName: string;
  identityId: string;
  manageUrl: string;
  warning?: BindingWarning;
}): BindingCard {
  const { appName, enterprise, orgNames, accountName, identityId, manageUrl, warning } = input;
  const { orgLabel, isMultiOrg, scopeTag, scopeMarkdown } = organizationScope(orgNames);
  const scopeLine = scopeMarkdown ?? '全平台（按你在控制台实际获准的项目权限生效，绑定本身不增加项目权限）';
  let orgWarning = '';
  if (warning === 'reauthorize') {
    orgWarning = '\n\n⚠️ 你的 GitHub 授权已失效或需重新登录，请先在控制台用 GitHub 重新登录，否则无法核验所选组织的仓库权限。';
  } else if (warning === 'no_projects') {
    orgWarning = isMultiOrg
      ? `\n\n⚠️ 当前账户在指定组织（**${cardSafeText(orgLabel)}**）尚无可访问的项目；如需通过此机器人管理项目，请联系组织管理员授权或改用其他机器人。`
      : `\n\n⚠️ 当前账户在组织 **${cardSafeText(orgLabel)}** 尚无可访问的项目；如需通过此机器人管理项目，请联系组织管理员授权或改用其他机器人。`;
  }
  const bodyMd = [
    `已将当前飞书账号绑定到平台账户 **${cardSafeText(accountName)}**。`,
    `**机器人**：${cardSafeText(appName)}${enterprise ? `（${cardSafeText(enterprise)}）` : ''}\n**权限范围**：${scopeLine}${orgWarning}`,
    '现在可以直接发送消息使用管理助手。如非本人操作，请立即点击下方「解除绑定」按钮或直接发送「解绑」。',
  ].join('\n\n');
  const fallbackScope = !orgNames.length
    ? '全平台（按控制台实际获准的项目权限生效，绑定本身不增加项目权限）'
    : isMultiOrg
      ? `仅限指定组织（${orgLabel}）内权限（超管也会剥离平台权限）`
      : `仅限组织 ${orgLabel} 内权限（超管也会剥离平台权限）`;
  const fallbackText = `双端身份绑定成功。\n平台账户：${accountName}\n机器人：${appName}${enterprise ? `（${enterprise}）` : ''}\n权限范围：${fallbackScope}${orgWarning.replace(/\*\*/g, '')}\n如非本人操作，请立即发送「解绑」。`;
  const actionColumns: Json[] = [{
    tag: 'column', width: 'auto',
    elements: [{
      tag: 'button', type: 'danger', size: 'small',
      text: { tag: 'plain_text', content: '如非本人，立即解绑' },
      confirm: {
        title: { tag: 'plain_text', content: '确认解除飞书绑定' },
        text: { tag: 'plain_text', content: `解除后，当前飞书账号将不再关联到平台账户 ${accountName}，私聊管理助手与本私聊定时任务将立即停止。` },
      },
      behaviors: [{ type: 'callback', value: { card: 'binding:' + identityId, act: 'unlink' } }],
    }],
  }];
  if (manageUrl) {
    actionColumns.push({
      tag: 'column', width: 'auto',
      elements: [{
        tag: 'button', type: 'default', size: 'small',
        text: { tag: 'plain_text', content: '查看绑定状态' },
        behaviors: [{ type: 'open_url', default_url: manageUrl }],
      }],
    });
  }
  const payload: Json = {
    schema: '2.0',
    config: { width_mode: 'default', update_multi: true, enable_forward: false },
    header: {
      title: { tag: 'plain_text', content: '双端身份绑定成功' },
      subtitle: { tag: 'plain_text', content: enterprise ? `${appName} · ${enterprise}` : appName },
      template: 'green',
      text_tag_list: [{ tag: 'text_tag', text: { tag: 'plain_text', content: scopeTag }, color: orgNames.length ? 'orange' : 'green' }],
    },
    body: {
      elements: [
        { tag: 'markdown', content: bodyMd },
        { tag: 'column_set', flex_mode: 'flow', horizontal_spacing: 'small', columns: actionColumns },
      ],
    },
  };
  return { payload, fallbackText };
}

export function wrongConnectorCard(input: {
  currentAppName: string;
  targetAppName: string;
  bindUrl: string;
}): BindingCard {
  const { currentAppName, targetAppName, bindUrl } = input;
  const lead = targetAppName
    ? `这条绑定码不是为当前机器人生成的（它属于全平台机器人「${targetAppName}」）。`
    : '这条绑定码不是为当前机器人生成的。';
  const fallbackText = `${lead}\n\n原绑定码未被消费：请切换回目标机器人的私聊发送，或为当前机器人（${currentAppName}）重新生成 8 位绑定码。${bindUrl ? `\n${bindUrl}` : '\n请前往控制台「个人设置 → 我的飞书 → 创建个人绑定」选择当前机器人重新生成。'}`;
  if (!bindUrl) return { fallbackText };
  const payload: Json = {
    schema: '2.0',
    config: { width_mode: 'default', update_multi: true, enable_forward: false },
    header: {
      title: { tag: 'plain_text', content: '绑定码与当前机器人不匹配' },
      subtitle: { tag: 'plain_text', content: currentAppName },
      template: 'orange',
    },
    body: {
      elements: [
        { tag: 'markdown', content: `${cardSafeText(lead)}\n\n原绑定码未被消费：请切换回目标机器人的私聊发送，或点击下方按钮直接为当前机器人（**${cardSafeText(currentAppName)}**）生成新的 8 位绑定码。` },
        {
          tag: 'column_set', flex_mode: 'flow', horizontal_spacing: 'small',
          columns: [{
            tag: 'column', width: 'auto',
            elements: [{
              tag: 'button', type: 'primary', size: 'medium',
              text: { tag: 'plain_text', content: '为当前机器人生成绑定码' },
              behaviors: [{ type: 'open_url', default_url: bindUrl }],
            }],
          }],
        },
      ],
    },
  };
  return { payload, fallbackText };
}

export function unlinkedReceiptCard({ appName, enterprise, bindUrl }: BindingApp & { bindUrl: string }): Json {
  const elements: Json[] = [
    { tag: 'markdown', content: '当前飞书账号已解除与平台账户的绑定；后续消息和旧卡片将重新检查当前身份。' },
    ...(bindUrl ? [{
      tag: 'column_set', flex_mode: 'flow', horizontal_spacing: 'small',
      columns: [{ tag: 'column', width: 'auto', elements: [{ tag: 'button', type: 'default', size: 'small', text: { tag: 'plain_text', content: '重新绑定' }, behaviors: [{ type: 'open_url', default_url: bindUrl }] }] }],
    }] : []),
  ];
  return {
    schema: '2.0',
    config: { width_mode: 'default', update_multi: true, enable_forward: false },
    header: { title: { tag: 'plain_text', content: '已解除飞书绑定' }, ...(enterprise ? { subtitle: { tag: 'plain_text', content: `${appName} · ${enterprise}` } } : {}), template: 'grey' },
    body: { elements },
  };
}
