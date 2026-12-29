import type { Store } from '../storage/database.js';
import { githubProof } from '../identity/github.js';
import { pendingRepositories } from '../identity/github-status.js';

const reauthorize='你的 GitHub 授权已失效（可能已在 GitHub 上撤销，或需要重新授权），平台暂时无法确认你在仓库上的权限。请登录控制台并用 GitHub 重新登录，完成后再发消息。';

// Only gateway and provider faults mean the model service or its configuration is unavailable. An answer the loop could
// not use and a context over the request limit are different failures with different fixes (#333). Assistant turns have no
// step limit since #435: they end with an answer, a stop or a loss of authorization.
const modelFault=/^(model_unavailable|model_http_|model_authentication_failed|model_not_available|model_not_configured|model_key_missing|model_configuration_changed|task_models_)/;
const outputFault=/^(management_model_invalid|service_model_invalid|own_task_model_invalid|model_response_invalid|model_response_too_large|conversation_reply_invalid)$/;
const contextFault=/^(agent_context_too_large|model_request_invalid)$/;
const speakerInputFault=/^(channel_resource_too_large|channel_image_model_unsupported|channel_image_model_limit|channel_image_format_unsupported|channel_binary_requires_computer)$/;
const turnControlFault=/conversation_source_changed|channel_service_binding|channel_sensitive_message|channel_source_message|channel_schedule_changed|channel_schedule_run_inactive|channel_event_delivery_inactive|channel_stopped|channel_chat_busy/;
const modelConfigFault=/^(service_role_model_not_configured|channel_service_model_not_configured|channel_service_model_unavailable|service_role_.*|model_not_available|model_not_configured|model_key_missing|model_configuration_changed|task_models_.*)$/;

export type ServiceFailureCategory = 'model_config' | 'model_auth' | 'model_service' | 'model_output' | 'channel_config' | 'system';

/**
 * Classifies a group-assistant failure into an operational category when it represents a system/model/config/output
 * fault (requiring maintainer alerting and group notice cooldown), or returns null for speaker-actionable input and
 * turn-control notices (e.g. oversized attachments, context limit, manual stop, or concurrent source change).
 */
export function serviceFailureCategory(code:string):ServiceFailureCategory|null {
  if(speakerInputFault.test(code)||contextFault.test(code)||code==='conversation_stopped'||turnControlFault.test(code))return null;
  if(code==='model_authentication_failed')return 'model_auth';
  if(code==='channel_resource_permission_required')return 'channel_config';
  if(modelConfigFault.test(code))return 'model_config';
  if(modelFault.test(code))return 'model_service';
  if(outputFault.test(code))return 'model_output';
  return 'system';
}

/** Public explanations contain no request data; detailed codes remain in the authenticated trace. */
function managementFailureZh(code:string):string {
  if(code==='binding_code_invalid')return '绑定码无效，请核对控制台生成的 8 位短码（不含 0/O/1/I）后重试，或在控制台重新生成。';
  if(code==='binding_wrong_connector')return '这条绑定码不是为当前机器人生成的，请切换回对应机器人的私聊发送，或在控制台为当前机器人重新生成 8 位绑定码。';
  if(code==='binding_expired')return '这条绑定码已过期（超过 5 分钟有效期），请在控制台重新生成 8 位绑定码后发送。';
  if(code==='binding_replayed')return '这条绑定码已经使用过，不能重复绑定；如需重新绑定，请在控制台重新生成 8 位绑定码。';
  if(code==='binding_superseded')return '这条绑定码已被控制台新生成的一条取代，请使用最新生成的 8 位绑定码；旧码不能再完成绑定。';
  if(code==='binding_rate_limited')return '短时间内绑定码验证失败次数过多，请 5 分钟后再试。';
  if(code==='binding_session_changed')return '生成绑定码时的控制台登录会话已失效或已切换，请重新登录控制台并重新生成绑定码。';
  if(code==='binding_private_chat_required')return '个人身份绑定与解绑仅支持在与机器人的私聊中完成，请打开机器人私聊操作。';
  if(code==='external_identity_conflict')return '这个飞书账号已绑定到其他平台账户，不能重复绑定；请登录原平台账户解除绑定后再试。';
  if(code==='channel_application_forbidden')return '当前平台账户没有权限使用这个组织专属飞书应用，请改用其他机器人或联系组织管理员授权。';
  if(code==='channel_image_model_unsupported')return '当前模型拒绝了本次图片输入，未能查看图片。请选择支持图片输入的模型，或使用已授权项目的电脑工具处理。';
  if(code==='channel_resource_permission_required')return '飞书应用缺少图片与文件权限，请管理员在控制台飞书连接设置中导入完整权限，并在飞书发布生效后重试。';
  if(code==='channel_resource_too_large')return '附件超过本次处理的大小限制，请缩小文件后重试；较大的图片可通过项目电脑处理。';
  if(code==='channel_image_model_limit'||code==='channel_image_format_unsupported'||code==='channel_binary_requires_computer')return '此附件需要通过已授权项目的电脑工具处理，当前模型不能直接查看。';
  if(code==='service_role_model_not_configured')return '管理助手尚未配置模型，请超级管理员在控制台「系统设置 → 平台助手与记忆」中为它选择共享模型。';
  if(/^service_role_/.test(code))return '管理助手当前不可用，请超级管理员在「系统设置 → 平台助手与记忆」中检查配置。';
  if(code==='assistant_computer_disk_full')return '宿主机数据盘剩余空间低于安全预留，已拒绝创建或写入助手电脑；请管理员在控制台「系统设置 → 监控与存储」查看占用并清理磁盘后重试。';
  if(code==='disk_full')return '宿主机或工作卷数据盘剩余空间低于安全预留，本次执行已停止以保护持久化数据；请管理员在控制台「系统设置 → 监控与存储」查看占用并清理磁盘后重试。';
  if(code==='assistant_computer_unavailable')return '助手电脑暂不可用（服务异常、容器创建失败或暂无可用计算节点），请管理员在控制台「系统设置 → 平台助手与记忆 → 助手电脑」或「系统设置 → 监控与存储」检查状态后重试。';
  if(modelFault.test(code))return '管理助手的模型配置或服务暂不可用，请在控制台检查模型设置后重试。';
  if(outputFault.test(code))return '管理助手的模型返回了无法处理的结果，本次未完成；请重试，持续出现时请在控制台查看执行记录。';
  if(contextFault.test(code))return '本次请求需要的上下文超过模型请求上限，请缩小范围（例如指定项目或时间段）后重试。';
  if(/authorization_changed|conversation_source_changed|channel_message_changed|channel_sensitive_message/.test(code))return '身份、权限或来源消息已变化，请核对当前范围后重新说明请求。';
  if(code==='github_reauthorization_required')return reauthorize;
  // A start request decided in a private chat (#933): someone else decided first, or it lapsed.
  if(code==='onboarding_request_closed')return '这份启动申请已经有人处理过，或者已经失效（仓库移出了安装、项目已经启动或组织已受信任），请在控制台「待处理」查看。';
  if(code==='onboarding_apply_running')return '这个仓库正在应用另一份接入方案，请等它结束后再同意。';
  if(code==='channel_application_tenant_forbidden')return'这个飞书机器人属于一个 GitHub 组织，经它只能使用你在该组织内的权限，而你在该组织还没有可访问的项目。请改用其他机器人，或请组织管理员为你授权。';
  if(code==='channel_service_scope_outside_organization')return '当前群聊绑定的仓库或组织超出了此飞书应用允许的组织范围，请在控制台「个人设置 → 我的飞书」调整群范围，或联系超级管理员调整飞书应用的组织范围。';
  if(code==='channel_event_project_out_of_scope')return '所选仓库不在当前会话允许订阅的项目范围内，请确认仓库名或当前权限后重试。';
  if(code==='channel_event_project_wildcard_forbidden')return '事件订阅必须指定明确的项目列表，不支持通配符或全平台订阅。';
  if(code==='channel_event_filter_script_invalid')return '筛选脚本语法无效、未定义 function filter(event, helpers) 或超出 16 KiB 限制，请检查后重试。';
  if(code==='principal_inactive')return '当前关联的平台账户已停用，请联系管理员处理。';
  if(code==='external_binding_required')return '当前飞书身份尚未有效绑定，请在私聊发送任意消息或「绑定」获取绑定入口。';
  if(/forbidden|scope|required.*permission/.test(code))return '当前账户或会话没有访问此对象或执行此操作的权限，请检查身份与权限。';
  if(/revision_conflict/.test(code))return '对象已被其他操作更新，请重新查询并确认后再修改。';
  if(/out_of_order/.test(code))return '消息到达顺序已变化，请重新发送本次请求。';
  if(/budget/.test(code))return '当前角色的资源上限已达到，请检查角色配置。';
  return '本次请求未完成，请登录控制台查看执行记录；已有操作以确认记录为准。';
}
function managementFailureEn(code:string):string {
  if(code==='binding_code_invalid')return 'This binding code is invalid. Check the 8-character code from the console (no 0/O/1/I) and retry, or generate a new code in the console.';
  if(code==='binding_wrong_connector')return 'This binding code was not generated for the current bot. Send it in the private chat with the matching bot, or generate a new 8-character code for this bot in the console.';
  if(code==='binding_expired')return 'This binding code expired (valid for 5 minutes). Generate a new 8-character code in the console and send it.';
  if(code==='binding_replayed')return 'This binding code was already used and cannot be reused. To bind again, generate a new 8-character code in the console.';
  if(code==='binding_superseded')return 'This binding code was replaced by a newer one from the console; use the latest code — the old code can no longer complete binding.';
  if(code==='binding_rate_limited')return 'Too many failed binding code attempts in a short time. Try again in 5 minutes.';
  if(code==='binding_session_changed')return 'The console login session used to generate the binding code expired or changed. Sign in to the console again and generate a new code.';
  if(code==='binding_private_chat_required')return 'Binding and unbinding a personal identity is only supported in a private chat with the bot. Open the bot private chat to continue.';
  if(code==='external_identity_conflict')return 'This Feishu account is already bound to another platform account and cannot be bound again. Sign in to the original platform account, unbind it, then retry.';
  if(code==='channel_application_forbidden')return 'The current platform account is not allowed to use this organization-specific Feishu app. Use another bot or ask an organization administrator for authorization.';
  if(code==='channel_image_model_unsupported')return 'The current model rejected this image input, so the image could not be viewed. Choose a model that supports image input, or use computer tools of an authorized project.';
  if(code==='channel_resource_permission_required')return 'The Feishu app is missing image and file permissions. Ask an administrator to import the full permissions in the console Feishu connection settings, publish them in Feishu, and retry.';
  if(code==='channel_resource_too_large')return 'The attachment exceeds the size limit for this request. Shrink the file and retry; larger images can be processed with a project computer.';
  if(code==='channel_image_model_limit'||code==='channel_image_format_unsupported'||code==='channel_binary_requires_computer')return 'This attachment needs computer tools of an authorized project; the current model cannot view it directly.';
  if(code==='service_role_model_not_configured')return 'The management assistant has no model configured. Ask a super administrator to choose a shared model in Console → System settings → Platform assistant and memory.';
  if(/^service_role_/.test(code))return 'The management assistant is currently unavailable. Ask a super administrator to check its configuration in Console → System settings → Platform assistant and memory.';
  if(code==='assistant_computer_disk_full')return 'Host data disk free space is below the safety reserve, so creating or writing to the assistant computer was refused. Ask an administrator to inspect usage and free space in Console → System settings → Monitoring & storage, then retry.';
  if(code==='disk_full')return 'Host or volume disk free space is below the safety reserve, so this request stopped to protect persistent data. Ask an administrator to inspect usage and free space in Console → System settings → Monitoring & storage, then retry.';
  if(code==='assistant_computer_unavailable')return 'The assistant computer is currently unavailable (service error, container creation failed, or no eligible compute node). Ask an administrator to check Console → System settings → Platform assistant and memory → Assistant computers or Monitoring & storage, then retry.';
  if(modelFault.test(code))return 'The management assistant model configuration or service is unavailable. Check the model settings in the console and retry.';
  if(outputFault.test(code))return 'The management assistant model returned output that could not be processed; the request did not complete. Retry, and check execution records in the console if it keeps happening.';
  if(contextFault.test(code))return 'This request needs more context than the model request limit allows. Narrow the scope (for example a specific project or time range) and retry.';
  if(/authorization_changed|conversation_source_changed|channel_message_changed|channel_sensitive_message/.test(code))return 'Your identity, permissions or the source message changed. Check your current scope and restate the request.';
  if(code==='github_reauthorization_required')return 'Your GitHub authorization is no longer valid (it may have been revoked on GitHub or needs renewal), so Launchpad cannot confirm your repository permissions. Sign in to the console with GitHub again and resend your message.';
  if(code==='onboarding_request_closed')return 'This start request was already decided or expired (the repository left the installation, the project started, or the organization became trusted). Check Console → Pending.';
  if(code==='onboarding_apply_running')return 'Another onboarding plan is being applied to this repository. Wait for it to finish before approving.';
  if(code==='channel_application_tenant_forbidden')return 'This Feishu bot belongs to a GitHub organization, so through it you only use your permissions in that organization, and you have no accessible projects there yet. Use another bot, or ask an organization administrator to grant access.';
  if(code==='channel_service_scope_outside_organization')return 'The repositories or organization configured for this group are outside the organizations allowed by this Feishu app. Update the group scope in Console → Personal settings → My Feishu, or ask a super administrator to adjust the app organization scope.';
  if(/binding|principal_inactive/.test(code))return 'Your current Feishu identity is not actively bound. Send "bind" or re-authenticate in the private chat.';
  if(/forbidden|scope|required.*permission/.test(code))return 'Your current account or session does not have permission to access this object or perform this action. Check your identity and permissions.';
  if(/revision_conflict/.test(code))return 'The object was updated by another operation. Refresh, confirm, then change it again.';
  if(/out_of_order/.test(code))return 'Message order changed. Resend this request.';
  if(/budget/.test(code))return 'The current role has reached its resource limit. Check the role configuration.';
  return 'This request did not complete. Sign in to the console to view execution records; completed operations follow their receipts.';
}
/** Public failure text in the turn's effective presentation language (default zh-CN). */
export function managementFailure(code:string, language:'zh-CN'|'en'='zh-CN'):string {
  return language==='en'?managementFailureEn(code):managementFailureZh(code);
}
/** What a group sees when its assistant cannot answer a direct @: concise speaker guidance for input/turn-control issues,
 * and a single plain, jargon-free notice for system/model/config/output faults (technical details go to the maintainer). */
export function serviceFailure(code:string,role='群聊助手',_detail?:string,options?:{maintainerNotified?:boolean}):string {
  if(speakerInputFault.test(code))return managementFailure(code);
  if(contextFault.test(code))return `本次问题需要的上下文超过${role}的模型请求上限，请缩小范围（例如指定仓库）后重试。`;
  if(code==='conversation_stopped')return `${role}的本次回答已在控制台停止，不再发送最终回答；已经发出的进展消息保留。`;
  if(turnControlFault.test(code))return '本群助手的配置或来源消息刚刚变化，本次回答已停止，请重新发送请求。';
  return options?.maintainerNotified===false
    ? '暂时遇到服务异常未能回复，请稍后再试或联系维护人处理。'
    : '暂时遇到服务异常未能回复，已通知维护人处理，请稍后再试。';
}
function maintainerFailureSummary(code:string,category:ServiceFailureCategory):string {
  if(code==='channel_service_model_not_configured'||code==='service_role_model_not_configured')
    return '本群聊助手尚未配置可用的模型，请在控制台为本群选择模型。';
  if(code==='channel_service_model_unavailable')
    return '本群聊助手所选模型未授权给范围内的全部项目，请在控制台补齐授权或更换模型。';
  if(code==='service_role_unavailable'||code==='service_role_not_bindable')
    return '本群聊助手的配置已失效，请在控制台检查并重新保存群配置。';
  if(code==='channel_resource_permission_required')
    return '飞书应用缺少图片与文件权限，请在控制台飞书连接设置中补齐权限并发布生效。';
  if(code==='assistant_computer_disk_full'||code==='disk_full')
    return '宿主机数据盘剩余空间低于安全预留，已拒绝创建或写入助手电脑，请在控制台「系统设置 → 监控与存储」查看并清理磁盘。';
  if(code==='assistant_computer_unavailable')
    return '助手电脑暂不可用（服务异常、容器创建失败或暂无可用计算节点），请在控制台「系统设置 → 平台助手与记忆 → 助手电脑」与「系统设置 → 监控与存储」检查状态。';
  if(category==='model_auth')return '模型服务拒绝认证或访问，请检查模型 API Key 与权限。';
  if(category==='model_config')return '模型配置不可用或已变更，请在控制台检查模型与群配置。';
  if(category==='model_service')return '模型服务返回异常或暂时不可用，请检查模型名称、接口地址与上游服务状态。';
  if(category==='model_output')return '模型返回了空内容或无法解析的结果，请在控制台查看本群会话记录。';
  return '群聊助手运行异常，请在控制台查看本群会话记录。';
}
export interface GroupMaintainerFailureAlertInput {
  groupName: string;
  chatId: string;
  code: string;
  category: ServiceFailureCategory;
  /** Redacted technical error_detail only; never raw group messages or credentials. */
  detail?: string | null;
  origin?: string;
  sourceLabel?: string;
  /** Which conversation view the recipient can open: daily `#/conversations/<id>`, super-admin debug `#/settings/feishu/conversations/<id>`, or none. */
  conversationAccess?: 'daily' | 'admin' | 'none';
}
/** Concise private-chat operational alert sent to a bound group's active maintainer. */
export function groupMaintainerFailureAlert(input:GroupMaintainerFailureAlertInput):string {
  const {groupName,chatId,code,category,origin,sourceLabel}=input;
  const conversationAccess=input.conversationAccess??'daily';
  const cleanDetail=typeof input.detail==='string'?input.detail.replace(/\s+/g,' ').trim().slice(0,280):'';
  const summary=cleanDetail||maintainerFailureSummary(code,category);
  const title=sourceLabel?`群聊助手异常告警（${groupName} · ${sourceLabel}）`:`群聊助手异常告警（${groupName}）`;
  const lines=[title,`错误码：${code}`,`原因：${summary}`];
  if(origin){
    const base=origin.replace(/\/+$/,''),encoded=encodeURIComponent(chatId);
    if(conversationAccess==='daily')
      lines.push(`会话记录：${base}/#/conversations/${encoded}`);
    else if(conversationAccess==='admin')
      lines.push(`会话记录：${base}/#/settings/feishu/conversations/${encoded}`);
    if(conversationAccess==='none'||['model_config','model_auth','channel_config'].includes(category))
      lines.push(`群配置：${base}/#/identity/feishu/groups/${encoded}`);
  }
  return lines.join('\n');
}
/** What the management assistant answers a person who can open no project (#846): why, as GitHub's latest check tells it. */
export async function noProjectsReply(store:Store,principal:string,language:'zh-CN'|'en'='zh-CN'):Promise<string> {
  const proof=await githubProof(store,principal);
  if(language==='en'){
    if(proof?.state==='reauthorize')return 'Your GitHub authorization is no longer valid (it may have been revoked on GitHub or needs renewal), so Launchpad cannot confirm your repository permissions. Sign in to the console with GitHub again and resend your message.';
    if(proof?.state==='pending')return 'Launchpad cannot verify your repository permissions on GitHub yet and will retry automatically. Please resend later; if it persists, click Re-verify GitHub permissions in Console → Identity and permissions.';
    const pending=proof?(await pendingRepositories(store,principal,undefined,false)).length:0;
    if(pending)return `${pending} repositories you manage on GitHub are installed but have not been started by a super administrator, so you have no accessible projects yet. Ask a super administrator to start them in the console. The latest GitHub verification shows no usable permissions on connected repositories.`;
    if(proof)return 'The latest GitHub verification shows that you have no usable permissions on connected repositories, so you have no accessible projects. If you just changed your permissions on GitHub, ask a repository administrator; see Console → Identity and permissions for details.';
    return 'This account has no accessible projects. Binding an identity does not add project permissions; check your authorization on the Identity and permissions page first, or ask a project administrator.';
  }
  if(proof?.state==='reauthorize')return reauthorize;
  if(proof?.state==='pending')return '暂时无法在 GitHub 上核验你的仓库权限，平台会自动重试；请稍后再发消息。持续出现时，请在控制台「身份与权限」点击「重新验证 GitHub 权限」。';
  const pending=proof?(await pendingRepositories(store,principal,undefined,false)).length:0;
  if(pending)return `你在 GitHub 上管理的 ${pending} 个仓库已安装，但还没有被超级管理员启动，所以当前没有可访问的项目。请联系超级管理员在控制台启动这些仓库。`;
  if(proof)return 'GitHub 的最新核验显示，你在已接入的仓库上没有可用的权限，所以当前没有可访问的项目。如果刚在 GitHub 上调整过权限，请联系仓库管理员；详情见控制台「身份与权限」。';
  return '当前账户没有可访问的项目。身份绑定不会增加项目权限；请先在身份与权限页面检查授权，或联系项目管理员。';
}
/**
 * Why a group's repositories are paused (#846): per grantor whose authority no longer covers them, who they are and what has
 * to happen, so that the group is not left with an assistant that silently sees nothing.
 */
export async function pausedGroupNotice(store:Store,paused:{full_name:string;grantor_id:string;reason?:'grantor'|'application_scope'}[]):Promise<string> {
  const outsideApp=paused.filter(p=>p.reason==='application_scope').map(p=>p.full_name);
  const byGrantor=new Map<string,string[]>();
  for(const project of paused){
    if(project.reason==='application_scope')continue;
    byGrantor.set(project.grantor_id,[...byGrantor.get(project.grantor_id)??[],project.full_name]);
  }
  const lines:string[]=[];
  if(outsideApp.length){
    const list=outsideApp.slice(0,3).join('、')+(outsideApp.length>3?` 等 ${outsideApp.length} 个仓库`:'');
    lines.push(`${list} 暂停使用：这些仓库不在当前飞书应用允许的组织范围内。请维护人在控制台「个人设置 → 我的飞书」调整本群的仓库范围，或联系超级管理员调整飞书应用的组织范围。`);
  }
  for(const [grantor,repositories] of byGrantor){
    const proof=await githubProof(store,grantor),name=proof?.login||store.directory.user(grantor)?.username||'本群的授权人';
    const list=repositories.slice(0,3).join('、')+(repositories.length>3?` 等 ${repositories.length} 个仓库`:'');
    if(!store.directory.activePerson(grantor))
      lines.push(`${list} 暂停使用：本群的授权人 ${name} 的账号已停用。请项目管理员在控制台「个人设置 → 我的飞书」重新配置本群。`);
    else if(proof?.state==='reauthorize')lines.push(`${list} 暂停使用：本群的授权人 ${name} 的 GitHub 授权已失效。请 ${name} 登录控制台并用 GitHub 重新登录，本群随后自动恢复。`);
    else if(proof?.state==='pending')lines.push(`${list} 暂停使用：暂时无法在 GitHub 上核验本群授权人 ${name} 的权限，平台会自动重试；持续出现时，请 ${name} 登录控制台查看「身份与权限」。`);
    else lines.push(`${list} 暂停使用：本群的授权人 ${name} 在这些仓库上已没有配置权限。请有权限的项目管理员在控制台「个人设置 → 我的飞书」重新配置本群。`);
  }
  return lines.join('\n');
}
export const managementStates:Record<string,string>={pending:'等待处理',running:'处理中',completed:'处理完成',succeeded:'已执行',failed:'未完成',unknown:'执行结果待确认，请先对账，勿重复提交',rejected:'审批已拒绝',interrupted:'服务重启中断，请检查已有确认记录',stopped:'已停止后续调用',executing:'正在执行'};
