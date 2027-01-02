// What each action in the audit table did, in plain words. Every action the server writes has a name here
// (test/ut/static/audit-names.test.mjs reads them from src/); the code itself stays under 技术信息.
const auditActionNames = {
  // 项目与平台设置
  'repository.activated': '启用项目', 'repository.enabled': '启用项目', 'repository.disabled': '停用项目', 'repository.restored': '恢复项目',
  'repository.hidden': '隐藏项目', 'repository.removed': '移出项目', 'repository.deleting': '开始删除项目', 'repository.deleted': '删除项目',
  'repository.account_switched': '更换项目使用的 GitHub 账号', 'repository.node_rebind_started': '开始把项目移到其他计算节点', 'repository.node_bound': '把项目绑定到计算节点',
  'repository.evidence_removal_failed': '删除项目：清理执行证据失败', 'repository.notes_removal_failed': '删除项目：清理笔记失败',
  'repository.notes_removal_abandoned': '删除项目：停止重试清理笔记', 'repository.notes_volume_reclaimed': '回收已删除项目的笔记空间',
  'repository.project_tools_removal_failed': '删除项目：清理项目工具失败', 'repository.skill_store_removal_failed': '删除项目：清理技能失败',
  'repository.sync_blobs_removal_failed': '删除项目：清理同步文件失败', 'repository.public_board_removal_failed': '删除项目：清理公开看板失败',
  'settings.updated': '修改平台设置', 'policy.updated': '修改项目设置', 'policy.capability_ceiling': '修改权限上限', 'policy.auto_merge': '修改自动合并策略',
  'policy.direct_branch_writes': '修改是否允许直接写分支', 'policy.review_reserved_slots': '修改检视保底并发槽位', 'policy.delivery_gates': '修改交付门槛',
  'policy.max_partial_prs': '修改分批交付的 PR 数量上限', 'policy.review_learning_mode': '修改检视经验的学习方式',
  'project.context': '修改项目背景', 'assignments.updated': '修改任务分工', 'required_checks.updated': '修改必需检查', 'required_checks.synced': '从 GitHub 同步必需检查',
  'rules.updated': '修改规则文件', 'rules.computer_applied': '把规则应用到项目电脑', 'rules.imported': '导入仓库里的旧规则文件',
  'repository.break_glass.opened': '开启紧急放行', 'repository.break_glass.ended': '结束紧急放行', 'repository.break_glass.review_closed': '完成紧急放行的事后复核',
  'repository.approval_policy.updated': '修改审批策略', 'repository.approval_policy.rolled_back': '回退审批策略',
  'repository.approval_policy.proposal.created': '提出审批策略修改建议', 'repository.approval_policy.proposal.applied': '采纳审批策略修改建议',
  'repository.approval_policy.proposal.rejected': '拒绝审批策略修改建议', 'repository.approval_policy.proposal.expired': '审批策略修改建议已过期', 'repository.approval_policy.proposal.failed': '应用审批策略修改建议失败',
  'approval.escape_candidate.queued': '发现疑似漏审的 PR', 'approval.escape_candidate.confirmed': '确认漏审的 PR', 'approval.escape_candidate.dismissed': '排除疑似漏审的 PR',
  'approval.tightening.inspected': '检查审批质量', 'approval.tightening.tightened': '收紧审批要求', 'approval.tightening.manual_merge': '改为人工合入', 'approval.tightening.promoted': '放宽审批要求',
  'approval.tightening.overridden': '人工调整审批要求', 'approval.tightening.alert_config_updated': '修改审批收紧的提醒设置',
  'approval.tightening.comment_posted': '发布审批收紧提醒', 'approval.tightening.comment_failed': '发布审批收紧提醒失败',

  // 账号、身份与用户
  'account.created': '新增 GitHub 账号', 'account.updated': '修改 GitHub 账号', 'account.deleted': '删除 GitHub 账号', 'account.credentials_revoked': '吊销 GitHub 账号凭据', 'account.projects_migrated': '把项目迁到其他 GitHub 账号',
  'endpoint.created': '新增 Webhook 入口', 'endpoint.updated': '修改 Webhook 入口',
  'org_github_app.created': '新增组织 GitHub App', 'org_github_app.updated': '修改组织 GitHub App', 'org_github_app.deleted': '删除组织 GitHub App',
  'org_github_app.credentials_revoked': '吊销组织 GitHub App 凭据', 'org_github_app.endpoint_updated': '修改组织 GitHub App 的 Webhook 入口',
  'organization.trusted': '信任组织', 'organization.trust_updated': '修改组织信任设置', 'organization.untrusted': '取消信任组织', 'organization.projects_migrated': '迁移组织下的项目',
  'github_login.configured': '配置 GitHub 登录', 'github_login.disabled': '停用 GitHub 登录', 'github_login.oauth_app_added': '新增 GitHub 登录应用',
  'github_login.oauth_app_updated': '修改 GitHub 登录应用', 'github_login.oauth_app_deleted': '删除 GitHub 登录应用', 'github.authorized': '完成 GitHub 授权',
  'identity.bound': '绑定身份', 'identity.revoked': '解除身份绑定', 'tenant.selected': '切换组织', 'service_principal.created': '新增服务账号',
  'user.created': '新增用户', 'user.updated': '修改用户', 'user.deleted': '删除用户', 'system.initialized': '完成平台初始化', 'maintenance.safe_shutdown': '操作安全停机',
  'delegation.created': '新增委派授权', 'delegation.changed': '修改委派授权', 'delegation.revoked': '收回委派授权',
  'steward_authorization.save': '保存代管授权', 'steward_authorization.revoke': '收回代管授权',
  'agent_token.created': '新增 Agent 令牌', 'agent_token.updated': '修改 Agent 令牌', 'agent_token.revoked': '吊销 Agent 令牌',
  'agent_media.upload': '上传图片或视频附件', 'agent_event_subscription.created': '新增 Agent 事件订阅', 'agent_event_subscription.updated': '修改 Agent 事件订阅', 'agent_event_subscription.deleted': '删除 Agent 事件订阅',
  'onboarding.app_created': '初次配置：创建 GitHub App', 'onboarding.public_address': '初次配置：设置公网地址', 'onboarding.tunnel_updated': '初次配置：修改公网隧道', 'onboarding.completed': '完成初次配置',
  'onboarding.confirmed': '确认项目接入方案', 'onboarding.start_requested': '申请启用项目', 'onboarding.request_pending': '启用申请等待处理', 'onboarding.request_approved': '同意启用项目',
  'onboarding.request_rejected': '拒绝启用项目', 'onboarding.request_withdrawn': '撤回启用申请', 'onboarding.request_lapsed': '启用申请已失效',
  'onboarding.item.pending': '项目接入：等待处理一项', 'onboarding.item.succeeded': '项目接入：完成一项', 'onboarding.item.exists': '项目接入：一项已存在', 'onboarding.item.skipped': '项目接入：跳过一项', 'onboarding.item.failed': '项目接入：一项失败',

  // 角色与技能
  'roles.configure': '修改角色配置', 'roles.github_write': '修改角色的 GitHub 写入档位', 'roles.follow_default': '恢复默认角色配置', 'roles.apply': '按角色配置执行', 'roles.probe_model': '测试角色使用的模型', 'manager.migrated': '迁移管理者配置',
  'skill.created': '新增技能', 'skill.updated': '修改技能', 'skill.deleted': '删除技能', 'skill.imported': '导入技能',
  'personal_skill.created': '新增个人技能', 'personal_skill.updated': '修改个人技能', 'personal_skill.deleted': '删除个人技能',
  'skill_candidate.created': '新增技能候选', 'skill_candidate.evaluation_started': '开始评估技能候选', 'skill_candidate.scope_rejected': '技能候选超出允许范围',
  'skill_candidate.promoted': '晋升技能候选', 'skill_candidate.rolled_back': '回滚已晋升技能', 'skill_candidate.rejected': '拒绝技能候选', 'skill_candidate.withdrawn': '撤回技能候选',
  'skill_candidate_eval.started': '开始技能候选对比评估', 'skill_candidate_eval.cancelled': '取消技能候选对比评估', 'skill_candidate_eval.content_drift': '技能内容已变化，停止对比评估', 'skill_candidate_eval.scope_rejected': '技能候选超出范围，停止对比评估',
  'rsi_console.opt_in': '开启 RSI 控制台试点', 'rsi_console.opt_out': '关闭 RSI 控制台试点',
  'service_role.created': '新增服务角色', 'service_role.updated': '修改服务角色', 'service_role.deleted': '删除服务角色', 'service_role.model_adopted': '服务角色改用默认模型', 'service_role.model_cleared': '清除服务角色的模型',
  'service_role.native_retired': '升级服务角色的执行后端', 'service_role.permissions_migrated': '升级服务角色的权限设置', 'service_role.responsibility_migrated': '升级服务角色的职责说明',
  'eval.set_created': '新建评测集', 'eval.task_created': '新增评测题', 'eval.task_updated': '修改评测题', 'eval.task_retired': '停用评测题',
  'eval.run_created': '新建评测', 'eval.run_started': '开始评测', 'eval.run_cancelled': '取消评测',
  'eval.replay_run_created': '新建回放评测', 'eval.replay_run_started': '开始回放评测', 'eval.replay_run_cancelled': '取消回放评测', 'eval_outcome_mining.imported': '从历史任务导入评测题',

  // 任务、检视与合入
  'task.create': '创建任务', 'task.retry': '重试任务', 'task.cancel': '取消任务', 'task.pause': '暂停任务', 'task.adopt-config': '让任务改用当前配置',
  'task.priority': '调整任务优先级', 'task.contract': '修改任务约定', 'task.instructions': '补充任务说明', 'task.steering': '运行中指导', 'task.steering.ack': '执行角色确认运行中指导',
  'task.relate': '关联任务', 'task.request': '提交任务请求', 'task.merge.authorized': '授权合入', 'task.grant_writes': '授予任务写入权限', 'task.respond_decision': '回复任务的待决定事项',
  'task.wakeup.schedule': '安排任务定时唤醒', 'task.wakeup.cancel': '取消任务定时唤醒', 'task.subscription.cancel': '取消任务的事件订阅', 'task.event_subscribed': '任务订阅事件',
  'task.event_woken': '事件唤醒任务', 'task.event_delivery_deferred': '推迟把事件交给任务', 'task.background_command': '任务启动后台命令',
  'personal_job.assigned': '指派个人任务', 'personal_job.claim': '开始个人任务', 'personal_job.complete': '完成个人任务', 'personal_job.fail': '个人任务失败', 'personal_job.cancel': '取消个人任务', 'personal_job.progress': '更新个人任务进度',
  'dispatch.retry': '重新分派事件', 'dispatch.skip': '跳过事件分派', 'dispatch.retry_report': '生成事件分派重试报告', 'dispatch.poison_skipped': '跳过反复失败的事件',
  'dispatch.backlog.alert': '事件分派积压提醒', 'dispatch.backlog.recovered': '事件分派积压已恢复',
  'git.push': '推送代码分支', 'github.write.sent': '写入 GitHub', 'github.write.failed': '写入 GitHub 失败', 'github.write.refused': '拦下一次 GitHub 写入', 'github.write.unknown': '写入 GitHub，结果待确认',
  'action.authorized': '允许一次受控操作', 'action.blocked': '拦下一次受控操作',
  'actions.rerun': '重新运行 GitHub Actions', 'actions.workflow_dispatch': '手动触发 GitHub Actions 工作流',
  'actions_schedule_guard.updated': '修改定时 Actions 兜底设置', 'actions_schedule_guard.dispatched': '补触发迟到的定时 Actions', 'actions_schedule_guard.late_cancelled': '取消迟到的重复定时运行', 'actions_schedule_guard.late_preserved': '保留迟到的定时运行',
  'review.human_dismiss_override': '人工撤销 Bot 的检视结论', 'review.assignees.applied': '设置负责人', 'review.assignees.failed': '设置负责人失败', 'review.assignees.skipped': '跳过设置负责人',
  'review.remove_labels.applied': '移除标签', 'review.remove_labels.failed': '移除标签失败', 'review.remove_labels.skipped': '跳过移除标签',
  'review.pruning.inspected': '巡检检视意见质量', 'review.pruning.cluster_confirmed': '确认一类无效检视意见', 'review.pruning.cluster_dismissed': '排除一类疑似无效检视意见', 'review.pruning.settings_updated': '修改检视意见巡检设置',
  'review_learning.created': '新增检视经验', 'review_learning.candidate_created': '提出检视经验候选', 'review_learning.confirmed': '确认检视经验', 'review_learning.edited': '修改检视经验', 'review_learning.disabled': '停用检视经验',
  'review_learning.deleted': '删除检视经验', 'review_learning.receipt_posted': '回复检视经验处理结果', 'review_learning.receipt_failed': '回复检视经验处理结果失败', 'review_learning.redline_blocked': '检视经验触及红线，未采用',
  'bot_pr.branch_deleted': '删除已结束 PR 的分支', 'bot_pr.branch_already_deleted': '已结束 PR 的分支早已删除', 'bot_pr.branch_cleanup_skipped': '跳过清理 PR 分支', 'bot_pr.branch_cleanup_blocked': '无法清理 PR 分支',
  'bot_pr.branch_cleanup_deferred': '推迟清理 PR 分支', 'bot_pr.branch_cleanup_cancelled': '取消清理 PR 分支', 'bot_pr.branch_cleanup_backfilled': '补登记待清理的 PR 分支',
  'repository.merge_queue.updated': '修改平台合并队列配置', 'repository.merge_queue.paused': '暂停平台合并队列', 'repository.merge_queue.resumed': '恢复平台合并队列', 'repository.merge_queue.reordered': '调整合并队列顺序',
  'merge_queue.enqueued': '加入平台合并队列', 'merge_queue.comment_enqueued': '通过评论加入平台合并队列', 'merge_queue.comment_denied': '拒绝评论里的入队请求', 'merge_queue.bot_repair_reenqueued': 'Bot 修复后重新加入合并队列',
  'merge_queue.removed': '移出平台合并队列', 'merge_queue.cancelled': '取消合并队列中的 PR', 'merge_queue.merged': '平台合并队列完成合入', 'merge_queue.paused_tree_mismatch': '合入内容与验证不一致，暂停合并队列',
  'release.save_draft': '保存发版草稿', 'release.confirm': '确认发版本', 'release.publish': '发布版本', 'release.observe': '查看发版进度', 'release.rerun': '重新运行发版检查', 'release.resume': '继续发版本',

  // 自动化、计划与看护
  'automation_rule.created': '新增自动化规则', 'automation_rule.updated': '修改自动化规则', 'automation_rule.reordered': '调整自动化规则顺序', 'rule_suggestion.adopted': '采纳自动化规则建议', 'rule_suggestion.dismissed': '忽略自动化规则建议',
  'event_trigger.created': '新增事件触发规则', 'event_trigger.updated': '修改事件触发规则', 'event_trigger.pause': '暂停事件触发规则', 'event_trigger.resume': '恢复事件触发规则', 'event_trigger.delete': '删除事件触发规则',
  'event_trigger.fired': '事件触发规则创建任务', 'event_trigger.dispatched_ai': '事件触发规则交给 Manager 处理', 'event_trigger.script_done': '事件触发脚本处理完成', 'event_trigger.script_escalated': '事件触发脚本转交任务处理',
  'event_trigger.script_failed_fallback': '事件触发脚本失败，改由任务处理', 'event_trigger.script_circuit_open': '事件触发脚本反复失败，已停用', 'event_trigger.script_auto_healed': '自动修复事件触发脚本',
  'event_trigger.script_proposed': '提出事件触发脚本修改建议', 'event_trigger.script_proposal_applied': '采纳事件触发脚本修改建议', 'event_trigger.script_rolled_back': '回退事件触发脚本',
  'caretaking.settings.updated': '修改项目看护设置', 'caretaking.goal.created': '新增项目目标', 'caretaking.goal.updated': '修改项目目标', 'caretaking.goal.deleted': '删除项目目标', 'caretaking.goal.status_changed': '修改项目目标状态',
  'caretaking.goal.link_link': '把事项关联到项目目标', 'caretaking.goal.link_pin': '在项目目标里置顶事项', 'caretaking.goal.link_exclude': '从项目目标排除事项', 'caretaking.goal.link_remove': '取消事项与项目目标的关联',
  'caretaking.finding.open': '重新打开看护发现', 'caretaking.finding.dismissed': '忽略看护发现', 'caretaking.finding.snoozed': '稍后处理看护发现',
  'delivery_weekly_report.settings_updated': '修改交付周报设置', 'delivery_weekly_report.send_now': '立即发送交付周报', 'delivery_weekly_report.run.queued': '交付周报等待发送', 'delivery_weekly_report.run.sent': '发送交付周报',
  'delivery_weekly_report.run.failed': '发送交付周报失败', 'delivery_weekly_report.run.blocked': '交付周报无法发送', 'delivery_weekly_report.run.empty_data': '交付周报没有数据，未发送',
  'pr_metrics.settings.updated': '修改 PR 指标设置', 'pr_metrics.backfill.queued': '补算历史 PR 指标',

  // 项目电脑、密钥、工具与主机
  'environment.start': '启动项目电脑', 'environment.stop': '停止项目电脑', 'environment.reset': '重置项目电脑', 'environment.delete': '删除项目电脑', 'environment.configure': '修改项目电脑配置', 'environment.build_cancelled': '取消构建项目电脑镜像',
  'environment.cli_config_written': '写入项目电脑的 CLI 配置', 'environment.cli_config_deleted': '删除项目电脑的 CLI 配置',
  'notes.written': '保存项目笔记', 'notes.deleted': '删除项目笔记',
  'project_secret.read': '读取项目密钥', 'project_secret.env': '在命令中使用项目密钥', 'project_secret.get.denied': '拒绝读取项目密钥', 'project_secret.env.denied': '拒绝在命令中使用项目密钥', 'project_secret.add.denied': '拒绝新增项目密钥',
  'project_secret_env.created': '新增密钥环境', 'project_secret_env.updated': '修改密钥环境', 'project_secret_env.deleted': '删除密钥环境', 'project_secret_env.variable_created': '新增密钥变量', 'project_secret_env.variables_added': '批量新增密钥变量',
  'project_secret_env.variable_updated': '修改密钥变量', 'project_secret_env.secret_rotated': '更换密钥内容', 'project_secret_env.variable_deleted': '删除密钥变量',
  'project_tools.published': '发布项目工具', 'project_tools.rolled_back': '回退项目工具', 'project_tools.cleared': '清空项目工具',
  'agent_tools.installed': '安装 Agent 工具', 'agent_tools.auto_installed': '自动安装 Agent 工具', 'agent_tools.upgraded': '升级 Agent 工具', 'agent_tools.removed': '移除 Agent 工具', 'agent_tools.pruned': '清理旧版 Agent 工具',
  'ssh_target.created': '新增 SSH 主机', 'ssh_target.updated': '修改 SSH 主机', 'ssh_target.deleted': '删除 SSH 主机', 'ssh_target.bound': '把 SSH 主机绑定到项目', 'ssh_target.unbound': '解除 SSH 主机与项目的绑定',
  'ssh_target.key_draft.created': '生成 SSH 密钥', 'ssh_target.key_rotated': '更换 SSH 密钥', 'ssh_target.probe.ok': '读取 SSH 主机指纹', 'ssh_target.test.ok': '测试 SSH 主机连接成功', 'ssh_target.test.verified': '测试 SSH 主机连接成功', 'ssh_target.test.probed': '测试时读取 SSH 主机指纹',
  'ssh_target.sign.ok': '使用 SSH 主机密钥登录', 'ssh_target.sign.denied': '拒绝使用 SSH 主机密钥', 'ssh_target.check.denied': '拒绝访问 SSH 主机', 'ssh_target.tunnel.opened': '连接 SSH 主机',
  'ssh_target.tunnel.denied': '拒绝连接 SSH 主机', 'ssh_target.tunnel.limited': 'SSH 连接数已达上限', 'ssh_target.tunnel.unavailable': 'SSH 主机暂不可用', 'ssh_target.tunnel.failed': '连接 SSH 主机失败',
  'cluster.node.created': '新增计算节点', 'cluster.node.updated': '修改计算节点', 'cluster.node.token_issued': '签发计算节点配对令牌', 'cluster.node.paired': '计算节点完成配对', 'cluster.node.draining': '开始腾空计算节点', 'cluster.node.undrained': '停止腾空计算节点', 'cluster.node.revoked': '吊销计算节点',
  'assistant_computers.home_cleared': '清空助手电脑的个人目录', 'sync.token.issued': '签发文件同步令牌', 'sync.token.revoked': '吊销文件同步令牌',
  'storage.retention.updated': '修改数据保留时间', 'storage.scan_schedule.updated': '修改磁盘扫描计划', 'storage.reclaim.started': '开始回收存储空间', 'storage.precompiled_images_pruned': '清理预编译镜像',

  // 模型与订阅
  'model.created': '新增模型', 'model.updated': '修改模型', 'model.deleted': '删除模型', 'model.key_revoked': '吊销模型密钥', 'model.tested': '测试模型', 'model.upstream_listed': '读取供应商的模型列表',
  'model.provider_created': '新增模型供应商', 'model.provider_updated': '修改模型供应商', 'model.provider_key_revoked': '吊销模型供应商密钥',
  'model.sharing_updated': '修改模型共享', 'model.sharing_all_projects': '把模型共享给所有项目', 'model.sharing_migrated': '升级模型共享设置',
  'cli_subscription.created': '新增 CLI 订阅账号', 'cli_subscription.updated': '修改 CLI 订阅账号', 'cli_subscription.reauthenticated': '重新登录 CLI 订阅账号', 'cli_subscription.deleted': '删除 CLI 订阅账号',

  // 管理助手、知识与记忆
  'management.succeeded': '管理助手操作成功', 'management.failed': '管理助手操作失败', 'management.rejected': '管理助手操作被拒绝', 'management.cancelled': '管理助手操作已取消', 'management.expired': '管理助手操作已过期', 'management.unknown': '管理助手操作结果待确认',
  'management.conversation.delete': '删除助手会话', 'management.conversation.purge_failed': '清理已删除的助手会话失败',
  'knowledge.file.saved': '保存项目知识文件', 'knowledge.file.deleted': '删除项目知识文件', 'knowledge.file.moved': '移动项目知识文件', 'knowledge.file.restored': '恢复项目知识文件',
  'knowledge.directory.created': '新建项目知识目录', 'knowledge.directory.deleted': '删除项目知识目录',
  'memory.updated': '修改项目记忆', 'memory.document': '整理项目记忆', 'memory.review': '检视项目记忆', 'memory.read': '读取项目记忆', 'memory.migrated': '迁移项目记忆',
  'memory.consolidation.project.updated': '修改项目记忆的整理设置', 'memory.consolidation.group_assistant.updated': '修改群助手记忆的整理设置', 'memory.consolidation.personal_assistant.updated': '修改个人助手记忆的整理设置',
  'memory.consolidation.settings.updated': '修改夜间记忆整理设置', 'memory.consolidation.model_cleared': '清除夜间记忆整理的模型', 'assistant.memory.saved': '保存助手记忆', 'assistant.memory.deleted': '删除助手记忆',

  // 飞书与个人代理
  'channel.connector.updated': '修改飞书应用连接', 'channel.connector.scope_updated': '修改飞书应用的使用范围', 'channel.connector.bot_detected': '识别飞书机器人', 'channel.connector.deleted': '删除飞书应用连接',
  'channel.destination.registered': '登记飞书群为通知目标', 'channel.card.received': '收到飞书卡片操作', 'channel.service_turn.stopped': '停止飞书助手的回复',
  'channel.employee.configured': '配置飞书数字员工', 'channel.employee.disabled': '停用飞书数字员工',
  'channel.service_binding.configured': '配置飞书群助手', 'channel.service_binding.disabled': '停用飞书群助手', 'channel.service_binding.transferred': '转交飞书群助手', 'channel.service_binding.model_cleared': '清除飞书群助手的模型',
  'channel.service_binding.assistant_migrated': '升级飞书群助手设置', 'channel.service_binding.actions_write_migrated': '升级飞书群助手的 Actions 权限', 'channel.service_binding.level_migrated': '升级飞书群助手的写入档位', 'channel.service_binding.native_retired': '升级飞书群助手的执行后端',
  'channel.schedule.created': '新增飞书群定时任务', 'channel.schedule.updated': '修改飞书群定时任务', 'channel.schedule.paused': '暂停飞书群定时任务', 'channel.schedule.resumed': '恢复飞书群定时任务', 'channel.schedule.deleted': '删除飞书群定时任务', 'channel.schedule.migrated': '迁移飞书群定时任务',
  'channel.event_subscription.created': '新增飞书事件通知', 'channel.event_subscription.updated': '修改飞书事件通知', 'channel.event_subscription.paused': '暂停飞书事件通知', 'channel.event_subscription.resumed': '恢复飞书事件通知', 'channel.event_subscription.deleted': '删除飞书事件通知',
  'channel.event_subscription.migrated': '迁移飞书事件通知', 'channel.event_subscription.script_proposal_applied': '采纳飞书事件筛选脚本建议', 'channel.event_subscription.script_proposal_dismissed': '忽略飞书事件筛选脚本建议',
  'channel.group_failure_alert.queued': '向负责人发送群助手故障提醒', 'channel.group_failure_alert.skipped': '跳过群助手故障提醒', 'channel.group_failure_alert.failed': '发送群助手故障提醒失败',
  'channel.history.resync': '重新同步飞书聊天记录', 'channel.history.cleaned': '清理飞书聊天记录', 'channel.history_cleanup_failed': '清理飞书聊天记录失败', 'channel.retention.updated': '修改飞书聊天记录保留时间',
  'personal_delegate.created': '新增个人代理', 'personal_delegate.updated': '修改个人代理', 'personal_delegate.deleted': '删除个人代理', 'personal_delegate.test_run_queued': '试运行个人代理', 'personal_delegate.script_circuit_open': '个人代理脚本反复失败，已停用',
  'personal_github_delegation.authorized': '授权以个人身份操作 GitHub', 'personal_github_delegation.enabled': '开启个人 GitHub 授权', 'personal_github_delegation.revoked': '收回个人 GitHub 授权',
  'personal_github_permission.updated': '修改个人 GitHub 权限', 'personal_github_permission.inherited': '恢复默认的个人 GitHub 权限',
  'personal_github.review_submitted': '以个人身份提交检视', 'personal_github.labels_added': '以个人身份添加标签', 'personal_github.label_removed': '以个人身份移除标签',
  'personal_github.pr_enqueued': '以个人身份把 PR 加入合并队列', 'personal_github.pr_enqueued_platform': '以个人身份把 PR 加入平台合并队列', 'personal_github.pr_merged': '以个人身份合入 PR', 'personal.pr.merged': '在飞书确认合入 PR',

  // 看板与平台运行
  'repository.board.updated': '修改看板设置', 'repository.board.config_updated': '修改看板配置', 'repository.board.collect_requested': '手动采集看板数据', 'repository.board.data_saved': '保存看板数据', 'repository.board.data_deleted': '删除看板数据',
  'repository.board.extension_created': '新增看板扩展页', 'repository.board.extension_updated': '修改看板扩展页', 'repository.board.extension_deleted': '删除看板扩展页', 'repository.board.extension_dry_run_requested': '试运行看板扩展页',
  'repository.board.extension_publish_requested': '发布看板扩展页', 'repository.board.extension_preview_applied': '应用看板扩展页预览',
  'repository.board.oidc_rule_created': '新增看板上传规则', 'repository.board.oidc_rule_updated': '修改看板上传规则', 'repository.board.oidc_rule_deleted': '删除看板上传规则', 'repository.board.oidc_uploaded': '从 GitHub Actions 上传看板数据',
  'repository.board.script_saved': '保存看板脚本', 'repository.board.script_deleted': '删除看板脚本', 'repository.board.scripts_batch_applied': '批量更新看板脚本',
  'repository.board.task_data_rule_created': '新增任务写入看板的规则', 'repository.board.task_data_rule_updated': '修改任务写入看板的规则', 'repository.board.task_data_rule_deleted': '删除任务写入看板的规则',
  'repository.board.task_data_written': '任务写入看板数据', 'repository.board.task_data_rejected': '拒绝任务写入看板数据',
  'repository.board.report_cycle_started': '开始新的看板报告周期', 'repository.board.report_draft_synced': '同步看板报告草稿', 'repository.board.report_period_saved': '保存看板报告', 'repository.board.report_period_sealed': '归档看板报告',
  'repository.board.report_period_rolled_over': '看板报告进入下一周期', 'repository.board.report_period_deleted': '删除看板报告', 'repository.board.report_roadmap_updated': '修改看板路线图', 'repository.board.report_asset_uploaded': '上传看板报告附件',
  'public_board.origin_updated': '修改公开看板地址', 'public_board.origin_cleared': '清除公开看板地址', 'public_board.report_schedule.updated': '修改看板报告计划',
  'platform_alert.push.enabled': '开启平台告警推送', 'platform_alert.push.disabled': '关闭平台告警推送',
  'runtime.memory.high_water.alert': '内存占用过高提醒', 'runtime.memory.high_water.recovered': '内存占用已恢复', 'runtime.memory.leak.alert': '内存持续增长提醒', 'runtime.memory.leak.recovered': '内存增长已恢复',
  'runtime.webhook_inbox.alert': 'Webhook 积压提醒', 'runtime.webhook_inbox.recovered': 'Webhook 积压已恢复', 'runtime.issue_progress.alert': '进度评论积压提醒', 'runtime.issue_progress.recovered': '进度评论积压已恢复',
  'runtime.stall.alert': '服务卡顿提醒', 'runtime.stall.recovered': '服务卡顿已恢复', 'runtime.slow_sql.alert': '慢查询提醒', 'runtime.slow_sql.recovered': '慢查询已恢复',
  'feedback.triaged': '处理角色意见', 'feedback.deleted': '删除角色意见', 'feedback.settings.updated': '修改角色意见箱设置'
};
// Actions that end with what went wrong: the name says which step failed, the code under 技术信息 says why.
const auditActionPrefixes = { 'ssh_target.test.': '测试 SSH 主机连接未通过', 'ssh_target.probe.': '读取 SSH 主机指纹失败' };
// For a row an older version wrote, whose action this console no longer knows.
const auditActionGroups = { repository: '项目', policy: '项目设置', settings: '设置', rules: '规则文件', roles: '角色配置', assignments: '任务分工',
  dispatch: '事件分派', delegation: '委派授权', task: '任务', release: '发版本', management: '管理助手', knowledge: '项目知识', memory: '项目记忆',
  model: '模型', manager: '管理者配置', project: '项目', action: '受控操作', environment: '项目电脑', github: 'GitHub', board: '看板',
  channel: '飞书', external: '外部执行', service_role: '服务角色', business: '计划任务', occurrence: '计划任务',
  rsi_console: 'RSI 控制台', skill_candidate: '技能候选', merge_queue: '合并队列' };
function auditActionName(action) {
  if (Object.hasOwn(auditActionNames, action)) return auditActionNames[action];
  const prefix = Object.keys(auditActionPrefixes).find(key => String(action).startsWith(key));
  if (prefix) return auditActionPrefixes[prefix];
  const group = String(action).split('.')[0];
  return Object.hasOwn(auditActionGroups, group) ? `${auditActionGroups[group]} · 其他操作` : '其他操作';
}
// Rows the platform, a role or an integration wrote carry its name instead of an account id.
const auditSystemActors = ['system', 'framework', 'migration'];
function auditActorName(row, names) {
  const id = String(row.user_id ?? '');
  if (id === me.id) return '你';
  const at = id.indexOf(':'), kind = at < 0 ? id : id.slice(0, at), rest = at < 0 ? '' : id.slice(at + 1);
  if (auditSystemActors.includes(kind)) return '系统';
  if (rest) {
    if (kind === 'role') return `角色 ${rest}`;
    if (kind === 'github') return `GitHub 用户 ${rest}`;
    const automated = { task: '任务中的角色', service: '自动化规则', script: '自动化脚本', oidc: 'GitHub Actions', node: '计算节点', feishu: '飞书用户', management: '管理助手' };
    if (Object.hasOwn(automated, kind)) return automated[kind];
  }
  // A project administrator cannot read account names; the id is under 技术信息 instead of in the sentence.
  return names.get(id) || '其他成员';
}
