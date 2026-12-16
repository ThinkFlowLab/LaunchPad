# 持久化调度与事件通知引擎

本文说明项目定时任务、飞书会话定时任务与事件通知订阅的持久化调度、受控触发契约、预算控制与 Outbox 投递设计。功能与用法见 [定时任务与事件通知订阅](../features/schedules-and-notifications.md)。

## 1. 持久化调度模型（`src/schedules/`）

调度系统由 PostgreSQL 事务、唯一逻辑触发键与租约共同保障幂等性与崩溃恢复。计划、Occurrence、业务运行、订阅、事件、通知 Outbox 与预算计量都以 PostgreSQL 为准；SQLite 只保留同步读者仍需要的 `schedules` 整表副本（接入计划同步查找项目的计划）；定时 tick、发送前的目的地复核、看护接口与任务列表都读 PostgreSQL（W11c、W11f）。启动时 SQLite 旧表若有 PostgreSQL 缺少的行则拒绝启动，否则删除。

- **统一时间解析（`nextTime`）**：预览接口与后台 Worker 共用同一计算器，支持标准五段 Cron 与固定周期、IANA 时区和有效期 `[start_at, end_at)`；夏令时跳过不存在的本地时刻、重复时刻仅取首次 UTC 映射。
- **Occurrence 幂等与租约**：
  - 每个逻辑触发点以 `UNIQUE(schedule_id, logical_key)` 持久化为一条 `schedule_occurrences` 记录，保存当时的计划 revision、配置和授权快照；
  - 生成 Occurrence 时以 `FOR UPDATE SKIP LOCKED` 锁住计划行，逻辑键冲突即跳过，多个控制面不会重复生成；Worker 以 `FOR UPDATE SKIP LOCKED` 加条件更新认领带过期时间的租约，预算范围用事务级咨询锁，崩溃后过期租约由新 Worker 接管，旧租约提交的结果一律拒绝；
  - 遗漏策略默认 `misfire = skip`（60 秒宽限期），可选 `once` 补跑单次，绝不回放历史积压；`run-now` 携带独立幂等键产生实例且不移动周期游标。

## 2. 受控业务触发契约（`ControlledTrigger`）

- **`ScheduleService.register(workflow, handler)`**：所有项目定时处理器必须显式注册（当前生产注册 `manager.check`）。处理器在 Occurrence 所在的 PostgreSQL 短事务内以 `occurrence_id` / `run_id` 持久化业务运行并返回真实状态，严禁在事务中发网络请求或调用模型；事务外的后续动作作为返回值里的 `committed` 步骤，由 Worker 在提交后执行。锁顺序固定为 Occurrence、计划、预算范围。`manager.check` 在同一事务内写入分派事件，事务回滚时事件一并撤销，不再经过交接表。
- **`authorizeAction` 运行期重验**：业务运行在每次模型/工具动作前调用 `ScheduleService.authorizeAction`，复核原始快照、当前授权（个人计划检查本人，项目服务计划检查服务身份 + 显式委托 + 维护人状态）、安装范围与累计预算；任何一项失效即暂停或终止。
- **执行身份解析**：新计划的 `owner_id`/`maintainer_id` 为 `self`、个人计划 `actor_id` 为 `self`、项目计划 `actor_id` 为 `auto` 时，由 `resolveIdentities` 统一展开，`schedule.register` 与 `preview_schedule` 共用。`auto` 指项目第一个仍在维护的服务身份，没有时 `schedule.register` 调用 `createProjectServicePrincipal` 新建；`preview_schedule` 在 SAVEPOINT 内同样新建并完整校验（授权、委托、维护人与执行范围），随后回滚，返回 `service_identity.created_on_register`，不留下任何身份、授权或审计记录。`grants()` 遇到不属于本项目的执行身份报 409 `project_service_identity_missing`（detail 说明 `auto`），与真正停用的服务身份 `service_paused` 区分；用 409 是因为控制台计划面板把 403 当作访问权限失效。
- **防重叠与项目任务衔接**：`manager.check` 到期写入 `schedule.due` 分派事件——计划已有明确指令时直接发起 `task.request` 报告任务，否则交由项目 Manager 决策；当 `parameters.mode === 'overview_caretaking'`（已在 `ScheduleService.validatePlan` 白名单校验，不新增独立调度工作流类型）时，在短本地事务内先检查 `project_caretaking_settings.enabled`（关闭则返回 `cancelled` 且不入队）与同仓活跃评估去重键，再零远程调用写入默认指向只读 `caretaking.evaluate` 的 `schedule.due` 事件并按规则直接入队；同一计划仅在已有未结束到期或处于活跃执行/排队/运行态等待（`queued`、`preparing`、`running`、`implementing`、`validating`、`publishing`、`result_ready`、`retry_wait`、`waiting_coordination`、`waiting_event`、`waiting_pr_head`）的任务时将新到期记为 `skipped / overlap`。停滞在待人工介入状态（`waiting_permission`、`waiting_configuration`、`waiting_environment`、`waiting_publication`、`needs_replan`、`needs_help`、`paused`）的旧任务不再永久阻塞后续周期；新周期正式分派时同事务自动将旧周期停滞于 `waiting_permission`/`waiting_configuration`/`waiting_environment`/`needs_replan`/`needs_help` 的任务标为 `cancelled`（`obsolete_superseded`）并清理权限等待与残留租约（`paused` 与 `waiting_publication` 保留原态供人工处理）。

## 3. 会话定时任务（`src/channels/schedules.ts`）

- 与项目定时任务解耦，挂在飞书私聊或已绑定群上，以 `(schedule_id, logical_key)` 持久化去重在 `channel_schedule_runs` 中。`channel_schedules` 支持 `cron`、`interval_ms` 与可空 `run_at`（epoch ms）三选一互斥，`state` 包含 `active`、`paused`、`completed`、`deleted`。
- **一次性定时（`run_at`）生命周期**：
  - `parseOneShotTime`（`src/schedules/time.ts`）统一解析正整数毫秒时间戳、显式带偏移 ISO 8601 或按任务 `timezone` 解析的本地时刻字符串（沿用与 `nextTime` 一致的 DST 缺口拒绝与折叠取首次语义），拒绝过去或非法时间（`channel_schedule_run_at_past` / `channel_schedule_run_at_invalid`）。
  - `tick()` 在 `FOR UPDATE` 事务内认领一次性定时触发时立即将 `next_at` 置为 `NULL`（防多实例重复触发）；超出 10 分钟宽限期则同事务记 `skipped / channel_schedule_missed` 并将计划置为 `completed`。
  - 定时运行正常结束（`completed` / `silent`）时，仅当计划仍为 `active` 且 `revision` 未变、`trigger='timer'` 时原子将计划转入 `completed`（若运行中助手改期/暂停/删除了计划则不覆写）；手动 `runNow` 不推进计划状态；遭遇 `transient` 临时故障且计划未被改写时沿用 1–30 分钟指数退避重试直至成功完结；非临时故障或重启 `recover()` 恢复中断时将原 `next_at IS NULL` 的未改写一次性计划转入 `paused` 并记录原因，避免残留无触发时间的 `active` 僵尸行。对 `completed` 计划不可直接暂停/恢复（`409 channel_schedule_completed`），编辑设置新的未来 `run_at` 或切换为循环节奏时自动重新激活。
- **计划变更与在途运行守卫解耦**：`guard()` 与 `guardDelivery()` 仅校验本次运行本身有效（`run_id` 与 `chat_id` 匹配、执行期 `run_state='running'`、投递前校验 `turn` 状态）以及当前聊天权限边界未变化（私聊校验 `chat`、`owner` 与 `authorization_revision`，群聊校验 `chat`、绑定启用/可用、`binding_revision` 与 `fence`），不再因 `schedule.revision` 递增或计划被修改/暂停/删除而强杀已在途的本次运行或阻断其最终结果投递；`retry()` 与自动完成均带 `state='active' AND revision=?` 条件，绝不篡改已变更的新计划。同时 `src/management/presentation.ts` 将 `channel_schedule_changed`、`channel_schedule_run_inactive`、`channel_stopped` 纳入 `turnControlFault`（`serviceFailureCategory` 返回 `null`），避免控制态中断触发 `system` 级「群聊助手异常告警」。
- 群定时运行启动即占住该群会话并补核验授权人权限，期间到达的群消息按回合消息并入机制自然衔接，不另起冲突回合。
- 无论群聊还是私聊定时任务，执行回合均禁用 `send_message` 并解除助手电脑排队提示与中途 `stage` 投递通道，确保单次定时运行仅向飞书发送一条完整最终结果（文本或单张卡片），或在允许且无异常时经 `stay_silent` 静默结束。
- 三个入口共用同一套群定时记录与运行路径：控制台 API（`list/create/update/remove`）、会话助手的 `conversation_schedules`（私聊与群聊均可直接管理本会话定时，含私聊定时回合自身；群定时以绑定主体为作者），以及管理助手的 `group_schedules`（`ChannelSchedules.managed`）。`group_schedules` 只是控制台 API 的对话封装：`groups` 列出当前用户可管理的已启用群（与控制台同一 `manage` 判定，带群名），其余动作直接调用控制台方法并由工具读取当前 revision；私聊定时器不经此工具。仅当当前用户至少能管理一个已绑定群时才提供该工具。工具契约与提示词均明确引导一次性检查/提醒优先使用原生 `run_at`。

## 4. 事件订阅与通知 Outbox

- **事件源原子落库**：任务失败（`task.failed`）由 PostgreSQL 触发器与业务状态同事务写入事件 Outbox；CI 失败（`ci.failed`）与恢复（`ci.recovered`，仅限此前存在故障）在 Webhook 验签事务内入队。
- **游标推进与聚合静默**：消费事件时，订阅游标推进与通知 Outbox fan-out 同事务提交。事件序号在提交前分配，较大的序号可能先于较小的可见，因此写事件的触发器持有事件流共享咨询锁，fan-out 先短暂取得排他锁并读出当前最大序号作为上界，游标只推进到上界为止，不会越过仍未提交的事件；同一 run/incident 在聚合窗口内合并，后续恢复消息以 `parent_id` 关联原通知；命中静默时段则顺延至窗口结束（预测接口 `preview_subscription` 复用同一 `quietUntil` 逻辑）。
- **投递状态机与多级预算**：
  - 通知 Worker 认领租约调用 `ChannelAdapter.send`（复用稳定逻辑消息键），区分 `pending`、`sending`、`sent`、`retry`、`unknown`、`dead`、`blocked`。网络中断或租约过期可能已跨过外部提交边界，统一记为 `unknown` 停止自动重发，仅在人工显式确认接受可能重复送达后沿用原幂等键补发。
  - 发送前每次均重验目的地绑定、安装与权限，暂停或更新订阅立即阻断旧 `pending`/`retry` 消息。
  - 预算按 **计划/订阅 → 项目 → 租户** 三层取交集（并发上限、每日次数、通知每分钟速率与单次最长时长），按逻辑日 UTC 桶计量，重试不刷新当日预算。

## 5. 项目事件触发 AI 任务与防自递归（`src/triggers/`、`src/tasks/workflow-dispatch.ts`）

- **持久化规则与去重账本**：`project_event_triggers`（单项目最多 20 条，含 `event_type`、完整校验后规范 `spec`（过滤条件、防自递归与预算护栏、任务模板、窄写权限 `writes`、`workflow_dispatch_policy`、`board_data_rule_ids`）、项目服务身份 `actor_id`、`grant_snapshot`、状态 `state` 及乐观锁 `revision`）与 `project_event_trigger_runs`（`UNIQUE(trigger_id, dedup_key)`，记录 `created` 与所有跳过状态：`skipped_bot_dispatched`、`skipped_cooldown`、`skipped_budget`、`skipped_overlap`、`skipped_disabled`、`skipped_auth`；其中并发防重叠仅统计真正活跃执行/排队/运行态等待的任务，不因旧任务停滞在 `waiting_permission`、`needs_help`、`paused` 等人工停滞态而永久卡死触发器）。管理面经 `event_trigger.*` 与 Agent API v1（`event_trigger_list` / `event_trigger_save` / `event_trigger_control`）维护，保存时强制校验项目服务身份（支持 `"auto"` 复用或创建）并禁止在事件触发规则中配置 `pull_request` 写权限；绑定 `board_data` 时校验人类管理员身份及引用的 `public_board_task_data_rules` 归属本仓。每次触发在一个 PostgreSQL 事务（或上传回执事务的保存点）里先 `FOR UPDATE` 锁触发器行，再做去重、冷却、日预算与并发计数，任务、运行记录与 `last_triggered_at` 一起提交，同一触发器的并发触发依次进行，不会超出预算或并发上限。
- **Webhook 与看板上传双源评估及 `workflow_job` 元数据回填（`workflow_run_metadata`）**：
  - GitHub 真实 `workflow_job` Webhook 载荷仅含 `workflow_job.run_id` 与 `workflow_job.workflow_name`，不包含 `workflow.path`；`src/app/webhook-delivery.ts` 在异步处理投递时先调用 `recordWorkflowRunMetadata` 将每个 `workflow_run`（`requested`/`in_progress`/`completed`）的 `(repository_id, run_id) -> (workflow_path, workflow_name, trigger_event, head_branch)` 写入有界清理表 `workflow_run_metadata`（14 天 + 每仓上限 2000 条，随项目登记级联删除）。
  - 随后在 `evaluateWebhookEventTriggers`（`workflow_job.completed`，去重键 `workflow_job:<job_id>`）、`matchWebhookSubscriptions`（`subscribe_event` 与 Manager fallback 核对）及 `matchBotDispatchedWebhook`（`run_id IS NULL` 回退关联）三个消费方统一调用零外部 API 的 `resolveWorkflowJobMetadata`，按 `payload.workflow.path` → `workflow_run_metadata(run_id)` → `actions_schedule_guard_dispatches(dispatch_run_id)` → `bot_workflow_dispatches(run_id)` → 无歧义唯一 `workflow_name`（`actions_schedule_guard_workflows` / `workflow_run_metadata`，重名时 fail-closed 不猜）五级链解析 `workflow_path`、`workflow_name` 与 `trigger_event`，既保证 `.github/workflows/*.yml` 过滤准确命中，也避免非 `workflow_dispatch` 的 job 被误判为 bot 触发。
  - `listEventTriggers`、`saveEventTrigger` 与 `controlEventTrigger` 统一返回 `preflight`（`account_type`、`workflow_run_webhook_ok`、`workflow_job_webhook_ok`、`warnings`），读取 `installed_repositories` / `github_installations` 缓存的订阅事件列表（不强迫全平台默认订阅高噪声 `workflow_job`），在激活或编辑 `workflow_job`/`workflow_run` 触发器而 App 未订阅对应事件时产出 `workflow_job_webhook_missing` / `workflow_run_webhook_missing` 告警。
  - `src/app/webhook-delivery.ts` 在项目策略启用时调用 `evaluateWebhookEventTriggers` 匹配 `workflow_run.completed`（去重键 `workflow_run:<run_id>:<run_attempt>`）与 `workflow_job.completed`（去重键 `workflow_job:<job_id>`）。
  - `ingestBoardDataViaOidc`（OIDC 上传，与上传回执同一 PostgreSQL 事务）与 `executeTaskBoardDataWrite`（AI 任务写看板，回执提交后）在写入成功后调用 `evaluateBoardDataUploadedTriggers`（去重键 `board_data:<upload_id>`），且若写入任务的来源触发器与目标规则相同则无条件按 `skipped_bot_dispatched`（`self_trigger`）拦截防自递归。
- **反自递归台账（`bot_workflow_dispatches`）**：`executeTaskWorkflowDispatch`（受控 `dispatch_workflow` 工具，`source='task'`）、`github_write`（`source='github_write'`）与 `ActionsScheduleGuard`（`source='schedule_guard'`）共用 `recordBotWorkflowDispatch` 落库记录 `(repository_id, task_id, source, key, workflow, ref, run_id, dispatched_at)` 以避免 204 反查互相误认 `run_id`。后续 Webhook 到达时 `matchBotDispatchedWebhook` 先按精确 `run_id` 命中并立即放行 `source='schedule_guard'`（同时在 `run_id IS NULL` 回退关联中排除 `source='schedule_guard'`），确保 `exclude_bot_dispatched: true` 精确跳过 AI 任务复测防自递归，而**不拦截**人类手动 `workflow_dispatch` 与定时兜底补触发运行；且 `evaluateWebhookEventTriggers` 通过 `findScheduleGuardFallbackByRunId` 识别定时兜底运行，使只过滤 `trigger_events: ["schedule"]` 的 `workflow_run` 规则也能命中兜底运行并在 `facts` 注入 `schedule_guard_fallback: true` / `schedule_guard_cycle_key` / `schedule_guard_dispatch_id`。
- **事务内原子建任务与多轮等待衔接**：命中规则后在事务内复验服务身份有效权限，随后直接插入 `kind='task.request'` 通用任务、写入 `task_authorizations`（关联服务主体 `tasks.write`）、授予 `task_write_grants` 并把结构化 `trigger` 事实与不可变 `workflow_dispatch_policy` / `board_data_rule_ids` 写入 `task.input`，事务提交后回调唤醒 `TaskEngine.tick()`。任务内可通过增强后的 `subscribe_event`（新增可选 `job_name`、`trigger_event` 与 `created_after` 过滤，含 15 秒时钟漂移容差）在每次 `dispatch_workflow` 后进入 `waiting_event` 释放执行槽位并在重跑完成时自动唤醒，形成多轮“诊断 → 重跑 → 收敛 → 回写看板”闭环。


## 6. 定时 GitHub Actions 延迟自动兜底引擎（`src/actions/schedule-guard*.ts`）

控制面内置独立确定性后台服务 `ActionsScheduleGuard`，零模型调用、零 `manager.check` 任务开销，复用 `GitCache`、`GitHub` 最小权限令牌并与 `bot_workflow_dispatches` 按 `source='schedule_guard'` 区分隔离（不触发事件触发器反自递归拦截）：

- **可信默认分支扫描与 YAML 解析（`schedule-guard-parser.ts`）**：
  - 仅读取默认分支最新提交 SHA（严禁读取外部 PR 或未合入分支）；优先命中控制面本地 `GitCache`（零额外 GitHub API 调用），未命中时回退至固定提交 SHA 的 `GET /contents/.github/workflows?ref=<sha>` + 不可变 `snapshotBlob`，并在提交 SHA 未变时直接短路跳过文件拉取。
  - 使用 5 段 UTC POSIX Cron 解析器（兼容 `0`/`7` 周日、`JAN-DEC`/`SUN-SAT` 与多 `on.schedule` 合并时间轴），精确计算逻辑周期 `[cycleAt, nextCycleAt)`，并对周期短于宽限期的高频 Cron 按 `now - grace` 连续停摆窗口收敛，防止漏检或风暴补发。
  - 自动识别 `on.workflow_dispatch`、无默认值的 `required: true` inputs（自动跳过防 422）、**job 级事件分支一致性（`event_branch_mismatch`）**、顶层 `concurrency.cancel-in-progress`（`false` / `true` / `expression` / `unset`）与仓库侧 `guard` 提示，生成结构化就绪状态与仓库侧推荐建议。其中事件分支检测通过有界 GitHub Actions 表达式部分求值器，将每个 job 级 `if:` 分别在 `schedule`（`github.event_name='schedule'`、`inputs.*=null`、单/多 cron `github.event.schedule`）与无参 `workflow_dispatch`（`github.event_name='workflow_dispatch'`、`inputs.*` 与 `github.event.inputs.*` 套用声明的默认值、`github.event.schedule=null`）两种语境下按三值/符号化简并比对结果；对可证明等价的分支（如仅在非空手动 `inputs` 传入时启用额外 job 或 `skip_*` 默认 `false`）零误报放行，对分歧 job（分类为 `schedule_only` / `dispatch_only` / `event_divergent`，排除仅做 `workflow_dispatch` 去重检查的标准 `guard` job）以 fail-closed 方式落库到 `event_branch_mismatch_jobs_json`，在补触发与迟到取消链路均自动跳过；老库升级新增该列时自动重置 `scan_needed=1, last_scanned_sha=NULL, next_scan_at_ms=0` 触发立即全量重扫。
- **持久化存储与配置版本隔离（`schedule-guard-storage.ts`）**：
  - `actions_schedule_guard_settings`（默认无行即 `enabled=1, grace_minutes=15, cancel_late_duplicate=1, excluded_workflows=[]`，计入 `ManagementService.revision()` 乐观锁）、`actions_schedule_guard_state`（运行时扫描游标、单写租约、默认分支、权限与 Webhook 快照，不污染配置 revision）、`actions_schedule_guard_workflows`、`actions_schedule_guard_dispatches`（`UNIQUE(repository_id, workflow_path, cycle_key)`）与 `actions_schedule_guard_cancels`（`UNIQUE(repository_id, late_run_id)`）；所有表均纳入 `deleteProjectRecords` 清理清单。
  - `activated_at_ms`、`first_seen_at_ms` 与 `github_enabled_at_ms` 共同构成基线护栏（叠加滞后上限），防止首次启用、开关重开、workflow 在 GitHub 上重新启用或长期停机恢复时对历史周期产生补发风暴。
  - `actions_schedule_guard_workflows.github_state` / `github_state_at` 记录 workflow 在 GitHub 上的状态及其 `updated_at`（未在 GitHub 列表中出现时为 `NULL`）。每次扫描（含默认分支 SHA 未变而短路跳过文件拉取的扫描，因为启用/停用不产生提交）调用一次 `GET /actions/workflows`（每页 100 条，最多 3 页）整体刷新；读取失败时保留原值。状态由非 `active` 变回 `active` 时写入 `github_enabled_at_ms`，停用期间错过的周期不再补发。仓库没有定时工作流时不发该请求。
- **确定性补触发与最小权限令牌**：
  - 常驻读客户端仅请求 `{ metadata: 'read', contents: 'read', actions: 'read' }`；前置条件校验项目启用、总开关开启、项目能力上限达 `issue`（与 `workflow_dispatch` 写档位一致，无需 `develop`）且安装具备 `actions: write`，缺项时仅更新前置体检并静默降级。
  - 超过宽限期且未见周期内 `schedule` Webhook 记录时，先实时拉取默认分支最近 runs 确认周期内无 `schedule` 运行（含已失败运行，避免与 CI 失败分析冲突）且无 `queued`/`in_progress` 或已 `success` 运行。存储状态为非 `active` 的 workflow 在本地就绪判断与补触发巡检中直接跳过（零 GitHub 调用、不写周期记录）；其余 workflow 在发送前以 `GET /actions/workflows/:file` 再核对一次状态，已停用则记 `skipped / workflow_disabled` 并更新存储状态。随后原子写入 `inflight` 账本与 `bot_workflow_dispatches(source='schedule_guard')`（既隔离 204 反查 `run_id` 又放行下游 AI 事件触发器），按需通过 `github.withPermissions({ actions: 'write' })` 签发短时写令牌调用 `POST /actions/workflows/:file/dispatches`（带 `return_run_details: true`，204 时反查补填 `run_id`）并立即吊销写令牌。补触发返回 HTTP 422 时先回查该 workflow 状态：确认非 `active` 则把周期改记 `skipped / workflow_disabled`、删除这次被拒的 `bot_workflow_dispatches` 记录并更新存储状态；否则仍记 `failed` 并请求重扫。
- **Webhook 衔接与防双杀安全取消**：
  - `src/app/webhook-delivery.ts` 在投递完成事务前调用 `scheduleGuardWebhook`：默认分支 `push` 涉及 `.github/workflows/` 时标记立即重扫；`workflow_run` 收到 `schedule` 运行时，若归属已补触发周期 `[cycleAt, nextCycleAt)` 且 `runB.id !== runA.id`，入队 `actions_schedule_guard_cancels(decision='pending')` 并唤醒 `ActionsScheduleGuard` 异步核验（正常准点 `schedule` 则直接记为 `schedule_observed`，后续宽限期零 API 调用）。
  - 异步取消处理器按 fail-closed 顺序执行：① 实时核验 `runB` 仍未完成且同仓、同默认分支、`event === 'schedule'`、严格落入 `[cycleAt, nextCycleAt)`；② 若工作流声明了并发组（`concurrency.group`，或 `cancel-in-progress: true`/表达式）且 `runB` 刚创建则做短时 settle 等待——`cancel-in-progress` 会取消运行中的 `runA`，未使用 `queue: max` 时新运行也会顶掉组内仍在 `pending` 的 `runA`；③ **取消前强制实时回查 `runA`（`GET /actions/runs/:runAId`）**，仅当 `runA.status` 为 `ACTIVE_RUN_STATUSES`（`queued`、`pending`、`waiting`、`requested`、`in_progress`，与补触发前的周期核验同一集合）或 `completed` 且 `conclusion === 'success'` 时才签发短时 `actions: write` 令牌调用 `POST /actions/runs/:runBId/cancel`；若 `runA` 为 `cancelled`、`failure`、`timed_out`、其他非成功状态或不可确认，则一律放行 `runB` 并落库审计（`preserved_run_a_cancelled` / `preserved_run_a_failed` / `preserved_run_a_unconfirmed`），彻底杜绝双杀。
- **统一管理面与助手接入（`schedule-guard-management.ts`）**：
  - 通过管理服务暴露 `get_actions_schedule_guard`、`list_actions_schedule_guard_dispatches` 查询与 `actions_schedule_guard.update`、`actions_schedule_guard.scan` 命令（操作名命中 `schedules` 资源权限分类，自动复用于控制台「定时与通知」页、管理助手与飞书群聊助手）。
