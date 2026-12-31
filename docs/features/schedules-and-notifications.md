# 定时任务与事件通知订阅

launchpad 区分 **项目定时任务**、**飞书会话定时任务** 与 **事件通知订阅** 三类定时/异步通知能力，职责清晰分离。底层调度与 Outbox 引擎设计见 [持久化调度与事件通知引擎](../design/schedules-and-events.md)。

项目设置中的「定时与通知」（`#/projects/<id>/schedules`）收敛为「定时任务」与「飞书通知」两个页签（项目自动化规则、确定性脚本、离线规则建议与「Actions 兜底」已收拢至独立的项目设置类别「自动化规则」`#/projects/<id>/automation`，旧地址 `schedules?tab=events` 与 `schedules?tab=guard` 自动平滑重定向）。打开页面先看到计划列表，在桌面端点击新建或编辑会打开右侧面板，在手机上全屏打开。计划与订阅的未保存修改可在当前登录会话中通过「继续编辑草稿」找回。

| 想做什么 | 入口 | 排查问题 |
| --- | --- | --- |
| 到点执行项目检查 | 定时与通知 → 定时任务 → 新建计划 | 运行记录、触发审计 |
| 任务或 CI 失败时提醒飞书群 | 定时与通知 → 飞书通知 → 新建订阅 | 发送记录，核对结果后再补发 |
| 配置事件自动化规则、确定性脚本与离线建议 | 自动化规则 → 规则与脚本编辑器 | 统一规则运行台账、7 天试跑 |
| 自动补触发延迟的 GitHub 定时工作流 | 自动化规则 → Actions 兜底 | 前置体检、兜底记录 |

计划和订阅可以按状态筛选。点击行内「更多」可暂停、恢复或删除，已启用且受支持的计划还可以立即运行一次。飞书会话自己的定时任务仍在对应会话中管理。

## 1. 两类定时任务的分工

| 类型 | 挂在哪里 | 执行者 | 结果去向 | 典型场景 |
| --- | --- | --- | --- | --- |
| **项目定时任务** | 项目的「定时与通知」页 | 项目 Manager / 项目角色团队 | 留在项目任务记录与 GitHub（如提 Issue、巡检报告），**不发到飞书** | 每天 09:00 巡检 Nightly 指标并提 Issue；每日 02:00 仓库概览看护 |
| **飞书会话定时任务** | 「飞书会话」详情页的「定时任务」折叠面板（从「飞书绑定」直达 `#/conversations/<chat-id>?section=schedules`，或直接对话管理） | 私聊管理助手 / 本群群聊助手 | 直接回复完整结果到该私聊或该群（禁止无实质内容的过程播报；同群同时或重叠触发的定时任务可并入运行中上下文并按任务分开发送多条独立消息；无异常时可保持沉默） | 每天早 8 点在群里发项目日报；同群多条巡检与提醒同点触发分别发消息；定期检查 CI，仅失败时提醒 |
| **统一飞书事件订阅** | 双视角指向同一数据源：项目「定时与通知 → 飞书通知」（`#/projects/<id>/schedules`）与「飞书会话 → 事件订阅」（`#/conversations/<chat-id>?section=subscriptions`），或经 `conversation_subscriptions` 对话管理（群内 `@bot`、飞书私聊或 Web 管理助手） | **双模式可选**：① `direct_template`（直发通知 · 0 AI 成本，固定中文模板直发）；② `assistant_readonly`（助手分析汇报，私聊/群聊助手**严格只读模式**） | 覆盖全部 33 种 GitHub 与平台事件，共享粗筛、QuickJS 筛选脚本、7 天试跑、聚合/静默/配额与实时权限重验；飞书私聊（`p2p`）额外支持「全部有权限项目（`all_accessible`）」与 6 项个人筛选（`@我` / 请求我检视 / 指派给我 / `CODEOWNERS` 等）；任一视角新建/编辑在另一视角即时同步 | 任务或 CI 失败零成本直发告警并自动串联恢复；或私聊订阅全仓 GitHub `@我` / 待检视 PR 零成本直发提醒；或关键 CI/PR 变更唤醒只读助手整理汇报/静默 |

## 2. 项目定时任务

在「项目设置 → 定时与通知 → 定时任务」创建和管理（新建计划时提供「项目定时任务」与「仓库概览看护」常用模板，高级字段默认折叠；原「定时触发 workflow」固定模板已下线，改为内置零 AI 成本的「定时 Actions 延迟兜底触发」）：

- **触发方式**：支持五段 Cron 或固定周期（带 IANA 时区与可选有效期），保存前实时预览未来触发时刻，支持暂停、恢复、编辑、删除与「立即运行一次」。
- **执行记录**可在「项目总览 → 任务视图」用「定时触发」筛选。选择任务即可查看执行过程。
- **执行身份**：
  - **个人计划**：以当前用户自身项目权限运行，失权时自动暂停。
  - **项目服务计划**：由项目管理员或超管在高级选项创建项目服务身份（Service Principal）并指定维护人运行，不依赖创建人保持登录（创建人/维护人失权或委托撤销时自动暂停）。管理助手登记项目计划时执行身份可填 `"auto"`：使用项目已有的服务身份，没有时在保存时按当前用户在本项目的权限新建；预览同样接受 `"auto"`，按保存时的规则校验但不创建任何东西。执行身份不是本项目的服务身份时报 `project_service_identity_missing`（并说明可用 `"auto"`），只有服务身份本身已停用才报 `service_paused`。
- **报告型交付与允许创建 Issue 开关（`manager.check` / `schedule.due`）**：项目定时任务的交付终点固定为报告（不直接改代码或开 PR）。计划的 `file_issues` 开关可显式设为「允许」（即使执行角色无 GitHub 写权限也允许创建或回复本仓 Issue）、「拒绝」（即使角色有写权限也拒绝）或「跟随角色」；所有写入仍受项目能力上限（至少 `comment`）硬约束。
- **仓库概览与日常看护模式（`mode: 'overview_caretaking'`）**：在编辑器的「执行模式」选择「仓库概览与日常看护评估」（或一键套用「仓库概览看护」模板，默认每天 `02:00`），仍复用 `manager.check` 计划引擎。到点仅对可信基准分支发起只读评估（不改代码、不自动发 Issue），评估快照与目标进展直接更新至「项目总览 → 仓库概览」；若项目已关闭看护评估或已有在途评估任务则自动跳过防重叠。
- **定时触发 GitHub Actions Workflow**：对于默认分支 `.github/workflows/*.yml` 中声明了 `on.schedule` 的工作流，平台已默认内置下方第 6 节的零 AI 成本「定时 Actions 延迟兜底触发」，不再提供固定「定时触发 workflow」项目定时任务模板；当用户通过管理助手或飞书群聊助手要求新建定时触发 workflow 的计划时，助手会先检查内置兜底状态并提醒用户已内置该能力，避免重复建定时任务。仅在明确需要无 `on.schedule` 工作流、自定义 `inputs`、非默认分支或零宽限抢跑时才手工新建项目定时任务（并按需在兜底黑名单中排除重叠工作流）。

## 3. 飞书会话定时任务

每个已绑定的飞书私聊和已配置群聊助手的飞书群都支持挂载多条会话定时任务，支持 **五段 Cron**、**固定间隔（5 分钟–31 天）** 与 **原生一次性定时（`run_at`）** 三种互斥触发方式：

- **管理入口**：
  - 控制台：在「飞书会话」（`#/conversations/<chat-id>`）展开「定时任务」面板，或从「个人设置 → 飞书绑定」对应个人/群条目点击「定时任务」直达（`#/conversations/<chat-id>?section=schedules`），支持五段 Cron、5 分钟–31 天固定间隔或按所选时区指定未来触发时刻的一次性定时、时区预览、立即运行、暂停/恢复、二次确认删除与查看最近运行状态。
  - 对话直接管理：在私聊或已启用的群里直接用自然语言让助手查看、新建、修改、暂停、恢复或删除**本会话**的定时任务（与项目级定时权限相互独立）。对于「到点检查一次 / 稍后提醒一次」等一次性需求，助手直接使用原生 `run_at` 创建一次性定时任务，不再用年循环 Cron 模拟或手动自删。
  - 管理助手代管群定时：在控制台管理对话或飞书私聊里，可以让管理助手查看、新建、修改、暂停、恢复或删除**当前用户有权管理的已绑定群**的定时任务（如「每天 9 点在这两个群发仓库日报」或「今天 15 点在某群复查一次发版状态」）。权限与控制台群定时任务相同（群绑定的负责人、平台/组织管理员，或对绑定范围内全部仓库有配置权限的人），作者记为当前用户；到点仍由该群的群聊助手运行并把结果发在群里。项目定时任务不会发到飞书，管理助手会改用群定时任务；私聊自己的定时任务仍在私聊里管理。
- **一次性定时生命周期**：
  - 一次性定时要求指定明确的未来时间点（支持 ISO 8601 带时区偏移、`YYYY-MM-DDTHH:MM[:SS]` 按任务时区解析或毫秒时间戳），拒绝过去或非法时间；到点触发正常完成（含 `stay_silent` 静默结束）或因服务停机超过 10 分钟宽限期跳过（`channel_schedule_missed`）后自动转入「已完成」终态，不会再次触发。
  - 若到点执行遭遇临时故障（如上游 5xx 或模型配置切换中）且计划未被改写，会自动按 1–30 分钟退避重试直至成功完结；若遭遇非临时故障或重启中断则转入「已暂停」并记录原因。对「已完成」的一次性定时任务，可点击「编辑」设置新的未来触发时间或切换为 Cron / 固定间隔重新启用，也支持「立即运行一次」手动执行（不改变原定计划状态）。
- **计划变更与在途运行解耦**：修改、暂停或删除定时任务仅影响未来触发，不会强行中断已在运行中的本次执行或吞掉最终汇报（例如循环巡检任务发现目标已完成时，可在同一回合内主动暂停或删除自身并顺利发出最终总结）；身份解绑、群绑定停用或范围变更、以及控制台手动「停止回答」等权限与控制边界仍立即生效。
- **同群定时并入与多条独立消息发送**：
  - **并发与重叠无缝聚合**：同一飞书群内多个定时任务在同一点触发，或前一个定时任务（或普通群聊回复）执行耗时较长期间又有新定时任务到点时，后续定时任务会自动并入当前运行中回合的上下文（类似群内相近发言自动并入），不再因群会话占用触发 `channel_chat_busy` 失败或向维护人误报异常告警；若当前运行的是只读事件订阅等权限更窄的回合，或主回合已封口收尾/中途失败中止，未处理的定时任务会安全顺延释放并立即独立补跑，不丢任务也不误暂停一次性定时。
  - **按任务发送独立结果消息**：群聊定时任务执行时允许通过 `send_message` 向群内分开发送多条独立的结果消息（每并入一条新消息或新定时自动增加发送额度），不必把多个不相关的定时任务强行合并到一条飞书消息里；同时仍禁止输出“开始查询 / 正在执行 / 请稍候”等空洞过程播报，也不在助手电脑排队时向群内刷屏提示。全部结果发完后可调用 `stay_silent` 收尾不再发重复总结；单任务单条输出保留任务标题/脚注，多任务聚合或分条输出时由各条消息自行标明主题，不误套首个任务标题。私聊定时任务各计划独立运行，维持单次完整输出。
- **静默汇报**：在提示词中写明「没有异常就不发消息」时，助手检测到无内容可报会调用 `stay_silent` 记为「无需通知」，不打扰会话。
- **运行边界**：严格在私聊主人当前权限或群绑定权限范围内执行；解绑或群停用时自动暂停。

### 3.1 统一飞书事件订阅（直发通知 / 助手分析双模式，含私聊个人事件订阅）

项目「飞书通知」与飞书会话「事件订阅」已统一为同一套 **飞书事件订阅（`channel_event_subscriptions`）** 模型与单一数据源（每会话最多 30 条，启动平滑迁移的存量记录豁免上限不丢弃），按 `delivery_mode` 提供两种投递模式，覆盖全量 **33 种统一事件**：

- **两种投递模式**：
  - **`direct_template`（直发通知 · 0 AI 成本）**：命中后零 LLM 调用、以确定性中文飞书 Card 2.0 交互卡片经 `notification_outbox` 直发飞书（按事件语义自动配色、头部清晰展示事件名、仓库与 `@你` / `请求你检视` / `指派给你` / `命中 CODEOWNERS` 等命中胶囊标签、正文分区呈现可点击跳转的对象标题（PR/Issue 评论与检视卡片点击标题直达对应 PR/Issue 页面、与底部「查看评论」「查看评审」锚点按钮互补；多条聚合的同对象标题与各条不同对象条目均支持点击跳转；全程纯文本渲染防注入且完整兼容 `[Feature]` 等方括号标题，无有效链接时自动退化为普通文本）/精简元信息/浅灰引文块与防注入清洗摘要，并提供按需可选的可点击跳转按钮如「查看评论」「查看 PR」「查看运行」「管理订阅」，链接缺失或未配置控制台地址时自动省略、不渲染死链），完整保留个人画像免打扰双时钟（`profile_deferred_until` + `policy_deferred_until`）、同 `incident` 聚合（单条不冗显计数）与 `parent_id` 故障恢复关联（如 `ci.failed` → `ci.recovered`）、网络异常未知态 `unknown` 停发与人工显式幂等补发，覆盖全部 33 种事件并支持结构化粗筛、QuickJS `filter_script` 与近 7 天零 LLM 成本试跑；
  - **`assistant_readonly`（助手分析汇报）**：命中后经聚合、静默、冷却与日配额护栏唤醒对应群聊助手或私聊管理助手整理汇报、发送交互卡片或调用 `stay_silent` 静默；运行回合硬锁 `write_policy = "read_only"`（回调附带 `match_reasons` 命中标签），并支持 `unknown`/`error` 升级后由助手发起带飞书确认按钮的筛选脚本修复提案。
- **支持事件目录（全量 33 种，两种模式共用）**：
  - **GitHub 事件（23 种）**：原有 12 种（`issue.opened`、`issue.labeled`、`issue.closed`、`issue.commented`、`pull_request.opened`、`pull_request.ready_for_review`、`pull_request.merged`、`pull_request.closed`、`pull_request.review_submitted`、`workflow_run.completed`（携带动态 `run_name` / `display_title`、`schedule_guard_fallback` 与 `bot_dispatched`）、`workflow_job.completed`、`release.published`）+ 扩展 11 种个人协作高频事件（`pull_request_review_comment.created`、`pull_request.synchronize`、`pull_request.review_requested`、`pull_request.labeled`、`pull_request.assigned`、`pull_request.edited`、`pull_request.reopened`、`issue.assigned`、`issue.edited`、`issue.reopened`、`check_run.completed`）；对历史别名 `issue_comment.created` / `pull_request_review.submitted` 自动归一到 `issue.commented` / `pull_request.review_submitted` 并去重，避免重复投递；
  - **LaunchPad 平台业务事件（4 种）**：`task.needs_human`（任务停在待人工处理状态、产出 `human_decision` 或 `actions.run_failed` / `event_trigger` 排查提报待人工处理的 Issue，透出根因摘要、动态 `workflow_run_name` 与已建 Issue/PR 链接）、`task.completed`、`review.published`、`board_data.uploaded`；
  - **LaunchPad 平台告警事件（6 种）**：`task.failed`（任务失败）、`ci.failed`（CI 失败）、`ci.recovered`（CI 恢复，仅针对此前曾失败的运行）、`approval.tightened`（审批策略影子收紧触发）、`review.pruning.suggested`（检视规则低收益/高噪声修剪建议）、`review.hotspot.concurrency`（热点目录并发预警）。
- **飞书私聊专属个人事件订阅能力（仅 `chat_type === "p2p"` 开放，群聊严格拒绝）**：
  - **动态仓库范围（`project_scope`）**：默认 `selected`（显式勾选项目，兼容存量配置）；私聊支持设为 `all_accessible`（此时允许 `projects: []`），实时按「本人当前具备访问权限的项目 ∩ 当前飞书应用允许的组织范围」动态解析——新接入授权仓库自动生效，被撤权或移出组织范围时即时停止命中，绝不跨组织泄露；群聊传入 `project_scope: "all_accessible"` 将被服务端严格拒绝（`403`）。
  - **6 项个人关联筛选（`personal_filters`）**：支持 `mentions_me`（正文/评论 `@我` 或所属 GitHub Team 提及）、`review_requested_for_me`（请求我或所属 Team 检视）、`assigned_to_me`（指派给我）、`codeowner_me`（变更路径命中目标 PR 基准分支的 `CODEOWNERS`，按需懒加载且无该条件时零 GitHub API 开销）、`authored_by_me`（我创建的 PR/Issue 动态，评论/检视事件按原作者判定）与 `exclude_self`（排除本人触发的回声，开启正向条件时默认启用）。多项正向条件之间为 **OR** 关系（任一命中即带出全部命中标签），与事件类型、通用 `filters` 和可选 `filter_script` 为 **AND** 关系；群聊传入 `personal_filters` 严格拒绝（`403`）。
  - **GitHub 身份绑定前置校验**：启用任一正向个人筛选条件前，控制面实时校验当前用户已绑定 GitHub 身份，未绑定时返回 `400 github_identity_required` 并引导前往「个人设置 → 身份与绑定」（`#/identity`）完成绑定。
- **基础粗筛 + 可执行筛选脚本（QuickJS WASM）+ 护栏（两种模式共用）**：
  - **基础结构化粗筛（零 LLM 成本）**：当 `project_scope = "selected"`（所有群聊及按项目选择的私聊订阅）时必须声明明确的 `projects`（拒绝空列表或通配符）与 `events`；支持按 `workflow`（支持 `*`/`?` 通配符）、动态 `workflow_run_name` 通配符（如 `L3 UI E2E*`）、`job_name`、`branch`、`base_branch`、`conclusions`、`trigger_events`（`schedule` 等效匹配定时 Actions 兜底运行）、`exclude_bot_dispatched`、`labels_any`/`labels_none`、`authors`、`assignees`、`path_patterns`（兼容行内评审评论路径 `path`）、`keywords_any`、`exclude_actors`、`task_outcomes`、`task_sources`、`review_conclusions`、`board_sources` 与 `rule_ids` 组合过滤；
  - **可选可执行筛选脚本（`filter_script`，纯 JavaScript ES2020+ / QuickJS WASM 沙箱）**：支持编写 `function filter(event, helpers)` 返回四态结果 `{ decision: 'ignore' | 'match' | 'unknown' | 'error', reason, tags? }`（脚本文本 ≤ 16 KiB、单事件 ≤ 128 KiB、16 MiB 内存、512 KiB 栈深、50–100 ms CPU 时间的指令级硬中断、零文件/网络/env/定时 I/O，内置 `helpers.glob`/`pathGlob`/`anyPathMatch`/`hasLabel`/`includesAny` 等纯计算函数，并基于统一单一事实源 Event JSON Schema 编写与静态检测按需依赖如 PR `changed_files`）。`ignore` 直接拦截（0 LLM 成本）；`match` 进入对应模式的护栏放行；在 `assistant_readonly` 模式下，`unknown` 与 `error` 会携事件全文、当前脚本、诊断理由/报错行号与对应事件 JSON Schema 交给助手，允许助手通过近 7 天试跑验证脚本补丁并发送飞书交互确认卡片（「应用更新后的筛选脚本」受控按钮，点击时严格校验点击者本人的真实管理权限与版本一致性后落库）；脚本异常在两种模式下均受同错指纹折叠与每日错误升级上限熔断保护（`max_script_error_escalations_per_day`，默认 5 次/天，超限停止自动升级并通知维护人）；
  - **聚合/静默/配额护栏与 7 天试跑**：支持幂等去重、聚合窗口（`aggregate_ms`，直发模式上限 24 小时、助手模式上限 1 小时）、静默时段（`quiet_start`/`quiet_end` + IANA 时区，支持 `defer` 顺延汇总或 `drop` 丢弃）、冷却时间（`cooldown_ms`）、每日触发配额（`max_triggers_per_day`，直发默认 100 / 上限 500，助手默认 20 / 上限 200）以及零 LLM 成本、零外部 API 的近 7 天历史事件四态 `preview_dry_run`（扫描最新 500 条事件，回显四态分布、个人命中标签、逐条理由与报错行号；若勾选 `codeowner_me` 或遇到旧历史行缺少个人字段，会显式返回告警说明）。
- **双视角管理入口、权限边界与抗 Prompt Injection 红线**：
  - **会话视角**：在「飞书会话」（`#/conversations/<chat-id>`）展开「事件订阅」面板，或从「个人设置 → 我的飞书」（`#/identity/feishu`）对应个人私聊或已启用群条目点击「事件订阅」直达（`#/conversations/<chat-id>?section=subscriptions` 自动展开），统一列出挂载在该会话上的直发通知与助手分析订阅，支持一键套用「全仓 GitHub @我与待检视直发提醒」（仅私聊）、「CI/任务失败直发告警」或「关键 PR/CI 助手汇报」模板、配置仓库范围（私聊可选 `all_accessible`）、勾选 33 种事件类型、配置私聊 `personal_filters`（未绑定 GitHub 时行内引导前往 `#/identity`）、基础粗筛与可选 QuickJS 筛选脚本（含 16 KiB 实时字节计数、四态模板与联动刷新「所选事件 JSON Schema 与 helpers 参考」）、近 7 天四态试跑、暂停/恢复/编辑/删除、跨项目直达链接以及展开「投递记录」抽屉（直发模式展示 `notification_outbox` 状态/`incident`/`parent_id`/静默顺延，助手模式展示四态徽标、命中标签、脚本标签与报错行号；超级管理员对他人私聊仅提供只读查看与「停用（管理员）」应急停用）；
  - **项目视角**：在项目「定时与通知 → 飞书通知」（`#/projects/<id>/schedules`）查看并管理所有包含本项目的统一飞书事件订阅（与会话视角实时同步），同时向本人展示可覆盖当前项目的私聊 `all_accessible` 订阅（标记「全部有权限项目」徽标与个人筛选摘要，仅本人可见、项目视角下只读展示并支持暂停/恢复/删除或跳转「会话视图」编辑，不向项目内其他成员暴露他人私聊订阅）；行内清晰展示投递模式徽标（「直发通知 · 0 AI 成本」/「助手分析汇报」）、脚本徽标、跨项目标注与「会话视图」跳转链接，新建时提供「失败时通知」（直发模式）与「关键变更助手汇报」（助手模式）常用模板，支持展开全量 33 种事件、可选 `filter_script`、发送时刻预测与近 7 天零 LLM 成本试跑；
  - **对话管理**：群聊助手、私聊管理助手与 Web 管理助手统一通过 `conversation_subscriptions` 管理两种模式（群内 `@bot` 仅限本群绑定 `scope` 内的项目，不可启用 `all_accessible` 与 `personal_filters`；私聊与 Web 管理助手可通过 `action: "groups"` + `group_id` 代管本人有权管理的群订阅，并可直接用自然语言为本人飞书私聊创建全仓 GitHub `@我`、请求 Review、指派或 `CODEOWNERS` 订阅，默认优先选用零 AI 成本 `direct_template`；私聊订阅严格归属本人并受组织专属应用范围隔离）；
  - **严格只读唤醒回合（`write_policy = "read_only"`）**：外部 Issue/PR/CI 日志均为不可信数据，`assistant_readonly` 唤醒的群聊/私聊助手回合硬锁只读——仅提供只读查询、只读分析、飞书卡片与 `stay_silent`，禁止调用 `conversation_subscriptions`、`github_write`、改配置、建/改任务、执行助手电脑命令或访问 SSH/项目密钥；投递前两种模式均实时重验权限，失权/解绑/移出范围自动暂停订阅（`authority_revoked`；`all_accessible` 订阅仅在私聊归属失效或账号/绑定撤权时自动暂停，单个仓库撤权仅即时剔除该仓而不误暂停全仓订阅）。

## 4. 项目视角：飞书通知、目的地与补发（`direct_template`）

在项目「定时与通知 → 飞书通知」（`#/projects/<id>/schedules`）中，可按项目维度统一管理指向本项目的全部飞书事件订阅（与上方第 3.1 节及飞书会话「事件订阅」面板为同一份数据，任一侧修改即时同步）：

- **快捷模板与全量事件**：默认提供「使用失败时通知模板」（`direct_template` 零 AI 成本直发，勾选 `task.failed`、`ci.failed`、`ci.recovered`）与「使用关键变更助手汇报模板」（`assistant_readonly` 只读助手分析）；编辑器顶部默认展示核心告警事件，并可展开勾选全部 33 种 GitHub 与平台事件、配置可选 QuickJS `filter_script` 与近 7 天试跑。
- **飞书目的地**：直接在编辑器中选择本人已绑定且可读本项目的私聊，或本人有权管理且范围覆盖本项目的飞书群；保存时自动关联目标会话与目的地，每次发送前都会重新核验绑定与项目权限。`list_schedule_destinations` 为每个目的地返回 `chat_id` 和 `name`（群名，或私聊对象的飞书名字；还没读到时为 `null`），管理助手按名称称呼会话，原样展示 `chat_id`，不当作密钥遮盖。
- **聚合、静默时段与预测**：支持配置聚合窗口（合并短时间内的同 `incident` 事件并自动通过 `parent_id` 串联故障恢复通知）、IANA 时区、静默时段与策略（`defer` 顺延或 `drop` 丢弃），并提供「假设此刻收到事件」的预计发送时间预览与近 7 天历史事件零 LLM 成本试跑。
- **发送记录与人工补发**：页面独立展示触发记录、通知发送明细与审计；直发模式在网络波动时自动退避重试，结果不确定的项标记为 `unknown` 停止自动重发，供人工核对后再决定是否沿用原幂等键显式补发；存量旧版通知订阅在升级启动时自动无损迁移为 `direct_template` 模式，保留原有 ID、版本、游标与历史记录。

## 5. 统一项目自动化规则引擎、离线建议与统一运行台账

在独立项目设置类别 **「自动化规则」（`#/projects/<id>/automation`，旧 `schedules?tab=events` / `roles?tab=manager` / `basic?tab=events` / `triggers` 均自动重定向）**，以及管理助手、授权飞书群聊助手与 Agent API v1（`automation_rules_*`、`rule_suggestion_*` 与兼容 `event_trigger_*` 工具），项目管理员可统一管理覆盖 **23 类事件**（5 类 Webhook/CI/看板事件 + 18 类 Issue/PR/Actions 业务事件）的自动化规则，按显式优先级单次匹配去重并路由至零 LLM 确定性脚本、确定性 AI 任务、兜底 AI 分派（`dispatch_ai`）或静默忽略：

- **统一收编与单次匹配去重**：原 `standing_rules`、项目策略开关（`review_issues`、`review_pull_requests`、`review_pr_updates`、`review_issue_updates`、`review_pr_discussion`、`actions_failures_enabled`）与 `project_event_triggers` 收编至同一优先级规则表，按 `priority ASC` 顺序单次匹配结算（命中首个结算出口后停止继续匹配，彻底消除同一 `workflow_run` 等 Webhook 同时扇出至多条触发器与 `ActionsFailures` 的重复处理）；6 条预置内置规则可随时启停但不可删除，并与项目策略开关双向同步。
- **支持事件源**：
  - **CI / Webhook / 看板类（5 类）**：`workflow_run`（`completed`）、`workflow_job`（`completed`，含 5 级 `workflow_path` 零 API 回填）、`status`（Commit Status）、`check_run`（`completed`）与 `board_data.uploaded`（反自递归）。
  - **业务分派与 Actions 失败类（18 类）**：覆盖 `issue.opened`、`issue.updated`、`issue.mention`、`issue.labeled`、`issue.linked_pull_request`、`pull_request.opened`、`pull_request.synchronize`、`pull_request.updated`、`pull_request.mention`、`pull_request.labeled`、`pull_request.checks_failed`、`pull_request.conflicted`、`pull_request.patrol`、`review.published`、`development.stopped`、`release.manual`、`actions.run_failed` 与 `schedule.due`；支持按 `labels_any`、`labels_none`、`actor`、分支/工作流通配符与可选 QuickJS `filter_script` 过滤。
- **0 LLM 离线规则建议与统一运行审计台账**：
  - 后台纯 SQL 作业持续分析近 14 天（受项目 `trajectory_days` 约束时自动按可用窗口计算并标注 `window_days`）非开发 AI 分派历史，命中 ≥ 10 次且同决策一致性 ≥ 98% 时生成待采纳规则建议；在「自动化规则」页顶部以独立建议卡片呈现历史命中次数/窗口、样本事件链接/ID、一致性指标、预计节省 AI 次数与建议 `GithubPermissionGrant` 中文权限徽章，支持**一键采纳**（显式执行双重封顶校验，超限时禁用采纳并写明原因；防止经助手优化转正后重复采纳）、**驳回**（7 天冷却）与**「与管理助手讨论优化」**（携带 `suggestion_id` 打开管理助手继续微调并干跑验证，最终经 `rule_suggestion.adopt` 统一转正）；规则或策略变更时自动失效过期建议。
  - `list_automation_runs`（与 REST `GET /api/agent/v1/projects/:project/automation-rules/runs`）提供统一规则运行审计台账，将规则命中、跳过、确定性脚本执行、失败直转兜底与 AI 分派合并呈现且不重复计数。
- **Webhook 订阅前置体检（Preflight）**：对于 GitHub App 安装的仓库，`list_event_triggers`、`event_trigger.save`、`event_trigger.resume` 与控制台「自动化规则」页面会自动校验安装档案是否已订阅 `workflow_job` / `workflow_run` / `status` / `check_run` Webhook 事件；若启用了对应事件触发器（或在新建/编辑表单中选中该事件）而 GitHub App 尚未勾选对应回调事件，页面与接口回执会显式提示 `*_webhook_missing` 并指引前往 GitHub App 开启订阅并同步安装档案。
- **四种执行出口（`action_mode`）**：
  - `script`（**确定性脚本 · 0 LLM 成本**）：在无权隔离的 QuickJS WASM 沙箱中执行 `async function run(event, ctx)`，支持受控异步宿主 SDK（`ctx.helpers`、`ctx.github.read`、`ctx.github.graphql`、`ctx.github.write`、`ctx.workflow.dispatch`、`ctx.board.write`、`ctx.log`、`ctx.rule`），返回 `done` / `skip` / `escalate`。其中只读通道与平台统一 GitHub 只读代理共用单仓安全校验：`ctx.github.read` 支持单仓相对 REST `GET` 与强制限定 `repo:<owner>/<repo>` 的 `/search/{issues,code,commits}` 查询；`ctx.github.graphql(query, variables?)` 仅对单仓 GitHub App 安装令牌开放只读单仓查询（拒绝一切 mutation/subscription 与跨仓查询，`bot_account` 用户级令牌默认 fail-closed 拒绝并可通过 `/search/issues` 兜底）；内置 `pr_gate_auto_merge` 模板已兼容主仓与个人 Fork PR。适用于 PR 门禁绿灯锁 `sha` 自动合入、状态打标、数据归档等高频确定性场景，成功路径零大模型调用、零任务开销；单次执行硬限额为源码 ≤ 32 KiB、内存 ≤ 16 MiB、纯 JS CPU ≤ 500 ms、墙上时间 ≤ 30 s、最多 20 次读（`read` 与 `graphql` 合并计次）与 5 次写，彻底禁用 `fetch`/`fs`/`process`/`setTimeout`/`eval`/`Function`/`import()`。控制台脚本编辑器内置 SDK 契约查阅面板（`describe_automation_script_sdk` / `GET /api/events/automation-script-sdk`，模板插入复用同一服务端模板源）、近 7 天零写入试跑预览（`preview_event_trigger_script`，逐条展示 `outcome` 与 `planned_writes` 而不发任何写请求）、版本历史逐行 Diff 查看与一键回滚。
  - `task`（**确定性 AI 任务**）：规则命中后跳过 AI 分派直接创建 `task.request` 通用任务，适合结构化分析、复现、PR 检视或受控代码修复。
  - `dispatch_ai`（**转交 AI 分派**）：将命中事件及可选提示词投递至自动化规则与 AI 分派层，由 AI 结合仓库上下文与页面底部的「兜底 AI 分派策略提示词」综合判断下一步动作。
  - `ignore`（**静默忽略**）：命中后仅记运行账本 `ignored`，不触发任何脚本、任务或模型调用。
- **统一 GitHub 权限模型、双重封顶与显式展示**：
  - 所有事件触发规则统一声明 `{ github_write_tier: "none" | "comment" | "issue" | "develop" | "merge", capabilities: [...] }`（向下兼容历史 `writes` 数组；历史仅传 `writes: ["github"]` 默认安全收敛至 `issue` 档位而不再隐式放行 `merge`）。
  - **保存期双重封顶**：保存规则时，控制面强制校验规则声明权限同时满足 `<= 项目 capability_ceiling` 且 `<= 操作人或飞书群绑定自身的 GitHub 写档位`（超限返回 `capability_ceiling` 或 `event_trigger_actor_tier_insufficient`）。
  - **运行期实时封顶**：无论是确定性脚本的 `ctx.github.write` 还是触发出的任务 `github_write`，运行期始终按 `min(项目 capability_ceiling, 规则 github_write_tier)` 实时封顶，并完整复用 `src/github/write.ts` 的 `auto_merge_policy`、Merge Queue `enqueuePullRequest`、`.github/workflows/` 红线与幂等去重台账。
  - **显式中文权限清单**：控制台规则列表、表单实时预览，以及管理助手与飞书群聊助手创建/修改规则的回执中，均强制以中文完整展示当前规则的 GitHub 写档位、专项能力与生效约束（`permission_display.summary_zh`）。
- **脚本失败直转 `dev` 兜底、防重回执与受控自愈闭环**：
  - 当确定性脚本运行异常、超时、非法返回、出现未处理的宿主 API 报错或主动返回 `escalate` 时，经同错指纹折叠（`skipped_script_error_folded`）与每日上限熔断（`skipped_script_error_circuit_open`）后，**直转执行层 `dev` 任务兜底**（跳过 `dispatch_ai`，规则支持可选 `fallback_role`，默认 `dev`），并在任务输入注入 `script_fallback_context`（含精确 1-indexed 行号、脱敏栈帧、事件 JSON Schema、以及从 `github_writes` 账本读取的**本次运行已成功写入回执 `write_receipts`** 以防重复发评或重复写状态）；兜底任务严格继承原规则权限，绝不扩大。
  - 仅在脚本失败兜底任务中向执行角色开放受控工具 `automation_script_assist`，强制落地 **5 条防扩权硬边界**：① 强绑定持久化 `task.source_rule_id`，拒绝操作其他规则；② 物理字段白名单仅接受 `{ script, summary, expected_revision }`，绝不接收或改动任何权限、过滤条件或护栏字段；③ 必须依次通过语法/32 KiB/禁用 API 校验、失败事件 dry-run 重放转绿与近 7 天历史样本 dry-run 无回归对比；④ 支持 `auto_apply`（默认）、`propose_only`（留存候选待人工审批应用）与 `disabled` 三档模式，受单规则每日自动改写上限（默认 3 次/天）与全量审计约束；⑤ 全部历史版本持久化留存在 `automation_script_revisions`，控制台脚本编辑器与版本抽屉及 API（`event_trigger.rollback_script`）均支持查看逐行 Diff 并**一键回滚**至任意历史版本且不改动规则权限与护栏。脚本发生自动修复、产出待审批候选或执行回滚时，控制面同步生成结构化 **脚本自愈变更通知**（包含规则名称、版本变更、变更摘要、明确标注「规则权限与护栏未改变」以及直达 `#/projects/<id>/automation` 的核查/回滚入口），统一展示在控制台操作回执、飞书直发通知卡片（`task.completed` / `task.needs_human`）与飞书群聊任务汇报中。
- **防自递归、幂等去重与预算护栏**：每条规则按 `(trigger_id, dedup_key)` 持久化去重；默认开启 `exclude_bot_dispatched: true`，自动跳过由本仓 AI 任务发起的 `dispatch_workflow` / `github_write` 复测运行（不影响人类手动触发的 `workflow_dispatch`，也**不拦截**内置「定时 Actions 延迟兜底触发」替延迟 `schedule` 发起的周期运行）；同时提供冷却窗口 `cooldown_ms`、每日上限 `max_runs_per_day` 与并发重叠策略（`skip` / `queue`），所有跳过与触发回执均可在页面「最近触发记录」中追踪。对于过滤 `trigger_events: ["schedule"]` 的 `workflow_run` 规则，定时兜底补触发的运行也会等效命中并在任务触发上下文附带 `schedule_guard_fallback: true`，确保与下游 AI 分析及看板回写无缝协作。
- **可选可执行筛选脚本（QuickJS WASM 沙箱四态分流）**：除 `action_mode: "script"` 外，仍支持为任意规则配置前置纯计算 `filter_script`（16 KiB / 50–100 ms 硬中断、零 I/O）在基础粗筛后做四态分流（`ignore` / `match` / `unknown` / `error`），并共享 `describe_event_schemas` 与近 7 天试跑能力。
- **PR 目标透传与受控专项能力**：
  - 针对 `workflow_run`、`workflow_job`、`status` 与 `check_run` 触发器，任务目标模式支持设为 `target_mode: "pull_request"`（与显式 `target_branch` 互斥，不可用于 `board_data.uploaded`），控制面自动解析关联 PR 编号（含兼容 Fork PR 的同 `head_sha` 本地回查），未关联任何 PR 时记 `skipped_no_pr`。
  - 确定性 `task` 规则按需显式绑定专项能力：`review`（发布正式检视）、`actions_rerun`（重跑失败 Actions）、`workflow_dispatch`（需 `issue` 级上限，受非通配符白名单、单任务预算与幂等键约束，配合 `subscribe_event` 实现多轮诊断—重跑闭环）、`board_data`（需人类管理员预配看板数据规则并经 fail-closed 凭据扫描落盘），以及管理员显式授予的 `pull_request`（需项目能力上限 ≥ `develop`，并叠加单活开发锁 `skipped_dev_active`、非 bot PR 禁写 `non_bot_pr_write_forbidden`、冷却/日预算与 `.github/workflows/` 红线保护）。


### 5.1 让正在执行的任务等待

等待 CI 或其他仓库事件时，Agent 可用 `subscribe_event` 登记事件类型（如 `workflow_run`、`workflow_job`、`pull_request`）、结构化过滤提示（如运行编号 `run_id`、`workflow`、`job_name`、`trigger_event`、`created_after`、`head_sha`、`branch`、`object_number`、`action`、`conclusion`）、可选的 QuickJS WASM 确定性筛选脚本 `filter_script` 与 `timeout_seconds`。平台完全按两段确定性流水线匹配任务等待（**零 Manager 大模型兜底**，不向 `dispatch_events` 写入任何核对事件，也不干扰同仓普通 PR/Issue 的常设规则）：

- **结构化快路径**：精确命中直接以 `webhook_matched` 唤醒任务——包含 `run_id` 精确命中时即使 GitHub 对 Fork PR / 手动派发的 `workflow_run`/`workflow_job`/`check_run` 返回空 `pull_requests[]` 也不会被 `object_number` 误拒，且 `pull_request` 的 `action: "merged"` 直接确定性匹配合入关闭事件。
- **可选 `filter_script`（QuickJS WASM 沙箱）**：适合复杂匹配条件（例如按动态 `display_title` 或评论内容过滤），保存前强制在隔离沙箱内完成语法与入口函数校验（≤ 16 KiB、16 MiB 内存、50 ms CPU 时间硬超时、零 I/O），命中时以 `webhook_script_matched` 确定性唤醒任务，`ignore` 静默跳过，`unknown` 或执行报错绝不调用 Manager AI，而是按指纹去重限频将脱敏诊断写入 `last_filter_error`，等待后续精确事件或超时唤醒时一并交付任务自查。

匹配事件或截止时间到达时任务带着 `note`（及超时时的 `last_filter_error` 诊断）恢复，超时后需主动核实结果。等待期间释放执行槽，不调用模型。若分批登记时暂时保留槽位，任务提前提交结果会转入等待，直至监听触发、到期或撤销。

只需稍后复查时可传 `{"events":[],"note":"核对评测结果","timeout_seconds":3600}`。纯定时订阅仅在到点唤醒，绝不参与任何 Webhook 匹配。单次等待为 5 分钟至 7 天，同一任务一次只能设置一个定时，最多连续由 Agent 定时唤醒 3 次。人员手动安排唤醒仍使用原有时间范围。

## 6. 定时 Actions 延迟自动兜底触发（零 AI 成本）

针对 GitHub Actions 原生 `on.schedule` 在高峰期延迟或丢触发的问题，launchpad 在项目「自动化规则」（`#/projects/<id>/automation`，旧地址 `#/projects/<id>/schedules?tab=guard` 自动平滑重定向）内提供开箱即用、默认开启的 **定时 Actions 延迟兜底触发** 能力（也可经管理助手、飞书对话与管理 API 查询和开关；写操作遵循 `schedules.manage` 权限边界，无该权限时页面原位只读展示）：

- **单一事实源自动发现（免手工建任务）**：仅从项目**可信默认分支**自动扫描 `.github/workflows/*.yml`（与 `*.yaml`，不读取外部 PR 或未合入分支，不引入 `.bot/` 私有文件），在项目启用、默认分支 `push` 涉及工作流变更以及周期巡检时自动识别所有声明 `on.schedule`（UTC Cron）的工作流，并自动检查：
  - 是否声明 `on.workflow_dispatch`；
  - `workflow_dispatch.inputs` 是否存在无默认值的必填项（存在时自动跳过并在清单写明缺失默认值的字段名，避免 HTTP 422）；
  - **事件分支一致性（`event_branch_mismatch` 自动安全跳过）**：控制面补触发发送的是**无参 `workflow_dispatch`**（GitHub 自动套用各 `inputs` 声明的默认值）。扫描阶段会对各 job 级 `if:` 表达式分别在 `schedule` 与无参 `workflow_dispatch` 语境下做静态求值对比，一旦检测到二者会执行不同的 job（例如某 job 仅在 `github.event_name == 'schedule'` 或 `github.event.schedule` 时运行、或 `github.event_name != 'schedule'` / 默认 `inputs` 在无参 `workflow_dispatch` 下会误触另一条手动 job；标准去重 `guard` job 除外），即自动标为「事件分支不一致（已跳过）」，既不补触发也不取消原生 `schedule` 运行，并在控制台与管理接口列明冲突 job 名与改造建议（对齐无参 `workflow_dispatch` 与 `schedule` 条件，或拆分无参定时专用工作流）。若分歧仅存在于 step 内部脚本，仍可通过黑名单显式排除；
  - 顶层 `concurrency` 的 `cancel-in-progress`、`queue` 配置及可选的仓库侧 `guard` 守卫；
  - **GitHub 上的启用状态**：每次扫描读取一次各 workflow 在 GitHub 上的状态。GitHub 不运行已停用 workflow 的 `schedule`，也拒绝它的 `workflow_dispatch`（HTTP 422），因此状态为 `disabled_manually`、`disabled_inactivity`、`disabled_fork` 等非 `active` 的 workflow 标为「GitHub 上已停用」，清单、控制台页面与管理查询列出状态和停用时间，不补触发、不记失败。在 GitHub 上重新启用后，下次扫描（默认 30 分钟内）自动恢复托管，停用期间错过的周期不补发。
- **默认开启与细粒度控制**：对已有及新启用项目均默认开启，支持在控制台页面或经管理助手/飞书对话调整：
  - 项目级总开关（默认开启）；
  - 延迟宽限分钟数（默认 **15 分钟**，可调范围 1–720 分钟）；
  - 迟到重复 `schedule` 安全自动取消开关（默认开启）；
  - 单条 workflow 的黑名单排除/恢复（默认全部就绪 workflow 纳入托管）。
- **权限解耦与前置体检**：纯控制面确定性执行，**不创建 LLM 或 `manager.check` 任务（0 AI 成本）**。仅需项目处于启用态、项目能力上限达到「可提 Issue」（`issue`，**无需拉高到「可开 PR」`develop`**）、且 GitHub App 安装具备 `actions: write`（扫描另需 `contents: read`；实时取消/刷新推荐订阅 `workflow_run` 与 `push`）。不满足前置条件时页面与查询接口清晰展示阻塞项与提示，静默降级不刷屏。
- **确定性补触发与双层防重复（绝不双杀/误杀）**：
  - 每个托管 workflow 的 UTC Cron 逻辑周期超过宽限期仍未见 `schedule` 运行时，控制面实时查询 GitHub 确认该周期内既无 `schedule` 运行也无 `queued`/`in_progress` 或已 `success` 的运行、并在发送前再核对该 workflow 在 GitHub 上仍为启用状态后，才确定性调用 `workflow_dispatch` 补触发，并写入 `actions_schedule_guard_dispatches` 与标记为 `source='schedule_guard'` 的 `bot_workflow_dispatches` 记录（仅用于 `run_id` 占坑隔离，不会被事件触发器的 `exclude_bot_dispatched` 误拦，确保下游 `workflow_run` / `workflow_job` AI 分析与看板更新正常执行）。核对时或发送瞬间刚被停用（GitHub 返回 422）的，确认状态后该周期记为「已跳过」（原因 `workflow_disabled`），不记补触发失败。
  - **仓库侧推荐**：周期性、只需测最新一次的 workflow（nightly、每日检查、报告）建议按分支分组、设 `cancel-in-progress: false`、不加 `queue: max`：

    ```yaml
    concurrency:
      group: nightly-${{ github.ref_name }}  # 按分支分组
      cancel-in-progress: false              # 迟到的 schedule 运行排队等待，不取消正在跑的补触发运行
      # 不加 queue: max：默认每组最多一个在等，新的顶掉旧的
    ```

    GitHub 默认每个并发组最多保留一个等待中的运行，新的顶掉旧的，因此不会堆积；`queue: max` 会保留最多 100 个等待中的运行，单次耗时超过定时周期时越积越多，只适合部署、发布、改状态这类每次都必须执行的流程。对缺少顶层 `concurrency`、写了 `cancel-in-progress: true`（或表达式）、写了 `queue: max`（或表达式），以及缺少 `guard` 的 workflow，清单、控制台页面与管理查询都给出建议，控制台页面另附推荐配置片段；`queue: max` 与 `cancel-in-progress: true` 同时出现时两条建议都给出（GitHub 本身也拒绝这一组合）。内置提示词（定时 workflow 延迟推荐）和内置技能 `layered-ci-gates` 给 AI 角色的建议与此一致。
  - **控制面安全取消**：收到同周期迟到的 `event === 'schedule'` 运行（`runB`）时，仅在同时确认同仓、同 workflow、同默认分支、`runB.id !== runA.id`、`runB.created_at` 归属已补触发周期 `[cycleAt, nextCycleAt)`，且**取消前实时回查补触发 `runA` 的 GitHub 最新状态确认仍在排队或运行（`queued`、`pending`、`waiting`、`requested`、`in_progress`）或已 `completed` + `success`** 时才取消 `runB`，处置记录写明所依据的 `runA` 状态（例如使用 `concurrency.queue: max` 的工作流，补触发运行在并发组中排队时为 `pending`）；声明了并发组的工作流在 `runB` 刚创建时先短暂等待 GitHub 完成并发处理再回查 `runA`（未使用 `queue: max` 时，新运行会顶掉组内仍在 `pending` 的 `runA`）；若 `runA` 已被 `cancelled`（例如仓库误配 `cancel-in-progress: true` 导致 `runB` 抢占杀掉 `runA`）、`failure`、`timed_out` 或状态不可确认，绝不取消 `runB`，放行其跑完以杜绝双杀导致零执行。

## 7. 项目交付周报（飞书，零 AI 成本）

项目「定时与通知」（`#/projects/<id>/schedules`）的「飞书通知」页签提供独立的 **「交付周报（飞书）」** 面板（默认关闭）。点击「周报设置与记录」查看目标群、配置和发送结果：

- **周期与目标**：默认每周一 09:00（`Asia/Shanghai`）触发；MVP 支持调整 `weekday`（ISO 星期 1–7）、`send_time`（24 小时制 `HH:MM`）与 `timezone`（IANA，例如 `Asia/Shanghai`），不支持任意 Cron 表达式。启用时必须选择一个**已绑定、启用且可读取该项目（`tasks.read`）**的飞书群；不接受私聊、不接受跨项目群，也不会在失效时自动回退到其他群。统计窗口固定为公开看板同口径的近 7 天滚动观测 + 近 12 周趋势。
- **唯一数据源与脱敏模板**：控制面调用与公开看板相同的 `getRepositoryDeliverySnapshot(7d)` + `getRepositoryDeliveryTimeseries(180d)` + `sanitizeDeliverySnapshotForPublicBoard` 组合入口，只渲染固定中文模板中的白名单聚合计数/比率（漏斗与人类/Bot 分拆、WIP 老化、停留与审阅、冲突、AI 检视、Issue、CI 门禁、AI 投入产出）和最近 12 周摘要，携带 `definitions_version`、统计窗口、项目 `full_name` 与生成时间，并做消息长度上限截断。**不输出** PR/Issue 标题或编号、作者登录名、正文、文件路径、任务 ID、内部 URL、模型成本、`notes`、下钻或导出链接。无观测数据时发送固定空态文案「本周暂无交付效能观测数据」并记为 `empty_data`，不猜测原因、不展示 0 值、不等待数据重试。
- **权限边界**：读取配置、修改配置与「立即发送当前期次」均要求项目 `config.write`；仅有 `tasks.read` 等权限的成员看不到配置详情、群绑定 ID，也无法触发发送（面板对该账号不显示）。**飞书群聊助手一律不可用**：无论绑定自身级别授予什么，群绑定主体执行 `delivery_weekly_report.update` / `delivery_weekly_report.send_now` 会被管理服务拒绝（`403 capability_forbidden`），读取 `get_delivery_weekly_report` 与这两条命令还会在渠道层 `ChannelServiceBindings.checkOperation` 被拒绝（`403 operation_not_allowed`）；控制台会话与个人管理助手不受影响。后台 worker 以控制面内部任务运行，不调用模型、不新增飞书 OAuth 权限或服务身份授权。
- **发送前强制复核与幂等**：每个项目每期（按配置时区计算的周一日期 `period_key`）最多一条运行记录（唯一键 `(repository_id, period_key)`）和一条 outbox 消息（幂等键 `delivery-weekly:<repoId>:<period_key>`），并发 tick/重启不会重复发送。发送前再次复核配置 revision、目标群仍活跃、绑定未更换且启用、项目仍启用/安装有效、群仍可读取该项目（`tasks.read`）；任一失效则记为 `blocked` 并写明稳定原因码（`delivery_weekly_report_binding_unavailable` / `_scope_paused` / `_project_disabled` / `_config_changed`），不发送、不换群。生成快照失败最多重试 3 次（指数退避）后置 `failed`；飞书发送失败沿用既有 outbox 重试与失败状态。`send_now` 手动发送当前期次走同一 protection 与幂等检查，同一期已发送时拒绝重复；**手动发送会占用当前期次**，之后的定时触发遇到已有运行记录会直接跳过（仅快照失败的重试窗口除外），本周不会再自动发送第二张卡片；管理员修复/重选目标后可在同一期次重新触发。面板在后台 worker 未就绪（`worker_available=false`）时禁用「立即发送当前期次」（此时手动发送只会得到 `delivery_weekly_report_worker_unavailable`），并在面板内回显本次手动发送的回执（已入队 / 已在队列中未重复入队 / 稳定原因码）。配置更新、手动发送与每次运行状态变更均写入审计。
- **存储与回滚**：纯加法迁移 `db/migrations/control/0070_delivery_weekly_reports.sql` 新增 `delivery_weekly_report_settings` 与 `delivery_weekly_report_runs` 两表，不改既有表、API 语义、公开看板接口或投影结构；回滚只需删除这两张新表。
## 个人免打扰时段与通知延迟

个人通知只对已验证接收者（服务端确认的 p2p 私聊所有者、活跃用户与绑定身份一致）应用其个人画像的时区与免打扰时段；个人画像时钟与订阅自身的 `quiet_start/quiet_end` 策略时钟分别记录在 `notification_outbox.profile_deferred_until` 与 `policy_deferred_until`，共同窗口取两者并集后的首个可用时刻，无共同窗口时最多 24 小时后重评估而绝不强制发送。延迟不消耗发送尝试、重试预算或通知配额；读取画像失败按 60 秒起的指数退避（最多 6 档）记 `profile_unavailable:*`。画像更新、清空或停用时在事务内只重置 `profile_deferred_until`、清理失败标记并唤醒 worker，保留网络 backoff、租约和订阅策略时钟。定时任务、群通知与安全告警不受个人画像免打扰影响。