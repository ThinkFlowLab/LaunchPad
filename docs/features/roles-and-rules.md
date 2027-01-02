# 角色配置、规则、能力上限与自动合并

launchpad 把单个仓库的行为集中收敛在控制台的项目配置里（不再读取历史 `.bot/` 目录）。本文说明如何通过能力上限、自动合并策略、Manager 流程、角色池、标签、机器配置与仓库 Skill 定制 bot 行为。

## 1. 项目能力上限（最高写闸门）

在「项目设置 → 基本与自动化」（`#/projects/<id>/basic`）统一设置项目的能力上限（`capability_ceiling`）、自动合并策略、直接写分支开关与分支/标签（事件监听开关与确定性规则统一收敛在「项目设置 → 自动化规则」`#/projects/<id>/automation`，旧地址 `#/projects/<id>/triggers` 兼容跳转）；能力上限与自动合并策略均以从左到右递进的紧凑**分段控件（Segmented Control）**呈现，每档配有递增自动化意象图标与鼠标悬浮/聚焦工作模式说明气泡，并在下方以静音说明文字展示当前选中档位。能力上限是全项目唯一的最高写边界，任何提示词、角色配置或群绑定都不能越过它。能力上限、角色、飞书群和管理助手共用同一条 GitHub 写入阶梯，每档包含上一档：

| 档位 | 适用场景 | 允许的 GitHub 写入 |
| --- | --- | --- |
| `read` 只读 | 仅在控制台和飞书问答、拉分支跑测试诊断 | 无 |
| `comment` 可评论 | 在 Issue/PR 上评论、发检视 | Issue 和 PR 评论，PR 检视、行内评论及回复 |
| `issue` 可提 Issue（新项目默认） | 自动检视并打标签、在 Issue 检视中一段式去重删旧标签与无覆盖指派负责人、按要求或明确规则指派负责人、排查并提报 Actions 失败 | 再加新建 Issue，改 Issue/PR 的标题、正文和开关状态（不含改 PR 目标分支），标签、指派、里程碑、锁定、请求检视人，重跑 Actions |
| `develop` 可开 PR | 改代码、推送 `bot/*` 分支并创建/更新 PR | 再加开 PR、改 PR 目标分支、更新 PR 分支、撤销检视，触发和取消 Actions 工作流 |
| `merge` 可合并 | 按自动合并策略合并 PR | 再加合并 PR；打开「允许直接写分支」时，项目角色还可以直接写文件、Git 对象和分支 |

每次 `github_write` 按路由判档：调用方的档位（角色、群、管理助手或事件触发规则声明的 `github_write_tier`）和项目能力上限都要到这一档才放行，运行期严格按 `min(项目能力上限, 规则/任务 github_write_tier)` 实时封顶（历史仅声明 `writes: ["github"]` 的规则不再隐式继承 `manager` 角色的 `merge` 路由，默认收敛至 `issue` 档位）。飞书群和助手自己从不开 PR、改 PR 目标分支、更新 PR 分支、撤销检视或直接写分支，改代码一律派任务给项目团队；它们的档位也双重封顶派出的任务与保存的事件触发规则：派检视任务要 `comment`，重跑 Actions 要 `issue`，写代码开 PR 要 `develop`。

从旧的三档升级时，已保存的 `comment` 改为 `issue`、`develop` 改为 `merge`；受信组织的默认上限同样迁移。`develop` → `merge` 能写的内容不变。`comment` → `issue` 有意收紧了几项：开 PR、改 PR 目标分支、更新 PR 分支、撤销检视，以及触发和取消 Actions 工作流都要「可开 PR」；Actions 失败处理（重跑与提报 Issue）要「可提 Issue」，所以这类项目照常处理。

调低能力上限不会取消正在运行的任务。任务已获授权、但因能力上限或来源（派任务的角色、群）档位不够而发不出的检视、Actions 重跑或开 PR，会停在「等待权限」，任务卡片写明缺哪一档；调回上限或档位后任务自动续上，不用手动重试。等过权限的检视续发前，PR 或 Issue 已关闭则取消；PR 有了新提交则不发布旧检视，任务按新提交重新检视后再发布。

调整能力上限、自动合并策略、直接写分支开关，以及角色或群的 GitHub 写入档位时，审计记下改前改后的值（例如 `github_write read -> issue`）；项目的「操作记录（审计）」用中文动作名列出这些改动，并写明是谁做的：平台自己的动作显示「系统」，角色、任务和外部接入显示各自的名称，看不到账号名的人显示「其他成员」。记录默认不含平台例行的后台动作，点「显示例行后台动作」可一并查看。

同一项目策略接口还提供单 Issue 连续部分交付 PR 上限 `max_partial_prs`（默认 3，合法 1–10），可由项目管理员通过 `PATCH /api/repositories/:id/policy` 或管理命令 `project.update` 调整并审计 `policy.max_partial_prs`；达到上限后自动续接停止并转 `bot-needs-human`，详见 [GitHub 自动化](github-automation.md) 第 2 节。

## 2. 项目自动合并策略

在「项目设置 → 基本与自动化」的「能力与交付权限」卡片设置 `auto_merge_policy`，控制 Agent（包括 Manager、工作角色、管理助手与群聊助手）经 `github_write` 合并 PR 或直接写默认分支的权限：

| 档位 | 行为 |
| --- | --- |
| `disallow`（默认） | 任何 PR 都不自行合并；仅当有写权限的维护者在 GitHub 评论、飞书或控制台对话中明确要求合并某条 PR，且控制面核实请求来源后才执行。 |
| `non_bot_only` | bot 自己开的 PR 仍须维护者明确要求；他人 PR 满足仓库规则时可自动合并。 |
| `allow_all` | 包括 bot PR 在内，满足仓库规则时均可自动合并。 |

- 目标分支启用 Merge Queue 时，合并操作自动转为入队（`enqueuePullRequest`）；无法确认是否要求队列时拒绝直合。
- 修改 `.github/workflows/` 的 PR 受安全边界保护：**即使在 `allow_all` 策略下，`github_write` 也永不合并或入队此类 PR**（无法核实 PR 文件列表时按失败关闭拒绝），必须由人类维护者在 GitHub 检视合并。
- 合并需要执行者的档位和项目能力上限都到 `merge`。
- 项目的审批策略保存为 `enforced` 时，合入和入队还要通过审批检查：PR 当前 head 尚未评估、评估失败或审批未满足时，`github_write` 返回 `approval_gate_blocked`，与这里的档位无关（见第 7 节）。
- 平台不替代仓库的分支保护和必需检查；若完全不希望 Agent 合并，把能力上限设为 `develop` 或更低。

### 新手示例：同一条 bot PR 的三档结局

虚构仓库 `example/widgets` 的项目能力上限与 Manager 档位都是 `merge`。机器人从 `bot/issue-42` 开出 PR #57：检查全绿、无冲突、无未解决评审意见，仓库规则不额外要求人工批准。同一条 #57 的结局如下：

| 策略 | 谁最终合并 | 何时合并 | 何时必须人工介入 |
| --- | --- | --- | --- |
| `disallow` | 维护者本人，或维护者明确要求后由机器人执行 | 维护者在 GitHub 直接合并；或维护者在评论/评审中明确要求、控制面核实请求来源后由机器人合并 | 机器人不能自行发起合并；没有维护者的明确请求就始终要人工 |
| `non_bot_only` | 这条 bot PR 与 `disallow` 相同；他人 PR 可由机器人按仓库规则合并 | 这条 bot PR 与 `disallow` 相同；他人 PR 在仓库规则满足时自行合并 | 这条 bot PR 与 `disallow` 相同；他人 PR 只在仓库规则要求人工操作时 |
| `allow_all` | 机器人（维护者也可随时直接合并） | 机器人经 `github_write` 合并；仓库规则（分支保护、必需检查、评审、标签与规则集）满足后执行，目标分支要求 Merge Queue 时改为入队 | 仓库规则要求人工批准、PR 触及 `.github/workflows/`、无法核实 PR 文件列表或无法确认是否要求队列时 |

- `disallow` 与 `non_bot_only` 对这条 bot PR 完全一样，两档的差别只在**他人开的 PR**。
- 谁来合并还取决于执行者档位与项目能力上限是否都到 `merge`；不足时三档都不会让机器人合并。
- **红线**：修改 `.github/workflows/` 的 PR 即使在 `allow_all` 下也永不自动合并或入队，必须由人类维护者在 GitHub 检视合并；无法核实 PR 文件列表时同样失败关闭拒绝。

### 允许直接写分支

同卡片中的「允许直接写分支」设置 `direct_branch_writes`（默认关闭）：打开后，`merge` 档的项目角色（默认是 Manager）可以经 `github_write` 不走 PR 直接写文件（`PUT`/`DELETE /contents`）、建 Git 对象（`POST /git/*`）、改分支引用（`PATCH`/`DELETE /git/refs`）或 `POST /merges`；写默认分支仍按上方自动合并策略。关闭时这些写入一律以 `direct_branch_writes_disabled` 拒绝。任务经控制面推送的 `bot/*` 分支（`push_bot_branch`）和开 PR 不算直接写，不受此开关影响；飞书群和助手无论开关如何都不能直接写分支。
- 人类用户在控制台界面发起的合并（`POST /api/tasks/:id/merge`）走独立校验流程，不受自动合并策略限制。

## 3. 自动化规则与 AI 分派策略

在「项目设置 → 自动化规则」（`#/projects/<id>/automation`，旧地址 `basic?tab=events`、`roles?tab=manager`、`schedules?tab=events`、`schedules?tab=guard`、`triggers` 均自动平滑重定向）统一管理项目外部事件自动化规则、离线建议、确定性脚本、事件来源开关、内置「Actions 兜底」与底部的兜底 AI 分派策略提示词（最近分派记录位于项目「运行状态」`#/projects/<id>/activity`）。**去双 Manager 心智收口与职责边界彻底解耦**：调度层统一称为 **「自动化规则与 AI 分派」**，仅在收到 GitHub Webhook、Actions 失败或定时事件时决定忽略、脚本执行、直建任务或交由 AI 分派决定下一步与自动开发依据（`project_rule`）；单个复杂任务启动后如何编排 `Dev` / `Reviewer` / `Test` / `UX` 与推进验收，由「AI 团队 → 角色池 → Manager」页的「任务内编排提示词」唯一负责，彻底消除“双 Manager”撞名：

- **内置六大场景提示词**：未自定义的仓库默认使用 [`docs/prompts/manager-dispatch.md`](../prompts/manager-dispatch.md)，覆盖六大场景：① 代码仓问答与调研、② Issue/PR 日常管理、③ Issue/PR 检视、④ 特性开发与缺陷修复、⑤ 分支/PR 自主测试、⑥ CI 失败与定时主动发现。每章配有可视化 Mermaid 流程图与边界准则。
- **可视化阅读与对话改流程**：提示词卡片默认展示排版与流程图阅读视图，可切换「编辑源码」直接编辑，也可点击「在管理助手中用对话改流程」——助手会先讲清变更背景，存在多种可行方案时给出推荐方案、备选与各自优缺点并展示修改前后两张流程图，经你确认后再写回。
- **统一 `runTeam` 任务引擎与白名单扁平单角色路由**：旧单 Agent 流程已彻底退役，所有项目任务统一进入 `runTeam` 引擎：
  - **白名单单职责任务直跑目标角色**：对于三类明确的单职责任务——① PR/Issue 检视任务（路由至 `reviewer`）、② 确定性脚本失败兜底任务（路由至规则配置的 `dev` 或指定角色）、③ 无 PR 代码交付诉求的单步归因/测试分析任务（路由至 `dev` 或 `test`）——引擎自动在 `runTeam` 内将执行者扁平路由至目标角色直跑，避免额外引入一层 Manager 转包，同时 100% 保留原有写入授权封顶、交付校验与独立 QA 门禁；
  - **复杂代码开发任务保持团队编排**：凡涉及 `pull_request` 代码写入、需要产出可合入 PR（`reviewable_pull_request`）、开发类任务（`develop` / `development`）或跨角色协作的复杂任务，始终启用唯一任务内编排角色 `Manager` 按需委派 `dev`、`reviewer`、`test` 或 `ux` 并提名最新成果交给独立 QA（涉及前端/桌面端用户可见 UI 改动或附带 UI 截图的交付不可按琐碎改动跳过，须安排独立 `ux` 或 `reviewer` 复核截图来源真实性与原图视觉质量；只改文案、注释或文档的小改动可跳过观察者并在 `checks_note` 说明，详见 [GitHub 自动化](github-automation.md#开发过程与状态反馈)）。平台没有检视阶段门禁，不再提供硬性项目策略 `test_command` 配置，由 Agent 按仓库规范自行执行验证并在交付说明中汇报，控制面强制执行的只有确定性安全/冲突预检和独立 QA 门禁（覆盖漏测、低级错误、凭据/数据安全，以及 UI 视觉证据真实性与严重视觉崩坏阻断）。
- **统一自动化规则引擎、常设规则投影与 0 LLM 离线规则建议**：
  - 原 `standing_rules`（常设规则）、`project_event_triggers`（项目事件触发器）与项目策略开关（`review_issues`、`review_pull_requests`、`review_pr_updates`、`review_issue_updates`、`review_pr_discussion`、`actions_failures_enabled`）已收编进**统一项目自动化规则引擎**，按显式优先级（`priority` 升序）单次匹配去重并支持四大出口（`ignore` / `script` / `task` / `dispatch_ai`）；6 条预置内置规则（`issue-opened`、`pull-request-opened`、`pull-request-push`、`issue-update`、`pull-request-update`、`actions-run-failed`）与存量策略开关双向投影同步（内置规则可启停、不可删除），旧 `policies` / `standing_rules` / `event_triggers` 读写接口继续保持平滑兼容。新建类常设规则永不直接触发开发。
  - **下线外部不可信回合实时 `register_rule`**：事件分派 AI 不再持有实时创建规则的工具，所有规则的创建、修改与权限授予 100% 经由人类授权管理入口（控制台「自动化规则」页、管理助手、授权飞书群助手或 Agent API）完成并强制执行双重封顶校验。
  - **0 LLM 离线规则建议卡片**：后台纯 SQL 作业自动分析近 14 天（不足 14 天留存时按实际 `trajectory_days` 窗口计算并显式标注 `window_days`）历史非开发 AI 分派决策，当同模式命中 ≥ 10 次且决策一致性 ≥ 98% 时生成「待采纳规则建议」（附历史命中次数/窗口、样本事件链接/ID、一致性指标、预计节省 AI 次数、候选规则草案与建议 `GithubPermissionGrant`）。在控制台「自动化规则」页顶部可直接查看建议卡片并执行**一键采纳**（显式呈现并执行双重封顶校验：建议写档位必须同时 `<= 项目上限` 且 `<= 操作人自身 GitHub 写档位`，超限时自动禁用采纳并写明原因；经助手优化转正后自动标记已采纳防重复提交）、**驳回**（7 天冷却）或点击**「与管理助手讨论优化」**（带入 `suggestion_id` 打开管理助手继续微调条件/脚本/权限并干跑校验后通过 `rule_suggestion.adopt` 统一转正）；规则或策略变更时自动失效过期建议。
  - **按类最小权限分派（`task_type`）**：AI 分派在调用 `create_task` 时支持指定标准 `task_type`（`research`/`test` 默认 `none`、`review` 默认 `comment + review`、`triage`/`issue_ops` 默认 `issue`、`develop` 默认 `issue + pull_request`、`merge` 默认 `merge`），控制面自动映射最小默认 `GithubPermissionGrant`，仅允许在同类内保持或收窄权限，严禁跨类提权（如 `research` 请求 `pull_request` 或 `triage` 请求 `merge` 均会被拒绝）。

## 4. 项目角色池与默认配置

在「AI 团队 → 角色池」（点击「配置 Bot」「新增 Bot」或「全部角色与后端状态」，对应 `#/projects/<id>/roles`）配置项目协作角色（默认角色池为 `Manager`、`Developer`、`Tester`、`Reviewer`、`UX reviewer` 与 `Independent QA`；原独立 `Task Coordinator` 已退役，项目事件分派、任务内多角色编排与跨任务排期/依赖等待统一由 `Manager` 承担）：

- **跟随默认与自定义**：未修改过的项目自动跟随当前版本的推荐配置（默认推荐 `Pi` 后端）；`native` 后端已删除：升级时，自定义配置和任务里冻结的配置快照中选了 `native` 的角色一次性改为 `pi`（角色覆写的模型要求 `text_json` 输出时改为工具调用输出，模型不变），迁移数量写进控制面启动日志；一旦保存自定义修改即转为项目独立版本，随时可点击「恢复默认」回到跟随内置默认（历史版本保留可查）。升级前保存过 `coordinator` 的旧项目配置读取与重存时会自动平滑过滤，历史修订与任务详情快照保持只读可读。
- **单页表单编辑**：支持按角色配置名称、启停状态、职责说明、完整可编辑提示词（其中 `Manager` 角色页明确标注为「任务内编排提示词」，仅用于复杂多角色任务启动后的团队协作，与「项目设置 → 自动化规则」中的兜底 AI 分派策略提示词互不重复）、Agent 后端（`pi`、`claude_code`、`codex`、`antigravity_cli`、`icode`、`workswarm`；Manager 与 QA 固定使用 `pi`，表单只显示不提供选择）、角色覆写模型（所有平台模型统一经控制面透传网关调用，不做跨协议格式转换；各后端支持的模型协议为：`pi`、`icode` 支持 Chat Completions / Responses / Anthropic Messages，`codex` 仅支持 Responses，`claude_code` 仅支持 Anthropic Messages，`workswarm` 支持 Chat Completions / Anthropic Messages；所选模型协议与后端不匹配时在保存和启动阶段直接拒绝并返回 `harness_model_api_unsupported`；Claude Code 与 Codex 还支持切换模型来源为「项目电脑内自行配置（不注入模型配置）」，在「项目设置 → 模型」（`#/projects/<id>/model`）只写维护 `/workspace/home` 下的配置文件；`Antigravity CLI` 绑定「系统设置 → 共享模型 → CLI 订阅账号」中的订阅账号，并展示该账号的精简剩余额度/重置时间以及可选模型与思考强度档位）、直接勾选 Skill（附一键勾选推荐组合与内置版本升级提示）、预算（沿用默认限制 / 自定义轮次、输出 token 与累计用量上限）与逐项权限。Manager 与 QA 为必需角色，不可停用或删除。
- **Manager 与 QA 固定使用 Pi**：保存时为这两个角色选其他后端会被拒绝（`harness_role_unsupported`），检视、Actions 等入口也不能让它们换到其他后端运行；Dev、Test、Reviewer、UX 和自定义角色可选的后端不变。升级时，自定义配置、任务里冻结的配置快照和角色实例中这两个角色的其他后端一次性改为 `pi`（`migration:1337`，数量写进控制面启动日志）；原先固定的角色模型保留，Pi 不支持它的模型 API 时角色停在「等待配置」，需改选模型。
- **Process 后端已删除**：角色配置提交 `process` 返回 `unknown_role_harness`，后端列表和角色编辑器不再出现 Process。升级时，已保存配置、任务里冻结的配置快照和角色实例中的 `process` 一次性改为 `pi`（`migration:1338`，数量写进控制面启动日志），模型不变；原先要求 `text_json` 输出的角色改为工具调用输出，等待中的任务能继续运行。只有 Process 读取 `text_json`，现在保存 `text_json` 返回 `harness_structured_output_unsupported`。
- **通用容器 ACP 已删除**：保留的具名 ACP 后端为 `antigravity_cli`、`icode` 和 `workswarm`，后端列表包括 Pi、Claude Code、Codex、Antigravity CLI、iCode 和 WorkSwarm。角色配置提交 `container_acp` 返回 `unknown_role_harness`。升级时，已保存配置、任务里冻结的配置快照和角色实例中的 `container_acp`（以及更早的 `acp`）一次性改为 `pi`（`migration:1339`，数量写进控制面启动日志），模型不变，等待中的任务能继续运行。
- **Antigravity CLI**：Dev、Test、Reviewer、UX 和自定义角色可选（Manager 与 QA 固定使用 Pi），支持受信任基准分支与外部 PR / 未合入分支（外部 PR 严格不将检出目录加入 `trustedWorkspaces` 以维持 Restricted Mode，阻止加载不可信仓库 hooks/MCP）。CLI 二进制由「系统设置 → 工作电脑与工具 → Agent CLI 工具卷」统一安装管理，订阅账号在「系统设置 → 共享模型 → CLI 订阅账号」通过无头 OAuth 登录集中管理；真实凭据永不入容器，模型调用经控制面 UDS 白名单中转转发，平台工具走回环 HTTP MCP，并支持原生 `session/load` 会话续接与 `/opt/bot-skills` 只读 Skill 挂载。
- **WorkSwarm**：Dev、Test、Reviewer、UX 和自定义角色可选，使用项目电脑内的 WorkSwarm、AgentServer 与 Gateway。控制面启动自动安装或由超管在「系统设置 → 工作电脑与工具 → Agent CLI 工具卷」按 Agent 安装/升级/删除，角色后端列表实时显示版本、安装状态和未就绪原因。模型经控制面统一透传网关转发，任务工具走平台中转，后续会话从任务记录重建。平台不给 WorkSwarm 配置飞书等内置渠道。Gateway 自带调度器在该版本仍会启动，初始任务列表为空，创建接口可用且新建任务默认启用。见 [Agent CLI 工具卷与 WorkSwarm](deployment-and-operations.md#workswarm)。
- **iCode**：Dev、Test、Reviewer、UX 和自定义角色可选，在项目电脑中使用控制面统一透传模型网关与用量统计。控制面启动自动安装或由超管在「系统设置 → 工作电脑与工具 → Agent CLI 工具卷」按 Agent 安装/升级/删除，角色后端列表显示实际选用版本、就绪状态和未就绪原因。Manager、QA 及服务角色的选项中没有 iCode。见 [Agent CLI 工具卷与 iCode](deployment-and-operations.md#icode)。
- **两类细粒度权限**：
  - **平台权限**：`delegation`（委派角色）、`project_tasks`（同项目其他任务只读查询 `list_project_tasks`/`read_project_task`，读写还可修改任务、声明依赖等待 `wait_for_tasks`、调整优先级与关联任务）、`project_memory`（项目共享知识读/写）。
  - **GitHub 权限**：一个「GitHub 写入」档位（`github_write`：只读 / 可评论 / 可提 Issue / 可开 PR / 可合并，与能力上限同一条阶梯），加各资源读取 `github_issues`、`github_pull_requests`、`github_actions`、`github_contents`、`github_checks`、`github_statuses`（无/只读）。内置 Manager 为「可合并」，其余内置角色为「只读」（它们的交付走任务写入授权）。升级前保存的逐资源读写不改写，按能写的内容推算档位（Contents 写为「可合并」，Pull Request 写为「可开 PR」，Issue 或 Actions 写为「可提 Issue」）；在编辑器里选一档保存后，各资源只保留读取。
  - **内置基础能力**：使用虚拟电脑（文件与命令）是所有工作角色的内置能力，不单独设权限开关。全平台角色与助手（含全部 5 种后端 `pi`/`claude_code`/`codex`/`icode`/`workswarm`、项目工作角色、对象 Manager 分派、角色对话、个人管理助手、飞书群聊助手与夜间自动记忆整理）同时默认获得只写工具 `submit_feedback`（append-only），用于反馈真实、可复现的平台问题（Skill、工具、提示词、流程或环境）；该工具不扩大任何业务或 GitHub 权限，也不向任何角色暴露读取、检索、修改或删除意见箱的能力，并受全局意见箱开关与单次运行提交上限约束（在「系统设置 → 角色意见箱」配置）。部署带有网页读取服务时，项目工作角色、Manager 分派和角色对话还默认获得 `web_read`，用来读取公开网页正文，但只在本次运行的项目电脑开了外网出口时提供；关掉外网出口的项目看不到这个工具。它不替代任何已有能力：外部 CLI 自带的 WebFetch/WebSearch 和项目电脑里的浏览器照常可用。
- **内置 Skill 与角色默认绑定（`skills/bundles.json`）**：平台内置多组正交 Skill，并按角色提供默认直接绑定与一键勾选推荐组合（`skills/bundles.json` 仅作为轻量推荐预设，不再要求用户维护中间「技能包」；仓库可通过可信基准分支 `.agents/skills/<slug>/SKILL.md` 同名覆写默认内置版本）：
  - `roadmap-decomposition`（规划与拆分）：默认绑定给 `Manager`；
  - `layered-ci-gates`（CI 门禁规范）：默认绑定给 `Manager`、`Developer`、`Reviewer` 与全局管理助手。咨询 CI 改进方案时，角色会按仓库的层级名称、测试成本和权限比较随 PR 运行、维护者打标、合并队列验证和队列加按需预检，说明检视、飞书提醒和合入后回归的衔接。可参考[选型指引](../../skills/layered-ci-gates/references/pr-flow.md)，由维护者选择方案。咨询不会修改工作流、仓库设置或个人授权。
  - `test-driven-development`、`systematic-debugging`（开发与排障实践）：默认绑定给 `Developer`、`Tester`；
  - `project-cognition`（项目活认知）：默认绑定给 `Manager`、`Developer`、`Reviewer`、`Tester`、`UX reviewer` 与全局管理助手，在独立于代码仓的 LaunchPad 项目知识库维护动态单源活认知（`product-profile.md`、`feature-map.md`、`decisions-and-lessons.md`），仓内已有文档用 `ref:` 引用、缺失时维护 `managed:` 并在补齐后退让清旧（完整用法与演进边界见 [功能地图与项目活认知](feature-map-and-cognition.md)）；
  - `issue-feature-review`、`issue-bug-triage`（Issue 分类型检视）：默认绑定给 `Reviewer`、`Manager`，分别负责特性/体验类 Issue 的 5 步用户视角思考链与认知税把关（反空白问卷），以及缺陷/回归类的功能地图预期核对与 `path:line` 根因分诊（零产品盘问）；
  - `scenario-acceptance-and-refactor`（场景验收与重构守卫）：默认绑定给 `Reviewer`、`Developer`、`Tester`、`UX reviewer`，负责重构/技术债的不变量与清旧核查，以及开发、测试与 PR 检视的端到端用户场景走查、5 秒首屏自明审查与活认知退让清旧同步；
  - `feishu-cards`（飞书互动卡片，仅飞书渠道生效）：默认绑定给全局管理助手（Web 控制台自动过滤）与飞书群聊助手；
  - `public-board-customization`、`public-board-design`（公开看板定制）与 `merge-digest`（待合入 PR 汇总与交互合入）：面向服务角色（分别默认绑定给管理助手与管理/群聊助手）。
  - **独立 QA 保持轻闸门**：`Independent QA` 默认不绑定上述重型 Skill，继续保持 1–3 回合轻量闸门定位。
  - **版本演进与优雅降级策略**：使用默认配置（`follows_default`）的新/默认项目自动跟随最新内置 Skill 与默认绑定；已保存自定义配置的项目锁定原 `skill_refs`（不强制篡改），可通过角色编辑器的「一键勾选推荐技能」预设按需绑定，且当镜像带来新版内置 Skill 时在角色概览与角色编辑页提示一键升级；内置提示词底座同时提供精简要点降级指引，缺失绑定时也能正常运行。

## 5. 仓库 Skill（`.agents/skills/`）与独立技能库

代码仓库可在基准分支的 `.agents/skills/<名称>/` 目录下放置 `SKILL.md` 及同目录配套文件（`references/`、`scripts/`、`assets/` 等），平台同时提供按项目隔离的**独立 Skill 版本库**（覆盖平台内置 `builtin`、仓库整目录导入 `repository` 与控制台自定义 `console` 三类来源），角色直接按版本勾选所需 Skill（无需经过中间技能包）：

- **可信来源与自动挂载**：任务与 Manager 事件分派始终从项目的**基准分支**（未配置时为默认分支）读取 `.agents/skills/` 并按需提供给 Agent，非 QA 角色即便显式勾选了 Skill 也会自动叠加可信基准分支的仓库 Skill（同名以显式勾选优先）；控制面统一物化后通过只读卷 `/opt/bot-skills` 供 Pi、Claude Code、Codex、Antigravity CLI 与 iCode 原生按需读取（WorkSwarm 及无文件读取权限场景保留受控 `read_skill`），绝不从外部 PR 或未合入分支自动加载检出内 Skill（防止提示词/规则投毒）。
- **独立版本库与整目录导入（`#/projects/<id>/roles?tab=library`）**：
  - 平台内置 Skill 在控制面启动时自动按内容哈希登记为不可变版本（内容未变不重复出版本，内置升级自动递增版本且历史版本保持可读）。
  - 具备 `roles.edit` 权限的项目管理员可在「AI 团队 → 角色池 → 技能库」（`#/projects/<id>/roles?tab=library`）或通过接口、管理助手浏览内置/仓库/控制台三类 Skill 及其历史版本与正文，从受信任基准分支整目录导入 `.agents/skills/<名称>/**`（实时导入完整保留 `references/`、`scripts/` Git 可执行位与受控静态资源如常见图片/PDF/字体，缓存模式导入已校验的 UTF-8 文本快照，均记录可信提交 SHA），或按标准 `SKILL.md`（必填合法 YAML frontmatter `name` 与 `description`）新建与迭代项目自有控制台 Skill（自动脱敏已登记凭据，带 `expected_version` 并发校验；被活跃角色引用时拒绝删除 `409 skill_in_use`）。
- **角色池内直接查看/就地编辑、推荐预设与生效预览**：
  - 在「AI 团队 → 角色池」（`#/projects/<id>/ai/roles`）右侧分栏详情中直接以芯片标签展示所选角色已绑定的全部 Skill（名称/`slug`、来源、版本、内置升级提示及可信基准分支 `.agents/skills/` 自动叠加项）；具备 `roles.edit` 权限的成员可直接点击「编辑技能」就地勾选并保存，无需跳转离开角色池。
  - 在单个角色配置页（`#/projects/<id>/roles/<role_id>`）中，「技能」区同样直接位于一级可见区（紧随「Agent 与模型」之后，不再折叠在「高级设置」内），支持勾选技能库内的 Skill 并锁定版本（单角色上限 64 项 / 512 文件 / 16 MiB）、使用「一键勾选推荐技能」与「恢复本角色默认」、实时查看**当前草稿生效技能**与同名冲突提示；同一角色引用同名 slug 的不同版本或来源时，保存返回 `400 skill_version_conflict`。历史旧地址 `#/projects/<id>/roles?view=skills` 与 `?view=library` 自动平滑跳转至技能页签（`?tab=library`）。
- **限制与边界**：独立技能库支持普通 UTF-8 文本与白名单受控静态资源（拒绝符号链接、子模块、路径逃逸、文件/目录前缀冲突及未知二进制），单文件上限 512 KiB、单 Skill 上限 8 MiB 且最多 256 个文件；仓库自动挂载规则缓存（`.agents/skills/`）维持最多 256 个文本文件、单文件 512 KiB、总计 1 MiB 边界，仓库其他业务目录里的 `SKILL.md` 不当作协作 Skill 加载。Skill 只指导工作方法，不能扩大权限或绕过控制面规则。
- **技能候选（实验版，默认关闭）**：超级管理员可为既有技能库条目提交「叠加一个新版本」的候选提案（`src/roles/skill-candidates.ts`）：一个候选只针对一个技能，提案文件必须全部落在该技能自己的 `.agents/skills/<slug>/` 目录内（平台源码、其他技能目录、评测资产与 `.github/` 等一律按三级 Scope 拒绝并写入审计），文件本身沿用技能库的 frontmatter、类型与大小上限，候选内容不能扩大工具或权限。功能由平台开关 `eval.skill_candidates_ui` 控制（默认关闭，键缺失即关闭）：关闭时不渲染任何候选视图，全部候选接口按 `409 skill_candidates_disabled` 关闭；开启路径在「AI 团队 → 角色池 → 技能库」底部仅超管可见的折叠区「高级 · 实验性功能」开关卡片（带「实验版 · 研发中」标识与风险提示），开启后同页出现「技能候选」页签（创建草稿、按状态筛选、查看详情与审计事件、填写原因撤回）。
- **技能候选配对评测（实验版，默认关闭）**：独立开关 `eval.skill_variants_pairing`（默认关闭，开启同样只走超管设置 PATCH 并写入审计，且要求候选开关已开启）。开启后超管可对 `draft` 候选发起「配对评测」（`POST /api/repositories/:id/skills/:skillId/candidates/:candidateId/evaluate`，同步执行并直接返回终态）：题库每道题分别用基线版本与候选提案的技能内容注入提示各跑一次模型调用，结果按臂（baseline / candidate）分开记录与聚合，报告按题配对对照、永不合并成单一分数；全部产物落在候选私有的评测表中，既有评测运行历史与生产用量账本零写入。评测启动时会用与创建时完全相同的 Scope 校验和文件契约重新校验存储的提案并核对内容哈希，任何漂移按 `skill_candidate_content_drift` / Scope 拒绝 fail-closed；候选进入评测中（`evaluating`）后其基线技能被冻结（版本更新与删除返回 `409 skill_baseline_frozen`），评测结果经「评测报告」接口按题查看，无合法契约的题跳过不计量。
- **技能晋升门禁与回滚（实验版，默认关闭）**：独立开关 `eval.skill_promotion`（默认关闭，键缺失即关闭，开启只走超管设置 PATCH 并写入审计，且要求候选开关已开启；配对开关不是晋升的前置条件）。开启后超管可对停在 `evaluating` 的候选做出裁决（`POST /api/repositories/:id/skills/:skillId/candidates/:candidateId/promote | reject | rollback`，全部仅超管）：
  - **晋升（promote，需指明消耗哪次配对 `eval_id`）**由硬编码门禁裁决，规则不可配置也不可放宽：配对必须已完成、两臂在评测集的 validation 切分上全部得分且无失败题，候选臂加权均分（`valid`）必须**严格高于**基线臂（平局即驳回），候选臂证据成本不得超过基线臂的 2 倍且不得存在无法计费的调用；裁决依据每题结果行与用量行重新计算，不读任何汇总列，任何请求字段都无法放宽规则。门禁通过后，提案在同一事务内重新过一遍创建时的全部校验（Scope、文件契约、内容哈希）并物化为技能的下一个不可变版本，版本号与完整裁决写入候选轨迹与审计。
  - **驳回（reject，必填原因）**是超管的显式裁决，不消费配对证据，原因与审计全程留痕。
  - **回滚（rollback）**把技能 `latest_version` 指针移回候选快照的基线版本：不删除任何版本行（历史保持不可变与可追溯），候选保留 `promoted` 状态并追加回滚轨迹事件与审计；回滚只允许撤销最后一步——当前指针必须仍指向该候选晋升出的版本且内容一致，否则返回 `409 skill_rollback_conflict`，绝不无声倒退过其后的任何工作。回滚后的下一次版本写入会使用新的版本号（永不复用历史版本号）。
  - 晋升仅适用于控制台创建的技能（内置与仓库来源技能由其来源所有，晋升返回 `409 skill_promotion_origin_readonly`）。
- **个人私有 Skill 库（`scope_kind = 'personal'`，`/api/me/skills*`）**：每个登录用户可在「个人设置 → 我的 Skill」（`#/me/skills`）维护仅归属本人（`owner_principal_id`）的版本化私有 Skill（标识格式 `personal:<principal_id>:<slug>`，独立物化至 `/opt/bot-skills` 下的 `personal/<principal_id>/sets/<hash>`），与项目 Skill 列表及项目管理员完全隔离（他人读写均返回 `404`），沿用同一套 `SKILL.md` frontmatter、路径/大小上限与凭据脱敏校验；被本人托管代理引用时拒绝删除（`409 skill_in_use`）。
- **个人托管代理（Personal Delegates，`#/me/delegates`）**：Codeowner / Maintainer 可在「个人设置 → 个人代理与授权」配置仅归属本人的托管代理，按「触发事件列表（`pull_request.review_requested`、`check_run.completed`、`pull_request_review.submitted`、`pull_request.labeled`、`pull_request.synchronize`、`pull_request.ready_for_review`、`pull_request.reopened` 与 PR 评论复议 `issue_comment.created`）+ 确定性实时前置条件（Draft 排除、Requested Reviewer/Team、GitHub 原生角色、必绿 Checks、自定义标签、无未解 Changes Requested、CODEOWNERS 满足、改动路径；评论复议额外支持仅限 `@本人` 触发、仅限本代理或本人此前审校过的 PR、以及单提交最大复议轮次 `1–5`，且无条件屏蔽普通 Issue、Bot 与本人评论防循环）+ 可选可执行筛选脚本（QuickJS WASM 沙箱 `filter_script` 四态 `ignore/match/unknown/error`，`ignore` 零成本跳过且不占用该提交去重槽位，`unknown`/`error` 附 Draft 2020-12 Event JSON Schema 交隔离代理评估并在私聊摘要中给出脚本改进建议，支持同错折叠与每日错误上限熔断并发送飞书私聊告警；控制台内置所选 PR 事件 JSON Schema 查看器与近 7 天零 LLM 成本试跑）+ 幂等去重（常规 PR/Check 事件按 `(delegate_id, repository_id, pr_number, head_sha)` 单提交去重；评论复议按 `(delegate_id, repository_id, pr_number, trigger_comment_id)` 去重并递增尝试次序）」评估开放 PR；新建代理默认以 `shadow`（试跑）模式运行（零 GitHub 写入并发送飞书私聊预览卡），并支持对历史/开放 PR 发起手动 Shadow 试跑。切至 `active` 后由控制面强校验五重护栏（`head_sha` 防漂移、实时原生仓库权限与工作 App 授权复核、防自批、允许动作与渠道无关源头权限表 `personal_github_permissions` 二次核验、以及不可覆盖的 `.github/workflows/**` / `CODEOWNERS` 平台高危路径与用户自定高危路径/行数上限拦截）及**评论复议防注入护栏**（`allow_comment_rebuttal_override` 默认关闭：评论复议默认仅允许发表 `COMMENT` 解释坚持意见，若代理建议放行 `APPROVE` 或改标签，控制面强制拦截并转飞书私聊由本人拍板，仅在主人显式开启后才允许在非高危路径下按全部护栏自动改判）——**任何筛选脚本都绝不可放宽或绕过平台硬护栏**，触发拦截或缺授权时自动转人工并通过飞书私聊发送一键授权或确认卡片。 LaunchPad 不硬编码具体客户仓流程或标签名，允许动作与标签白名单全部由用户自定义。
- **刷新与查看**：在「AI 团队 → 角色池 → 技能库」（`#/projects/<id>/roles?tab=library`）的「仓库 skill」区查看当前已加载列表并手动刷新，或通过 `/api/repositories/:id/skills*` 及管理助手 `list_skills`/`get_skill`/`list_skill_versions` 与 `skill.save`/`skill.import`/`skill.delete` 管理版本库。

## 6. 标签与虚拟电脑规格

- **项目标签**（「项目设置 → 基本与自动化 → 分支与标签」）：
  - 检视标签（默认 `bot-reviewed`，可留空不加）
  - 开发标签（默认 `bot-develop`，不可留空；关闭自动开发请调低能力上限）
  - 开发中标签（默认 `bot-developing`，可留空）
  - 需人工标签（默认 `bot-needs-human`，可留空）
  - 已完整交付标签（固定保留 `bot-developed`，仅在完整交付且 PR 正文含目标 Issue 有效 closing keyword 时由结算添加，部分交付不贴并会清理误贴）
- **运行环境与算力规格**（「项目设置 → 运行环境」`#/projects/<id>/machine` 与「系统设置 → 工作电脑与工具」`#/settings/computers`）：
  - **并发任务数与检视保底槽位**：
    - **平台全局总并发护栏（超级管理员）**：在「系统设置 → 工作电脑与工具 → 默认规格与并发」分别配置**单项目默认并发数**（`1–32`，默认 `1`）与**平台全局总并发上限（护栏）**（`1–256`，留空不限），并实时展示全平台已启用项目数、有效并发之和（含检视保底槽位）、当前运行中任务总数与电脑名义 CPU/内存合计；多仓同时竞争全局剩余名额时按最少运行优先与轮询公平分配，避免单一热点仓饿死低频仓。
    - **单项目并发上限与工作保守检视保底**：项目管理员可在「运行环境 → 电脑与资源 → 同时运行的任务」调整本项目的任务并发上限（`1–32`，留空跟随单项目默认）与**检视保底槽位数**（`0 ≤ R < 生效总并发`，默认留空等价 `0`；工作保守分桶——非检视任务最多占用 `N - R` 槽，检视任务在空闲时可用满全部 `N` 槽，非检视占满时后续检视任务可越过排队中的非检视任务立即认领；下调总并发时会自动夹紧保底槽位）。同卡片直接呈现当前生效电脑规格（CPU / 内存 / 进程数 / `/tmp`）、基于规格推算的建议并发参考范围、实时拆分说明，以及超过规格参考或平台全局护栏时的非阻塞软提醒。
    - **角色并发限额（`role_concurrency`）**：任务准入阶段即校验可归属入口角色及 `role_capacity` 等待角色余量，已满额角色的任务直接跳过不误认领，同时保留运行绑定时的原子容量闸门作为竞态兜底。
  - **统一全局默认环境（超级管理员）**：在「系统设置 → 工作电脑与工具 → 默认规格与并发」维护全局默认 CPU（0.25–16 核，默认 2 核）、内存（256–65536 MiB，默认 16384 MiB / 16 GB；单容器受宿主机 75% 安全上限约束以预留 25% 给宿主机与控制面，继承默认超限时自动收紧至安全上限，禁止显式保存超过单容器安全上限的值；空闲项目容器仅占用极少量常驻内存，多仓库部署可同时保持就绪）、进程数（64–16384，默认 1024）、项目 `/tmp` 大小（16–65536 MiB，默认 4096 MiB / 4 GB 内存型 `tmpfs`，计入并受限于容器生效内存上限；项目 `/workspace` 为持久化磁盘卷）、默认外网开关（`egress`）、全局预装 Debian 软件包、非特权初始化脚本（`setup_script`）与非机密环境变量。管理助手电脑、群助手电脑与所有项目电脑共用此处全局默认 CPU/内存/进程数、外网开关、预编译镜像与环境变量；助手电脑拥有独立的临时磁盘卷 `/workspace` 与 `/tmp`（各默认 20480 MiB / 20 GB 应用层软限额，随容器生命周期自动创建与回收、不计入容器内存上限，并受宿主机数据盘安全预留门禁与并发忙碌容器 `2×` 安全上限（约 `1.5×` 宿主机内存，严格扣除正在执行任务的忙碌项目电脑后准入排队）突发上限准入保护）。
  - **单项目增量叠加与原位权限降级**：
    - **项目管理员**在「运行环境 → 电脑与资源 / 构建与软件」查看当前项目生效资源与计算节点绑定（非超管原位只读展示，附说明条），调整任务并发、项目工具卷，配置本项目的增量 Debian 软件包、增量初始化脚本（`setup_script`）与强制重新预编译，并实时查看构建进度/日志或点击 **「停止构建」**；项目配置自动叠加在全局默认之上。项目运行时普通变量与加密密钥统一在同页 **「环境与密钥」** 页签（`#/projects/<id>/machine?tab=secrets`，旧 `#/projects/<id>/secrets` 兼容跳转）按环境维护，构建配置中的原始 `env` 仅作为折叠的「高级：容器构建与兼容环境变量」供构建期 `setup_script` 与旧兼容使用（已有历史配置时自动展开）。
    - **超级管理员**在同一页面「运行环境 → 电脑与资源」（旧 `#/projects/<id>/admin?tab=compute` 自动兼容跳转）原位编辑单项目的 CPU、内存、进程数、`/tmp` 大小、外网出口开关（`egress`）与计算节点改绑，并在「系统设置 → 监控与存储 → 存储与清理」查看和清理无引用预编译镜像缓存。
  - **自动预编译镜像与安全防护**：软件包与初始化脚本在构建期自动预编译为两级内容寻址镜像（全局基座层 + 项目增量层）并缓存复用（重置项目或新建助手容器零重复安装）；`setup_script` 始终以非特权用户（UID `10001`）通过独立 tar 文件运行并安装到 `/opt/preinstalled`（自动加入 `PATH`），绝不以 `root` 执行，构建期按项目生效资源上限执行、全局并发固定为 1、不设超时且失败或手动停止均不中断运行中容器。运行期 `/workspace` 由项目工作卷挂载遮蔽，因此构建期向 `/workspace/home` 写入的内容会输出构建告警并从镜像层清理（保证升级与重置行为一致；持久工具请安装到 `$HOME` 或 `/opt/preinstalled`）。服务升级重启遇到缓存未命中时，项目电脑先以匹配当前基础镜像的镜像快速就绪，同时在后台串行队列异步预编译新镜像；在延后构建排队/进行中以及构建完成等待空闲切换（`image_pending`）期间，项目统一标记 `toolchain_pending` 并暂缓认领新任务，待控制面确认空闲经排他刷新切到新镜像后再恢复认领；若延后构建最终失败或被管理员停止，则自动解除 `toolchain_pending` 门禁并改以 `toolchain_missing` 提示降级运行（任务可继续认领，避免项目饿死，可在下次重启或管理员保存/重建时重试）。
  - **预装工具链**：批准的基础镜像自带 Node.js 22、Python 3.11（含 `uv`/Pillow）、ImageMagick、`gcc`/`g++`/`make`、`git`/`gh`、`ripgrep`、`jq`、`sqlite3`，以及 Chromium（`/usr/local/bin/bot-chromium`）和 X11 虚拟桌面套件（`/usr/local/bin/bot-desktop`、`xvfb`、`openbox`、`xdotool`、`scrot`、`ffmpeg`），供 Agent 直接完成界面测试、截图与录屏。

## 7. 审批策略引擎（AI 语义风险分级）

项目管理员可以按项目保存一份受控可调的**审批策略**（仅存放在控制面 PostgreSQL，不读取仓内 `.bot/` 文件，也不允许仓库文件覆盖）。策略以版本化修订保存，支持查看历史版本和回滚；回滚会追加一个新的修订，不删除历史。策略文档包含：

- **系统背景描述**：项目业务面、用户影响与回滚成本；
- **风险类型**：自然语言边界与正反例，以及每类所需的审批数（`0 / 1 / 2`）、作者自核是否计入 1 人、是否允许 AI 正式批准、必需绿灯信号、全绿后是否允许自动入队、高风险滞留 SLA；
- **架构不变量与人工决策触发点**：不可破坏的约束和必须人工拍板的变更类型；
- **批准保活**：人工批准在多长时间内有效（`approval_ttl_days`，1 到 365 天，默认 30），以及 PR 推送新提交后已有批准是否仍计入（`sticky_approvals`：`off` 不检查、`net_diff` 内容不变才沿用、`net_diff_and_incremental` 再加模型复核，默认最后一档）。两个字段都可以省略，省略时取默认值。

平台确定性安全底线始终优先于项目策略：修改 `.github/workflows/`、仓库可信指令/技能文件（根目录 `AGENTS.md`、`CLAUDE.md`、`.agents/skills/`、`.pi/skills/`）、审批策略配置自身，或语义分类器调用异常/返回未知风险类型时，控制面硬编码强制至少 1 名人类维护者审批（作者自核与 AI 批准均不计入），并禁止自动入队。策略未命中任何风险类型时使用安全兜底，同样要求 1 名人类维护者且不自动入队。

全平台默认 **`shadow` 影子模式**：只给出评估建议，不阻断合入，也不自动入队。项目策略保存为 **`enforced`** 后，策略不允许合入的 PR 会得到失败的审批检查，平台的各条合入路径都拒绝合入它；策略允许合入、并且项目设置允许自动合入时，平台会自动把 PR 加入合并队列，细节见下文。控制台 API 提供策略的读取、保存、历史版本与回滚，以及只读试算（`/api/repositories/:id/approval-policy`、`/revisions`、`/rollback`、`/evaluate`）。S2 的质量外循环与影子收紧叠加层独立存放在 `approval_tightening_state`，默认影子、仅人工晋升后参与 `/approval-policy/evaluate`（见 `docs/features/evaluation-and-rsi.md`）。紧急通道（见下文）通过控制台 API 提供；管理助手对话工具和控制台策略/回放页面属于后续切片。风险类型默认值、自核计入规则、`shadow → enforced` 门槛仍需 Owner 确认，当前保持安全默认（默认 `shadow`）；紧急通道由能保存审批策略的项目管理员开启，它的各项默认值同样待 Owner 确认。批准保活的几项默认值（三档取值与默认档、30 天有效期、增量上限 20 个文件和 400 行、每日扫描、「任何不确定都按批准失效处理」）是建议值，同样待 Owner 确认。

### 审批检查 `launchpad/approval-gate`

保存了审批策略的仓库，每个 PR 的 head 上会出现一条**审批检查**。它的行为取决于策略的 `mode`：

| | `shadow`（默认） | `enforced` |
| --- | --- | --- |
| 策略不允许合入时 | 结论为通过（`success`），正文只提示还差哪些审批，不阻断合入 | 结论为失败，正文写明合入被阻断 |
| 评估失败时 | 结论为中性 | 结论为失败，标题「评估失败：<原因>」 |
| 平台发起的合入和入队 | 不受影响 | 当前 head 没有评估记录、评估失败、审批未满足，或评估已过期（策略在评估后被修订，评估计入的批准已到期，或评估依赖的紧急通道已结束）时都被拒绝 |
| 自动入队 | 从不 | 策略和项目设置都允许时执行 |

- **启用 `enforced` 前请确认三件事**：
  - GitHub App 具有 `checks: write` 权限，否则检查发不出去。
  - 要拦住直接在 GitHub 上点击的合入，必须由维护者把 `launchpad/approval-gate` 加入目标分支的必需检查；平台只能拦住经平台发起的合入。
  - 自动入队需要两个条件同时成立：策略里命中的风险类型都勾选了「全绿后允许自动入队」，并且项目设置里的自动合并策略（`auto_merge_policy`，见第 2 节）允许这个 PR 无人请求合入。
- **何时评估**：PR 新建或有新提交、评审提交或撤销、检查套件完成时各评估一次，始终针对 PR 当前的 head。草稿 PR 在新建和有新提交时同样评估；PR 重新打开时 head 没有变化，原有的检查结果仍然有效。PR 进入合并队列后，队列里每次有检查套件完成，平台会在队列生成的临时提交上再评估一次：只重新判断人工审批，不等待队列里的其他检查。入队后审批被撤销，这次检查会失败，GitHub 随即把 PR 移出队列。在 GitHub 上点「重新请求检查」不会重新评估，要等下一次 PR 事件。
- **检查文本**：策略版本、当前模式、触发来源、平台红线、命中的风险类型、语义分类器状态、所需与已有的人工审批、每个信号的来源检查与状态，以及还差哪几项。
- **信号来源**：单元测试 `unit`、端到端测试 `e2e`、代码检视 `launchpad/code-review`，head 上除本检查以外的全部检查，以及名称以 `CodeQL` 开头的全部检查（安全检查 `security_clean`）。其他安全扫描器的检查暂不计入 `security_clean`。
- **语义分类**：策略配置了风险类型时，用项目默认模型根据 PR 标题和改动文件清单判断命中的风险类型（用量计入项目）；没有配置风险类型时不调用模型。模型超时、出错或给出策略里没有的风险类型时，按平台红线处理。
- **评估失败**：读取 GitHub 数据、写入检查结果等环节出错时，检查标题为「评估失败：<原因>」，正文写明不能视为通过，下一次 PR 事件会重新评估。读不到策略时，PR 上不发布检查；在合并队列里则发布失败的检查。
- **平台发起的合入被拒绝时**：
  - `github_write` 的合入返回错误码 `approval_gate_blocked`。
  - 控制台 `POST /api/tasks/{id}/merge` 和个人代理的合入请求返回 HTTP 409 与同一个错误码。
  - 等审批检查完成评估、策略允许合入后再试。`shadow` 仓库和没有保存策略的仓库不会遇到这个错误。
  - 评估已过期时，错误码不变，另外带两处标记：`github_write` 的响应里是 `approval_gate: evaluation_stale` 和 `approval_gate_detail`（`policy_changed`、`approval_expired` 或 `break_glass_ended`）；控制台和个人代理的 409 响应里是 `reason: evaluation_stale` 和 `detail`（同样的三个值）。等下一次评估（PR 事件或每日扫描）后再试。
### 批准保活：推送新提交后，已有批准还算不算

每个 head 评估时，平台先按策略得出需要几项人工审批，再逐个判断每项批准在当前 head 上是否计入。判断只依据 GitHub 评审记录里的 `commit_id`（批准时 PR 的 head）和 `submitted_at`：

| 批准的情况 | 结果 |
| --- | --- |
| 在当前 head 上给出，且没有超过有效期 | 计入 |
| 已超过 `approval_ttl_days`，或 GitHub 没有给出批准时间 | 不计入，原因「批准已超过有效期」 |
| 评审没有关联到任何提交 | 不计入 |
| 在更早的提交上给出，`sticky_approvals` 为 `off` | 不检查，沿用 GitHub 自己对过期批准的处理 |
| 同上，`sticky_approvals` 为 `net_diff` | PR 内容（逐文件的路径、状态、增删行数、文件 blob 和补丁）与批准时完全相同才计入 |
| 同上，`sticky_approvals` 为 `net_diff_and_incremental`（默认） | 内容相同时计入；内容有变化时，再判断自批准以来的累计改动是否仍在批准的范围内 |

最后一种情况的判断分两步，任一步不通过，批准即失效：

1. **确定性检查**：累计改动只涉及批准时已有的文件，不超过 20 个文件、400 行，涉及的文件差异可读，不涉及平台红线路径，并且当前 head 的审批要求不高于批准所在提交的要求。有评审者的最新意见是「要求修改」时，所有沿用的批准都失效。批准所在提交没有被平台评估过（没有它的文件清单和评估记录）时也失效。
2. **模型复核**：用项目默认模型做一次独立的请求，读取「自批准以来的改动」和评审意见，两者都按不可信内容处理，只回答保留或失效。拿不准时失效。这个请求与风险分类的请求分开，风险分类的请求不读改动内容和评审意见。

**任何不确定的情况都按批准失效处理**，需要时在当前 head 上重新批准即可。

- **检查文本**：列出沿用到当前提交的批准（内容未变，或增量复核通过）和失效的批准及原因。
- **失效评论**：`enforced` 模式下有批准失效时，平台在 PR 上发一条评论，写明哪些批准不再计入、原因和下一步；每个 head 最多一条。`shadow` 模式不发。评论需要 App 具有 `issues: write` 权限，没有这个权限时只是不发评论，评估照常完成。
- **模型请求失败**：模型超时、出错或输出无效时，整次评估按失败处理，检查标题为「评估失败：增量复核的模型请求不可用」，不会把批准判为失效；每日扫描或下一次 PR 事件会重新评估。不需要模型复核的 PR 不受影响。项目没有可用的模型时，等待复核的批准按失效处理，原因「项目没有可用的模型，增量未经复核」。
- **每日扫描**：平台每天重新评估下面几类 PR，使检查结果跟上变化：
  - 有批准已到期的；
  - 上一次评估因模型请求不可用而失败的，模型恢复后不用等 PR 事件；
  - 策略修订后还没有重新评估的；
  - 升级到带批准保活的版本之前评估的。

  已经关闭或已不存在的 PR 不在扫描之列。
- **合入时的复核**：见上面「平台发起的合入被拒绝时」的评估已过期一项。

- **已知限制**：
  - 升级前评估过的 PR，在每日扫描重新评估之前（最长一天），合入时不检查它的批准是否到期。
  - 批准后的累计改动超过 20 个文件或 400 行时，沿用的批准一律失效，需要重新批准；PR 的文件清单无法完整读取时（例如改动文件超过 GitHub 的列出上限 3000 个，或某个文件没有可识别的 blob），沿用的批准同样失效。
  - 模型复核的结论可能因模型而异。需要更严格判断的项目可以把 `sticky_approvals` 设为 `net_diff` 或 `off`。
  - 平台为每个评估过的 head 保存文件清单和补丁文本（逐文件有上限，总量超过 1 MB 时只保存指纹），以及每个批准的判断记录；另有一张小表记录扫描发现的已关闭 PR。这些表没有单独的清理，保留期与评估记录相同。
  - 自动入队只针对启用了合并队列的目标分支；目标分支没有合并队列的仓库不会自动合入。
  - 自动入队不会重复入队已经在队列里的 PR。
  - 评审者是否维护者按平台的协作者缓存判断；缓存里没有的评审者会向 GitHub 补查一次仓库权限，补查失败时这次批准不计入，结果只会多显示一项缺失的审批。
  - 安装缺少 `checks: write` 权限时，评估记为失败，PR 上看不到任何提示。
  - `shadow` 仓库如果把本检查设为必需检查，数据库临时故障时它的 PR 会被移出合并队列，重新评估或重新入队后恢复。

### 紧急通道：线上事故时临时不要求项目自己的审批人数

线上事故需要尽快合入修复、来不及凑齐审批时，能保存这个仓库审批策略的项目管理员可以对**一个 PR** 开启**紧急通道**（Break-glass），在一段时间内让平台不再要求项目自己风险类型的审批人数。开启、提前结束和关闭复盘通过控制台 API 完成（`/api/repositories/:id/break-glass`），目前没有控制台页面。

- **谁能开启**：对这个项目有 `config.write` 的控制台账号，也就是能保存和回滚审批策略的人；平台超级管理员也可以。开启人可以就是 PR 的作者，这时平台红线是这个 PR 仅剩的审批要求，审计里会单独记下「开启人是作者」。（建议值，待 Owner 确认）
- **怎么开启**：`POST /api/repositories/:id/break-glass`，写明 `pr_number`、`reason`（最多 500 字）和可选的 `duration_minutes`（10 到 240 分钟，默认 60）。开启后平台立即重新评估 PR 当前的 head，检查结果写明紧急通道的编号和结束时间。开启人填写的原因不显示在控制台页面和检查说明里，也不写进 PR 评论。它保存在通道记录里，并通过接口返回给有 `config.write` 的账号；控制台审计只记动作名和通道编号，不记原因。
- **放宽了什么**：只把项目自己风险类型的审批人数按 0 计。以下几项都不变：
  - 平台红线（改动工作流文件、可信指令文件、审批策略配置，或分类器异常）仍然要求维护者审批；
  - 没有命中任何项目风险类型的 PR，仍然按平台兜底要求 1 名维护者审批；
  - 必需的绿灯信号不变；
  - 紧急通道期间平台不自动入队，合入和入队都要由人通过平台发起。
- **何时结束**：到了结束时间自动失效，也可以由有权限的人提前结束（`POST /api/repositories/:id/break-glass/{n}/end`，写明 `note`）。通道不能延长；同一个 PR 同一时间只有一个有效通道，结束后可以重新开启，编号顺延。`GET /api/repositories/:id/break-glass` 列出这个仓库的通道。
- **结束后**：靠通道才通过的 head，在通道结束后不能再合入，合入请求按「评估已过期」被拒绝，原因是 `break_glass_ended`。提前结束时平台立即重新评估；到期后由每日扫描重新评估，最迟一天。重新评估的结果变回未满足时，检查变为失败，并在 PR 上发一条评论，原因是「紧急通道已结束」，不带开启人填写的原因。
- **通道期间的批准**：通道内给出的批准在通道结束后仍然有效，PR 有新提交时按上面「批准保活」的普通规则判断。
- **审计与复盘**：每个通道、每个靠通道通过评估或被合入、入队的 head 都入库，开启、提前结束和关闭复盘各记一条控制台审计。每个通道都有一条复盘记录，通道结束后写下结论才算关闭（`POST /api/repositories/:id/break-glass/{n}/review`，写明 `resolution`）；复盘没有期限，建议 7 天内关闭。（建议值，待 Owner 确认）
- **适用范围**：只对 `enforced` 模式的策略生效，`shadow` 仓库和没有保存策略的仓库不能开启。没有按项目关闭紧急通道的开关：有 `config.write` 的管理员本来就能把策略里的审批人数改成 0，紧急通道是同一项权力的受控版本。（建议值，待 Owner 确认）

已知限制：

- 开启人是否就是 PR 作者，按控制台账号绑定的 GitHub 登录名判断；账号没有绑定 GitHub 登录名时按「不是作者」记录。
- 从控制台发起的重新评估，沿用这个 PR 最近一次评估的触发来源；PR 还没有被评估过时记为 `review_changed`。

### 用一句话起草策略变更：提案、历史回放和确认

能保存这个仓库审批策略的项目管理员不必手写策略文档，可以用一句话说明想怎么改，由平台起草一份**变更提案**，看过差异和历史回放后再决定是否应用。入口有两个：控制台接口，以及 Web 控制台里这个仓库的管理员对话中的管理助手。平台范围的对话、飞书私聊和群聊里的助手不提供这项能力。（建议值，待 Owner 确认）

- **流程**：
  1. 管理员在管理助手里说明想怎么改（例如「数据库改动需要两个人审批」），或者调用 `POST /api/repositories/:id/approval-policy/proposals` 并写明 `instruction`（最多 2000 字）。
  2. 平台让模型只起草一份**风险类型列表**，其余字段沿用当前策略；候选列表先按保存策略的规则校验。平台再用最近的已合并 PR 做一次**历史回放**，对比当前策略和候选策略下需要 0、1、2 人审批的 PR 各有多少，以及被回滚过的 PR 在候选策略下是否仍会被拦住。
  3. 助手把差异和回放结果告诉管理员。这时的提案是**待确认**的，策略没有变。
  4. 管理员本人回复固定短语「应用提案 #N」（英文 `apply proposal #N` 也可以），或者调用接口应用；也可以拒绝。应用之后，候选列表成为新的策略版本。
- **在控制台里确认**：项目设置 →「审批策略」（`#/projects/<id>/approval-policy`）列出本仓库的提案，可以查看字段差异、历史回放报告和决定记录；待确认的提案在这里二次确认后应用或拒绝，同样要求 `config.write`，应用对话框的动作文案与固定短语同为「应用提案 #N」。页面不新建提案，只提供「在管理助手发起提案」入口（打开管理助手并预填指令示例）。
- **谁能用**：对这个项目有 `config.write` 的控制台账号，也就是能保存审批策略的人；平台超级管理员也可以。生成、应用、拒绝都检查这项权限，应用时再检查一次。没有新增权限。
- **确认只认本人**：应用时，控制台检查这条消息本身就是固定短语，并且编号与要应用的提案一致。助手自己的判断、消息里的其他内容、指向另一条提案的短语都不算。模型不参与「是否生效」的判断，也没有直接写策略的工具。
- **历史回放的样本**：最近合并的 PR（最多 30 个）加上被回滚过的 PR，合计最多 50 个；「被回滚」指交付指标里记录了回滚它的 PR；「仍被拦住」指候选策略下这个 PR 至少需要 1 人审批。读取这些 PR 的改动文件和回放里的分类合计不超过 120 秒，超时提案不成立并说明原因。GitHub 已不再列出的 PR 不计入样本；其它读取失败（网络不通、GitHub 服务端错误、被限流、鉴权失败）同样让提案不成立。剔除后可回放的样本为 0 时，提案也不成立。（建议值，待 Owner 确认）
- **保护措施**：
  - 应用之前，候选策略走与保存接口完全相同的校验，包括平台红线的审批下限；不通过时提案作废，策略不变，也不产生新的版本。
  - 提案绑定起草时的策略版本；这期间策略被改过，应用会被拒绝，需要重新起草。
  - 每个仓库同一时间最多一条未确认的提案，已有一条时再次生成会被拒绝；已过期的提案不算未确认，不再占用这个位置。（建议值，待 Owner 确认）
  - 提案在 24 小时内有效，过期后不能再应用。（建议值，待 Owner 确认）
  - 模型不可用（起草最长 60 秒）、输出不合法，回放读不到 PR，或者可回放的样本为 0 时，提案不成立，策略不变。（建议值，待 Owner 确认）
- **模型调用**：起草和回放里的分类都走平台自己的模型网关，使用项目配置的模型，用量计入这个仓库在 `approval.gate` 任务类别下；项目没有配置模型时不能生成提案。
- **接口**：`/api/repositories/:id/approval-policy/proposals`（`POST` 生成，`GET` 列出）、`/{proposal_id}`（`GET` 详情）、`/{proposal_id}/apply` 和 `/{proposal_id}/reject`（`POST` 应用和拒绝）。控制台项目设置的「审批策略」页面列出提案，并按差异和回放结果展示每一份；待确认的提案可以在页面上应用或拒绝，权限与上述接口相同。页面上不新建提案，起草仍通过管理助手发起。
- **回滚**：应用会产生一个新的策略版本，用现有的回滚接口（`POST /api/repositories/:id/approval-policy/rollback`）回到上一版本即可，提案记录保留。
- **审计**：提案的生成、应用、拒绝，以及生成失败、应用失败，各记一条控制台审计（`repository.approval_policy.proposal.*`）；应用时另记一条 `repository.approval_policy.updated`。每条都记在实际操作人名下。过期本身不记审计：提案过了有效期，只把状态记为 `expired` 并记下时间，无论是在读取、列出时被发现，还是在新起草提案时被清理；只有尝试应用一条已过期的提案时，才在申请人名下记一条过期审计。

## 8. 检视规则遥测与规则裁剪

- 检视 finding 可选携带稳定 `rule_id`：内置规则为 `review.logic`、`review.concurrency`、`review.resource-leak`、`review.security`、`review.api-compat`、`review.error-handling`、`review.performance`、`review.goal`、`review.fit`、`review.simpler`、`review.proof`、`review.general`；仓库 skill 使用 `skill:<name>`，确定性检查使用 `check:<key>`。非法值在 `finish_review`/`post_review` 明确拒绝。
- `rule_id` 仅用于遥测与规则裁剪建议，不是权限，也不会扩大工具、技能或仓库规则；控制面按 90 天 exposure/采纳/驳回统计低收益或高噪声规则并只输出建议与审计，绝不自动修改提示词或 `.agents/skills`。详见 [评测任务银行与 RSI](evaluation-and-rsi.md) 的 S3 章节。
