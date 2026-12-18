# 定时任务与事件通知订阅

launchpad 区分 **项目定时任务**、**飞书会话定时任务** 与 **事件通知订阅** 三类定时/异步通知能力，职责清晰分离。底层调度与 Outbox 引擎设计见 [持久化调度与事件通知引擎](../design/schedules-and-events.md)。

## 1. 两类定时任务的分工

| 类型 | 挂在哪里 | 执行者 | 结果去向 | 典型场景 |
| --- | --- | --- | --- | --- |
| **项目定时任务** | 项目的「定时任务与通知」页 | 项目 Manager / 项目角色团队 | 留在项目任务记录与 GitHub（如提 Issue、巡检报告），**不发到飞书** | 每天 09:00 巡检 Nightly 指标并提 Issue；每日 02:00 仓库概览看护 |
| **飞书会话定时任务** | 「飞书会话」详情页的「定时任务」折叠面板（从「飞书绑定」直达 `#/conversations/<chat-id>?section=schedules`，或直接对话管理） | 私聊管理助手 / 本群群聊助手 | 直接一次性回复完整最终结果到该私聊或该群（无中途进度播报；无异常时可保持沉默） | 每天早 8 点在群里发项目日报；定期检查 CI，仅失败时提醒 |

## 2. 项目定时任务

在「项目设置 → 定时任务与通知」创建和管理（首屏提供「项目定时任务」与「仓库概览看护」常用模板，高级字段默认折叠；原「定时触发 workflow」固定模板已下线，改为内置零 AI 成本的「定时 Actions 延迟兜底触发」）：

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
- **单次完整输出**：定时任务执行时不提供主动发消息工具（`send_message`），也不会在数据查询或助手电脑排队期间向飞书发送中途进度播报；助手会先完成全部数据拉取与核对，再一次性发出完整最终结果（文本或单张交互卡片）。
- **静默汇报**：在提示词中写明「没有异常就不发消息」时，助手检测到无内容可报会调用 `stay_silent` 记为「无需通知」，不打扰会话。
- **运行边界**：严格在私聊主人当前权限或群绑定权限范围内执行；解绑或群停用时自动暂停。

## 4. 事件通知订阅（发往飞书）

事件通知订阅面向实时告警，在项目「定时任务与通知」页配置（首屏提供「失败时通知」常用模板）：

- **支持事件**：`task.failed`（任务失败）、`ci.failed`（CI 失败）与 `ci.recovered`（CI 恢复，仅针对此前曾失败的运行）。
- **飞书目的地**：直接在编辑器中选择本人已绑定且可读本项目的私聊，或本人有权管理且范围覆盖本项目的飞书群；保存时自动登记，每次发送前都会重新核验绑定与项目权限。`list_schedule_destinations` 为每个目的地返回 `chat_id` 和 `name`（群名，或私聊对象的飞书名字；还没读到时为 `null`），管理助手按名称称呼会话，原样展示 `chat_id`，不当作密钥遮盖。
- **聚合、静默时段与预览**：支持配置聚合窗口（合并短时间内的同类事件）、IANA 时区与静默时段（静默期告警顺延发送），并提供「假设此刻收到事件」的预计发送时间预览。
- **发送记录与人工补发**：页面独立展示触发记录、通知发送明细与审计；网络波动会自动退避重试，结果不确定的项标记为 `unknown` 供人工核对后再决定是否显式补发。

## 5. 项目事件触发 AI 任务（CI/Workflow 与看板数据事件）

在项目的「定时与通知」（`#/projects/<id>/schedules`）页面下方「事件触发 AI 任务」区域（或经管理助手与 Agent API v1 `event_trigger_*` 工具），项目管理员可配置事件驱动的自动化诊断、复现与看板回写规则：

- **支持事件源**：
  - `workflow_run`（`completed`）：按 workflow 文件名/名称、分支通配符（如 `bench-*`）、结论集合（如 `["success", "failure"]`）与触发事件过滤。
  - `workflow_job`（`completed`）：按 workflow（支持 `.github/workflows/*.yml`、文件名或工作流名称）、job 名称、分支通配符与结论过滤。由于 GitHub 真实 `workflow_job` Webhook 载荷不含 `workflow.path`，控制面会在 `workflow_run` 到达时自动缓存 `run_id -> workflow_path` 映射并结合派发台账与工作流名称做零 API 自动回填，确保配置 `.github/workflows/*.yml` 的 `workflow_job` 规则与 `subscribe_event` 均可直接命中。
  - `board_data.uploaded`：在 GitHub Actions OIDC 或 AI 任务向 `$BOARD_DATA_DIR` 成功写入文件后按路径前缀、规则 ID 与来源（`oidc` / `task`）触发（自动拦截同规则自递归）。
- **Webhook 订阅前置体检（Preflight）**：对于 GitHub App 安装的仓库，`list_event_triggers`、`event_trigger.save`、`event_trigger.resume` 与控制台「事件触发 AI 任务」页面会自动校验安装档案是否已订阅 `workflow_job` / `workflow_run` Webhook 事件；若启用了 `workflow_job` 触发器（或在新建/编辑表单中选中 `workflow_job`）而 GitHub App 尚未勾选 `Workflow job` 事件，页面与接口回执会显式提示 `workflow_job_webhook_missing`（及 `workflow_run_webhook_missing`）并指引前往 GitHub App 开启订阅并同步安装档案，或改用 `workflow_run`。
- **防自递归、幂等去重与预算护栏**：每条规则按 `(trigger_id, dedup_key)` 持久化去重；默认开启 `exclude_bot_dispatched: true`，自动跳过由本仓 AI 任务发起的 `dispatch_workflow` / `github_write` 复测运行（不影响人类手动触发的 `workflow_dispatch`，也**不拦截**内置「定时 Actions 延迟兜底触发」替延迟 `schedule` 发起的周期运行）；同时提供冷却窗口 `cooldown_ms`、每日上限 `max_runs_per_day` 与并发重叠策略（`skip` / `queue`），所有跳过与触发回执均可在页面「最近触发记录」中追踪。对于过滤 `trigger_events: ["schedule"]` 的 `workflow_run` 规则，定时兜底补触发的运行也会等效命中并在任务触发上下文附带 `schedule_guard_fallback: true`，确保与下游 AI 分析及看板回写无缝协作。
- **最小权限窄授权与多轮受控重跑**：事件触发任务以项目服务身份运行，禁止自动授予代码写权限（`pull_request`），按需显式绑定两项窄写入权限：
  - `workflow_dispatch`（需 `issue` 级能力上限，无需 `develop`）：通过 `dispatch_workflow` 工具仅允许触发规则白名单中的非通配符 workflow 与允许分支，并受不可变单任务次数预算（`max_dispatches`，1–20，默认 3）和幂等 `key` 约束；配合 `subscribe_event`（支持 `job_name`、`trigger_event`、`created_after` 过滤）释放执行槽位等待重跑完成，支持多轮诊断—重跑—收敛闭环。
  - `board_data`（需人类项目管理员预先在「接入与对外 → 公开看板」配置 AI 任务看板数据写入规则）：通过 `write_board_data` 工具向限定 `path_prefix` 与非可执行数据扩展名写入分析产物，经 fail-closed 密钥/私钥/预签名 URL 扫描后落盘并立即触发关联自定义静态标签重建。


## 6. 定时 Actions 延迟自动兜底触发（零 AI 成本）

针对 GitHub Actions 原生 `on.schedule` 在高峰期延迟或丢触发的问题，launchpad 在项目「定时与通知」（`#/projects/<id>/schedules`）内提供开箱即用、默认开启的 **定时 Actions 延迟兜底触发** 能力（也可经管理助手、飞书对话与管理 API 查询和开关）：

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

## 个人免打扰时段与通知延迟

个人通知只对已验证接收者（服务端确认的 p2p 私聊所有者、活跃用户与绑定身份一致）应用其个人画像的时区与免打扰时段；个人画像时钟与订阅自身的 `quiet_start/quiet_end` 策略时钟分别记录在 `notification_outbox.profile_deferred_until` 与 `policy_deferred_until`，共同窗口取两者并集后的首个可用时刻，无共同窗口时最多 24 小时后重评估而绝不强制发送。延迟不消耗发送尝试、重试预算或通知配额；读取画像失败按 60 秒起的指数退避（最多 6 档）记 `profile_unavailable:*`。画像更新、清空或停用时在事务内只重置 `profile_deferred_until`、清理失败标记并唤醒 worker，保留网络 backoff、租约和订阅策略时钟。定时任务、群通知与安全告警不受个人画像免打扰影响。
