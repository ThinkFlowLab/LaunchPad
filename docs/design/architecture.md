# 系统总体架构与安全边界

本文从系统视角说明 launchpad 的整体服务拓扑、模块职责、隔离边界与凭据安全模型。面向用户的部署与运维操作见 [部署、升级与运维](../features/deployment-and-operations.md)。

## 1. 服务拓扑

系统以 Docker Compose 编排静态核心服务，并由 `manager` 按需动态管理项目电脑与助手电脑容器：

```mermaid
flowchart LR
  User["Browser / GitHub / Feishu / External Client"] --> Edge["HTTPS Reverse Proxy or Cloudflare Tunnel (edge net)"]
  Edge --> Webhook["webhook gateway (edge + control net)"]
  Webhook --> Bot["bot control-plane :8791 (ClusterManager + ClusterHub)"]
  Bot --> BotData["bot-data: trajectories + blobs + git-cache"]
  Bot --> Pg["PostgreSQL (database)"]
  Init["db-init"] --> Pg
  Manager --> Pg
  NodeAgent --> NodePg["Node PostgreSQL (database)"]
  Bot --> Manager["local manager (local node, control net + Docker socket)"]
  Bot --> Searx["searxng (search net, outbound to search engines)"]
  Bot --> Crawl["crawl4ai (webread net, outbound to public pages)"]
  NodeAgent["remote node-agent (Linux Docker hosts, outbound WS / <=25s HTTPS long-poll)"] --> Bot
  Relay["bot-ssh-relay (single Go binary, outbound WS /cluster/nodes/ws)"] --> Webhook
  Manager --> ProjComp["Local Project / Assistant Computers (UID 10001)"]
  NodeAgent --> RemoteComp["Remote Project / Assistant Computers (local Docker + SyncClient + UDS model proxy)"]
```

| 服务 | 源码目录 | 核心职责 |
| --- | --- | --- |
| `bot`（控制面） | `src/`、`static/`、`public-board/`、`relay/` | 单一业务端口 `8791` 统一承接管理 API、控制台静态页、OAuth/App 回调、GitHub/飞书 Webhook、公开看板、文件同步网关（`/sync/*`）、静态 `bot-ssh-relay` 二进制下载（`/relay/download/*`、`/relay/checksums.txt`）与节点接入总线（`/cluster/nodes/*`）；承担全部认证授权、事件分派、任务调度、集群路由与助手租约、模型网关、GitHub 发布与存储持久化。 |
| `postgres` | `docker/compose*.yaml` | 中心实例分别存放控制面和 Manager 数据库，远端节点使用各自独立的 Manager 数据库。 |
| `db-init` | `src/db/` | 中心一次性初始化服务，准备应用角色、数据库、扩展及挂载子目录。业务表迁移由导入命令或各应用启动时执行。 |
| `manager` / `node-agent` | `manager/` | **唯一挂载本地 Docker socket 的计算面服务**（永不暴露 Docker TCP）。单机部署运行 `manager/main.mjs` 作为内置 `local` 节点；分布式扩展节点复用同一镜像运行 `manager/node-agent.mjs`（`ComputeDriver` Linux Docker 实现，预留 `host` 返回 501），通过主动反向 WS / 长轮询接入控制面，保留本机 manager 数据库（PostgreSQL `bot_manager`，节点部署自带一个 PostgreSQL 容器）、容器与预编译镜像缓存。 |
| `runner` | `runner/` | 预装在项目/助手电脑镜像内的常驻守护进程（`runner/daemon.mjs`），经每容器隔离挂载的 UDS（`/run/bot-runner/runner.sock`，带一次性 Bearer 令牌鉴权，容器间及非 `manager` 服务均不可见）提供统一 HTTP/1.1 + WebSocket 线协议，进程内直接执行命令（异步流式 + 心跳 + HTTP 长轮询降级）、文件/二进制流、Git、Harness 与 inotify 邮箱唤醒，并维护本地 journal；`runner/runner.mjs --stdin` 保留供本地开发与 `docker exec` 大载荷兼容回退使用。 |
| `webhook`、`tunnel` | `webhook/`、`tunnel/` | 边界转发网关与可选 Cloudflare Tunnel；`tunnel` 仅位于 `edge` 网络，只能经 `webhook` 到达 `bot:8791`，无法触及 `manager`。`webhook` 除转发普通 HTTP 请求外，还按严格路径白名单转发 `Upgrade` 连接（`/cluster/nodes/ws`、`/api/agent/v1/events/ws` 对应 `Upgrade: websocket`，`/cluster/nodes/ssh-tunnel` 对应 `Upgrade: bot-ssh-tunnel`）到固定上游 `bot:8791`，拒绝任意其他升级路径；对严格匹配 `POST /hooks/github/<48-hex>/<48-hex>` 且携带合法 GitHub 必需头（`x-github-delivery`、`x-github-event`、`x-hub-signature-256`）且正文不超过 2 MiB 的投递，`webhook/spool.mjs` 先直转 `bot:8791`（默认 6 秒首包超时，留足余量低于 GitHub 10 秒投递上限，可通过 `BOT_WEBHOOK_UPSTREAM_TIMEOUT_MS` 调整）原样透传 `2xx`/`3xx`/`4xx`（不改变正常语义），仅在上游连接/超时故障、返回瞬态 `502`/`503`/`504` 或正文收全后上游未应答前发送方先断开时将原始路径、白名单头与逐字节原始 body 原子落盘至独立持久卷 `webhook-spool:/spool`（保持 `read_only: true`、UID `10001`、不加入 `database` 网络且不挂载 `bot-keys` 或任何业务卷）并在连接仍存活时返回 `202 Accepted`（容量/条数/每分钟速率超限、未启用暂存或落盘失败时 fail-closed 返回 `503`）；后台单飞串行按 FIFO 原样重放（附 `x-launchpad-edge-replay: 1`，收到 `2xx` 或终态 `4xx` 立即删除，网络错误或 `5xx` 执行 1s–15s 有界指数退避并按 24 小时 TTL 淘汰，同一队头连续 5 次返回非网关 HTTP `500` 类错误且队后仍有待重放条目时将其后移队尾避免单条毒丸阻塞全队，而连接错误与 `502`/`503`/`504` 停机窗口始终保持严格 FIFO），内部 `8794` 端口额外提供非敏感 `GET /spool` 计数观测。`docker/compose.yaml` 支持通过 `BOT_WEBHOOK_IMAGE_TAG` / `BOT_TUNNEL_IMAGE_TAG`（默认回退 `BOT_IMAGE_TAG`）将边缘服务与控制面发版周期解耦。网关与控制面（`src/server.ts`）的接收时限相同：请求头 10 秒，整个请求 120 秒，让 5 MiB 的图片上传经较慢的隧道也能传完；改动时两处一起改。 |
| `searxng` | 第三方镜像 SearXNG（`ghcr.io/thinkflowlab/mirror/searxng`，固定 digest） | 助手 `web_search` 工具背后的元搜索服务（#1533）：只在 `search` 网络上，这个网络里只有 `bot`；不发布端口，也到不了 `manager`、`webhook`、`tunnel`。它自己出网请求各搜索引擎，以非 root 用户、只读根文件系统运行并有资源上限。`bot` 不依赖它启动，它不可用时工具只返回错误。 |
| `crawl4ai` | 第三方镜像 crawl4ai（`ghcr.io/thinkflowlab/mirror/crawl4ai`，固定 digest） | `web_read` 工具背后的网页读取服务：用无头 Chromium 打开公开网页并转成 Markdown。只在 `webread` 网络上，这个网络里只有 `bot`；不发布端口，也到不了 `manager`、`webhook`、`tunnel`。以非 root 用户、只读根文件系统运行并有资源上限，凭 `key-init` 生成的 API 令牌接受请求。`bot` 不依赖它启动，它不可用时工具只返回错误。 |

> 第三方镜像和四个核心镜像的基础镜像只从本组织的 GHCR 镜像仓库 `ghcr.io/thinkflowlab/mirror` 拉取，引用时带上固定 digest。由 `.github/workflows/mirror.yml` 从上游按 digest 原样复制，Docker Hub 不可用或限流时，构建、测试和部署都不受影响。

> 四个核心常驻服务（`bot`、`manager`、`webhook`、`tunnel`）在 `docker/compose.yaml` 中统一启用 `init: true`，且各进程在收到 `SIGTERM`/`SIGINT` 后立即关闭空闲 HTTP keep-alive 连接、经有限排空后主动收口并在 `stop_grace_period` 之前自主退出，避免升级重建时因连接滞留触发 Docker `SIGKILL`。`bot` 在关闭前先做最多 40 秒的安全停机（运行停在模型请求之前并保存，见 [部署与运维](../features/deployment-and-operations.md#安全停机更新前暂停在途工作)），并在关闭阶段显式 `terminate()` 所有池化 Worker（事件过滤沙箱、确定性脚本沙箱与公开看板脱敏 Worker）；同时在 `docker/compose.yaml` 中默认注入 `MALLOC_ARENA_MAX=2` 与可覆写的 `NODE_OPTIONS=${BOT_NODE_OPTIONS:---max-old-space-size=4096}`，控制多线程与 WASM 场景下的 glibc 碎片与 V8 老生代水位。版本更新则在重建之前显式执行安全停机，因为重建会先停 `manager` 及其项目电脑。

## 2. 核心设计原则

1. **控制面是唯一权威与凭据边界**：
   - GitHub App 私钥、机器人 Token、模型长期 API Key、OAuth Secret、飞书凭据与项目环境密钥（`project_secret_variables`，绑定 `project-secret:<var_id>` AAD）全部使用 **AES-256-GCM（`SecretBox`）绑定记录 AAD** 密封在控制面，绝不进入项目电脑、助手电脑、浏览器响应或日志。
   - 项目容器与助手容器内仅能通过短期受限机制访问外部能力：所有平台模型调用、受控 SSH、项目环境密钥与容器只读 GitHub 代理请求统一经控制面只读挂载的 Unix Domain Socket 透传网关（`/run/model-gateway/gateway.sock`）分别持短期运行令牌（`rrt_…`、`rsg_…`、`rsec_…`、`rgh_…`）访问，容器内仅运行内存态回环转发桥与进程校验代理，长期模型 API Key、项目密钥明文与看板构建所用的真实 GitHub 安装令牌永不落盘进容器，在 `egress=false` / `NetworkMode: none` 下同样可用；GitHub 写入经控制面 `github_write` 执行，AI 任务与助手提示词统一引导在满足需求时优先使用平台统一 GitHub 工具（`github_read`/`github_search`/`read_job_log`/`download_artifact`/`fetch_github_media`/`github_write`）以纳入整体配额池。
2. **授权收敛与失败关闭**：
   - 任何外部输入（Issue/PR 文本、仓库文件、`.agents/skills/`、模型输出、飞书卡片参数）均视为不可信数据，不能扩大工具集、权限或改变平台规则。
   - 权限计算在控制面每次落库或外部写入前按实时授权、项目能力上限（`capability_ceiling`）、任务写授权（`task_write_grants`）与 GitHub App 安装范围取交集。
   - **项目删除栅栏（`src/projects/registry.ts`、`src/projects/removal.ts`）**：删除项目的第一步是在 PostgreSQL 把 `repositories.removing_by` 设为执行删除的引擎实例 ID（`markRemoving`，先 `FOR NO KEY UPDATE` 锁登记行；已有标记时返回 `409 repository_deleting`，同一项目同时只有一个删除）。凡是为项目开始新工作的写事务——任务认领（`claimQueuedTask`）、环境操作登记（`queueOperation`，删除自身的 `delete` 操作除外）、节点绑定与工作卷登记（`ensureRepositoryBinding`、`ensureNodeVolumes`）——都先在本事务里 `SELECT removing_by … FOR SHARE`（`removalMark`），有标记就不开始。共享锁与标记的更新锁互斥，所以先拿到共享锁的工作在标记写入前已提交，删除随后停用策略、取消任务、停电脑时一定能看到它；标记提交后开始的工作一定读到标记。各进程的同步路径（项目服务的重启、刷新与控制台写接口）读身份目录里的 `removing_by`，目录随 `NOTIFY identity` 重载。删除失败时在 `finally` 里清除本实例的标记（策略保持停用）；删除进程崩溃留下的标记由项目服务下一次对账按引擎实例的咨询锁判定持有者已不在后清除（`clearAbandonedRemovals`）。
3. **短事务入站解耦与幂等外发**：
   - **GitHub Webhook（`src/app/webhook.ts`、`src/app/webhook-processor.ts`、`src/app/webhook-delivery.ts`）**：HTTP 入站路径（`acceptWebhook`）严守「零外网调用、单次短事务确认」——验签、大小与结构校验通过后，大正文先异步写盘，随后在单次 PostgreSQL 短事务内原子完成去重（先插入 `processed_deliveries` 回执，并发重复投递在唯一键上等待后判为重复）、归档（`deliveries`）、即时失败关闭安全吊销（OAuth 吊销、成员移除、安装停用/删仓、仓库转私有——复用外层事务先无锁检查，仅在 `installed_repositories` 存在 `private = false` 行时加 `FOR UPDATE` 更新并通知变更）、卸装集成状态清理（先于队列锁执行）与按需持久化收件入队（`webhook_inbox`，按单调自增 `seq` 与分车道 `queue_key` 建序）并立即返回 HTTP 200。其中 `enqueueWebhookInbox` 直接复用外层事务连接（零嵌套 `SAVEPOINT`），并在提交前的最后一条单语句 CTE 内原子完成 `pg_advisory_xact_lock`、`INSERT ... RETURNING` 与 `pg_notify`，`claimWebhookHead` 同样收口为单语句 CTE 自动提交，最大限度压缩 `webhook_inbox:<queue_key>` 事务级咨询锁持有区间。
     - **无消费事件入队前裁剪与 CI 中间态快路径**：所有合法投递均照常记录 `processed_deliveries` 去重回执与 `deliveries` 审计归档，但对确认无任何下游 Phase B 消费者需要的投递跳过写入 `webhook_inbox`：① 未在当前账号登记的仓库（`repository_id IS NULL`）仅在存在活跃 `installed_repositories` 记录且发生可见性变化、或配置了独立公开看板域名且仓库通过 `publishedRepositories` 核验归属当前账号并符合公开看板发布条件（排除他账号已登记仓或安装受限仓）且命中 `classifyBoardWebhook`（`workflow_run` 要求 `action='completed'` 或无 `action` 时 `workflow_run.status='completed'`）或经 `extensionTriggersMatchWebhook` 精确匹配到对应 `action` 的启用公开看板扩展规则时才入队，其余未登记仓库的 CI 噪声不再堆积在 `account:<id>` 队列；② 已登记仓库上，`workflow_run` 仅对 `completed` 归为 `always`、对 `schedule`/`workflow_dispatch` 归为 `when_enabled`（保留 `actionsScheduleGuard` 兜底），`check_run` 仅对 `completed` 归为 `always`；其余中间态/无消费事件（非 `completed` 的 `workflow_job` / `check_suite` / `check_run`、非定时/手动派发的 `workflow_run.requested`/`in_progress`、`ping`、停用项目上的 `workflow_job.completed` 等）仅在发生可见性变化、命中已启用公开看板扩展规则，或项目启用且存在**精确匹配当前事件类型与 `action`**（复用 `matchesTaskWaitEventAndAction` 与活跃 `project_event_triggers` 判定）的动态订阅时才入队；未入队的已登记 `workflow_run`/`check_run` 中间态走 Phase A 轻量快路径，直接内联更新 `workflow_run_metadata`（同值 1 小时内免写堆）与 `commit_checks`，跳过 `webhook_inbox`、队列咨询锁与完整 Phase B 扇出。
     - **分车道隔离、CI 亲和分片并行、交互优先与松散索引扫描**：`webhook-processor.ts` 的 `webhookQueueKey` 将同一仓库（或账号）的投递按事件语义拆分为三条逻辑车道——高优交互车道（`:interactive`，含 `issues`/`issue_comment`/`pull_request`/`pull_request_review`/`pull_request_review_comment`/`pull_request_review_thread`，单仓严格 FIFO）、中优常规车道（`:default`，含 `status`/`push`/`release`/`label`/`repository` 等，单仓严格 FIFO）与低优高频 CI 车道（`:ci`，含 `check_run`/`workflow_job`/`workflow_run`/`check_suite`）。对高流量的 `:ci` 车道，按提交/运行亲和键（`ciWebhookAffinityKey`：优先 `head_sha`，其次 `workflow_run.id`/`workflow_job.run_id`、`check_suite.id`/`check_run.check_suite.id`、`check_run.id`/`workflow_job.id`）经 SHA-256 稳定哈希拆分为 `N = 8` 个子泳道（`repo:<id>:ci:0..7` / `account:<id>:ci:0..7`，缺亲和字段时回退 `:ci`），使同提交/同运行的全部 CI 事件继续同片 FIFO 有序、不同提交/PR 的 CI 事件跨片并行；`webhookQueueLane`、`webhookQueuePriority`、`isLowPriorityWebhookQueue` 与 `runtime-health.ts`（`ready_heads_by_lane`）统一兼容识别 `:ci` 与 `:ci:<shard>`，升级前遗留的未分片 `:ci` 与旧无后缀键（`repo:<id>` / `account:<id>`，最低优先级）均平滑排空不卡顿。`WebhookProcessor` 默认并发提升至 `8`（`DEFAULT_WEBHOOK_CONCURRENCY = 8`），并通过 `reservedHighPriorityWebhookSlots` 为高优车道保留专用槽位（并发 `2..3` 留 1 槽、并发 `>= 4` 留 2 槽；默认并发 8 时至多 6 个 CI 分片并行，始终为 `:interactive`/`:default` 保留 2 槽零饥饿）；`findReadyHeads` 通过递归 CTE 在部分索引 `webhook_inbox_queue_open(queue_key, seq)` 上执行松散索引扫描（复杂度 $O(K \log N)$），按车道优先级与到达序排序。同一 `queue_key` 内继续保持严格 FIFO 与 PostgreSQL 事务级咨询锁，同时认领同一车道的消费者只有一个能拿到队头租约。语句快照可能早于取得咨询锁的时刻，故 `claimWebhookHead` 的物化 CTE 只选队头 `seq`，在 `UPDATE` 目标行上判断待处理时间或租约是否到期。并发写入提交后，PostgreSQL 会按该行的新版本复核条件，避免覆盖有效租约、跳过退避或重新认领已结束的投递。
     - `webhook-delivery.ts` 的 `processWebhookDelivery` 处理单次投递：并行读取投递行与项目行、预检后并行读取可见性/收件状态/项目策略并向下游复用同一 `policy` 对象（避免单条投递多次重查 `policies`）；预扇出阶段并行执行调度守卫、运行元数据、PR 指标与审批门禁（`pr-metrics` 在获取仓级 `pr-metrics:<repo>` 咨询锁之前即对 GitHub Actions `check_suite.completed` 等无操作事件零查库短路，且 `ensureDeliveryHealthRow` 复用已读行消除重复查库），并行构建不可变 `NormalizedWebhookContext`（`src/events/webhook-intake.ts`，单次查 `workflow_run_metadata` 与 `actions_schedule_guard_dispatches` 并透传避免二次回查）；对 CI 车道事件（`check_run`/`workflow_job`/`check_suite`/`workflow_run`）进一步并行扇出互不依赖的订阅匹配、分派入队（`steward_branch_health` 首次建行以分支咨询锁 + `ON CONFLICT` 防并行分片冲突）、事件触发/Actions（`action_mode='script'` 规则按触发器 ID 先经进程内队列限流再在独立预留连接上持 PostgreSQL 会话级咨询锁 `trigger_script:<trigger_id>` 串行化准入/执行/落库且不持数据库长事务，保障单进程与多控制面进程并行分片下的冷却与每日预算语义）、频道事件流（`appendPlatformEvent` 单语句 CTE 持共享锁直写 `channel_event_feed`）与个人代理评估（每日配额在 `pd-quota:<delegate_id>` 短事务咨询锁下原子复核），且所有并行扇出统一使用 `Promise.allSettled` 等待全部已启动分支收口后再抛出首个异常（绝不在兄弟消费者仍在途时提前释放车道、`activeItems` 或 `workingForProject()`），最后在单条数据修改 CTE 内原子完成 `deliveries` 响应写回与 `webhook_inbox` 完成标记（非 CI 事件保持顺序执行，重试时按任务唯一键与事件键找回已建任务，消费者按返回结果唤醒调度守卫、安排合入分支清理）。
     - 同车道更早投递处于重试退避时该车道后续投递严格队头等待不超车、同仓其他车道与其他仓库零阻塞；瞬时错误（GitHub 5xx/429/408/流控、网络超时、句柄/内存不足）永不转为终态 `failed`，始终保持 `pending` 持续退避重试并完整遵循 GitHub `Retry-After`（默认上限 24 小时，无 `Retry-After` 时指数退避封顶 15 分钟），仅永久不可恢复错误（无效 JSON、缺失/损坏正文、非瞬时 4xx）或意外非瞬时故障达上限后收敛为终态 `failed`；崩溃重启自动将遗留 `processing` 行复位 `pending` 续跑（租约过期后其他消费者也可接管队头），并接入 `SafeShutdown` 暂停/恢复与项目删除等待链路。
   - **飞书入站（`src/channels/service.ts`、`src/channels/storage.ts`）**：HTTP 与长连接接收同样坚持零外网调用短事务写入 `channel_inbox` 后立即确认，按 `(connector_id, event_id)` 与 `(connector_id, dedup_key)` 双唯一索引点查去重，并通过局部索引 `channel_inbox_active(created_at) WHERE state IN ('queued','submitted')` 消除后台轮询对历史收件表的全表扫描。
   - 对 GitHub 与飞书的外部副作用均采用持久 Outbox + 稳定幂等键 + 未知结果对账（`unknown` 不盲目重发）。
   - **统一 GitHub 交互网关与整体配额池（`src/github/gateway.ts`、`src/github/pacer.ts`、`src/github/rate-limits.ts`）**：控制面全部 GitHub 出站交互——涵盖 `GitHub`（任务、检视、开发、`github_read`/`github_search`/`github_write`、受控 `git push`）、`InstallationSync`、`GitHubPermissions`、`Onboarding`、`org-github-apps`、`IntegrationChecker`、`GitHubIdentity`、令牌吊销，以及经统一代理转发的内置公开看板采集器（`openGithubApiProxy`）、项目电脑自定义看板构建（`ModelGatewayHub` `/v1/github/*` `GithubProxyAccess`）与确定性自动化脚本只读通道（`src/triggers/script-host.ts` 复用共享 `validateProxyTarget` 单仓只读策略，放行单仓 REST `GET`、严格限定 `repo:<owner>/<repo>` 的 `/search/{issues,code,commits}` 与单仓只读 GraphQL，并对 `bot_account` 用户级令牌默认 fail-closed 拒绝 GraphQL）——统一收口至按 `Store` 维度共享的 `GithubGateway` 与整体配额池：除按凭据桶（`installation:<id>` / `user:<id>` / `app:<id>` / `oauth:<id>` / `anonymous:global`）执行写请求严格串行（默认间隔 ≥ 1.2s，留 20% 余量）、按 GitHub 官方二级限流 80% 设限的每分钟/每小时写入上限（默认 64/分、400/时，所有非 `GET/HEAD` REST 写请求与 GraphQL `mutation` 均保守计入）、每分钟积分上限（默认 720 分/分，为 REST 官方 900 分/分的 80%，并保守覆盖 GraphQL 2000×80%=1600 分/分）及有界读并发（默认 4）外，叠加**平台全局并发读上限（默认 12）与全局每分钟积分上限（默认 2160，为单桶上限的 3 倍）**，并对后台批量流量（`priority='background'`，如公开看板采集）实施主配额低水位保留（剩余 ≤ 5% 且封顶 200 次时自动让渡给交互式任务与检视）。入队前与发送前双重核验 `blockedUntil`（区分 `core` / `graphql` / `search` 窗口），统一解析响应头与二次流控（含 GraphQL 200 二次流控与 `Retry-After` 秒数/HTTP 日期、1m → 2m → 4m → 8m → 15m 指数退避），超短窗等待立即释放槽位并向控制台 `/api/github/rate-limits` 提供实时汇总与 60 分钟时序视图。
4. **异步数据库查询与可观测性**：
   - 控制面和 manager 使用独立的 PostgreSQL 连接池，控制面默认上限为 `32`（`DEFAULT_DATABASE_POOL_MAX = 32`，可通过 `BOT_DATABASE_POOL_MAX` 显式覆盖；`manager` 保持 `MANAGER_DATABASE_POOL_MAX` 默认 `20`），并默认将 `postgres.js` 的 `max_pipeline` 显式收紧为 `1`（`DEFAULT_DATABASE_MAX_PIPELINE`，可按需经 `*_DATABASE_MAX_PIPELINE` 覆盖），避免单条慢查询在一条物理连接上对其后数十条轻量读写造成队头阻塞（Head-of-Line Blocking）；中心部署经 `docker/compose.yaml` 透传 `BOT_DATABASE_POOL_MAX` / `MANAGER_DATABASE_POOL_MAX` 与 PostgreSQL 调优参数。读写通过异步查询，保护状态的一组写操作放在短事务内，文件、外部调用与耗时计算在事务外完成。
   - **统一运行时健康观测与主动告警闭环（`src/core/platform-alerts.ts`、`src/core/runtime-health.ts`）**：`PlatformAlertTracker` 抽离为平台共享告警状态机（统一事件 ID、每 30 分钟一次的持续提醒、递增 `sequence` 以匹配 `channel_outbox` 幂等键、恢复通知与系统审计），由 `DispatchBacklogMonitor` 与 `RuntimeHealthMonitor` 共同复用并统一经 `channels.notifyPlatformAlert` 向绑定平台范围飞书私聊的活跃超级管理员投递。状态机只在内存里决定告警何时触发、记录和恢复，推送给谁、多久一次由 `notifyPlatformAlert` 按人判断：`platform_alert_preferences` 保存本人的接收开关（与可清除的个人画像分开），`platform_alert_pushes` 按「接收人 + `alert_key`」逐次保存最近一个已推送事件的推送时间与 outbox 行，间隔因此跨事件、跨重启生效；对应 outbox 行最终 `failed` 的推送不计入间隔。恢复通知只在该次事件推送过时入队，发送前再核对接收开关，等该事件的推送都有结果后，只要有一条送达就发出。`RuntimeHealthMonitor` 后台周期（默认 60s，受 `BOT_RUNTIME_HEALTH_*` 等环境变量控制，停机前经 `runtimeHealth.stop()` 收口并解绑监听器）采样 `process.memoryUsage()`、`v8.getHeapStatistics()`、`v8.getHeapSpaceStatistics()`、Linux `/proc/self/status`（`RssAnon`/`VmHWM`/`Threads`）+ `/proc/self/fd` + cgroup 内存上限（非 Linux 优雅降级为 `null`）以及 10 项 $O(1)$ 进程内队列/Worker/缓存 Gauge，保留 24 小时整点统计桶；实现连续高水位与四分位基线防 GC 锯齿的持续爬升（潜在泄漏）预警、基于 FIFO 退避与租约过期语义的 `webhook_inbox` 巡检、复用 `dueProgressWhereSql` 与单分钟无进展结算追踪的 `issue_development_progress` 滞留/空转巡检，以及 `StallMonitor` 卡顿风暴与 `SlowStatements` 慢查风暴（仅含脱敏指纹）联动告警——事件订阅回调同步将样本写入有界窗口，并通过共享 $O(1)$ 单飞合并执行器（`src/core/single-flight.ts` `SingleFlightRunner`）合并异步评估（风暴期间同批及在途到达的多条慢 SQL/卡顿事件合并为至多一次补跑评估，避免回调链无界累积与重复扫描）。`/api/storage` 仅向平台超级管理员以纯内存零额外查库方式输出 `runtime`（含 `memory`、`queues`、`gauges`、`alerts`、`stalls`、`slow_sql`、`database_queries`、`dispatch_backlog`）。

## 3. 容器与网络隔离模型

- **数据库网络（`database`）**。中心的 `postgres` 仅通过内部网络对 `db-init`、`bot` 和 `manager` 开放，不向宿主机发布端口。远端节点的内部网络只连接该节点的 `postgres` 和 `node-agent`。项目电脑、助手电脑和入口网关不加入数据库网络。

- **项目电脑（每仓库一台长期容器）**：
  - 非特权用户 UID `10001`、只读根文件系统、`cap_drop: [ALL]`、`no-new-privileges`、`init` 回收僵尸进程、禁宿主 swap。
  - 每个仓库独立 bridge 网络，项目间互不可达，与控制面 `control` 网络隔离；默认开启外网（可按部署或项目关闭）。
  - 通过共享工作卷（`/workspace`）、独立持久笔记卷（`/workspace/project-notes`）、每容器私有 Runner 套接字子路径（`/run/bot-runner`，`runner-sockets` 卷隔离挂载，与 `egress=false` / `NetworkMode: none` 兼容）、只读工具卷（`/opt/agent-tools`）、只读项目工具卷（`/opt/project-tools`）、只读 Skill 卷（`/opt/bot-skills`，`skill-store` 子路径 `projects/<repository_id>`）、只读工具结果卷（`/results`）与只读模型网关套接字卷（`/run/model-gateway`）划分数据边界。
- **助手电脑（按对话归属短时容器）**：
  - 按飞书群或个人归属隔离，仅经 Docker volume subpath 挂载自身当前代次的持久 HOME 目录（`assistant-homes`）、自身私有 Runner 套接字子路径（`/run/bot-runner`）以及公共服务 Skill 只读子路径（`/opt/bot-skills`，`skill-store` 子路径 `service`），并只读挂载模型网关套接字卷（`/run/model-gateway`）；`/workspace` 与 `/tmp` 为随容器生命周期自动创建与回收的临时磁盘卷（默认各 20 GB，不计入 16 GB 内存上限）。
  - 默认连接关闭容器间通信（`enable_icc=false`）的独立外网 bridge 网络，与 `control` 及其他助手容器隔离；全局关闭外网时切换为 `NetworkMode: none`。
- **搜索服务（`searxng`）**：Compose 网络 `search` 只连 `bot` 和 `searxng`。SearXNG 解析外部网页内容，所以不放进 `control`：它到不了 `manager:8793` 和入口网关。控制面只向固定的 `BOT_SEARXNG_URL` 发查询，地址不由模型提供，因此搜索工具不会变成任意 URL 抓取（SSRF）入口。
- **网页读取服务（`crawl4ai`）**：Compose 网络 `webread` 只连 `bot` 和 `crawl4ai`，理由同 `search`：它的浏览器加载任意外部页面，不能放进 `control`。和搜索不同，`web_read` 的网址由模型提供，所以控制面在请求前解析域名、拒绝非公网地址，读完再检查跳转后的最终网址；crawl4ai 自身再把浏览器的每个连接固定到公网地址（防 DNS 重绑定与子资源访问内网）。两道检查都不依赖 `webread` 网络本身的隔离。
- **可信与不可信代码检出区分**：
  - PR 检视、续修未合入 bot PR 属于非受信任检出：控制面禁止任何后端从该检出自动加载 `.agents/skills/`、`.pi/skills/`、`.codex/skills/`、根目录 `AGENTS.md`/`CLAUDE.md` 或任何本地 hooks/MCP，仅从受控基准分支注入可信配置并将可信 Skill 物化至只读 `/opt/bot-skills` 卷。

## 4. 分布式计算节点架构（ClusterManager 与 node-agent）

- **状态归属与路由边界（`src/cluster/manager.ts`）**：
  - 控制面在 PostgreSQL 仅保存集群期望态与协调账本（没有 SQLite 副本；节点网关每条消息读取的节点与绑定由进程内视图提供，随各控制面的写入经通知重读）：`compute_nodes`（默认自动注册内置 `local` 节点）、`compute_node_sessions`、`repository_node_bindings`、`repository_node_volumes`、`assistant_placements` / `assistant_placement_turns` 与 `environment_operation_nodes`；每个节点保留本机实态（本机 PostgreSQL 数据库 `bot_manager`、本机容器、本机预编译镜像缓存与宿主机资源水位）。
  - `recordHeartbeat` 在一次 PostgreSQL 更新中按当前行合并心跳。长轮询仅上报连接方式时保留最新资源指标，显式上报的指标整体替换旧值。排水中的节点保持排水，已撤销的节点拒绝心跳。仅当更新后的状态为在线时，才恢复离线的仓库绑定。
  - `ClusterManager` 实现 `Manager` 接口并按纯路由表分流：项目笔记与文件树（`/file-tree`、`/files`、`/notes`）始终由控制面权威处理，绝不将写入路由至远端节点；项目生命周期与执行按 `repository_node_bindings` 路由并执行 `binding_epoch` 栅栏校验；全局读接口（`/v1/projects`、`/v1/defaults`、`/v1/storage`、`/v1/metrics`（按节点分列，不相加，离线或失败的节点带 `error`）、`/v1/precompiled-images`、`/v1/project-tools/mounts`、`/v1/notes-volumes`）聚合本机与在线远端 `docker` 计算节点，全局写接口扇出同步（`driver = 'relay'` 节点严格排除在算力调度、项目绑定、助手分配、全局聚合/扇出与排水之外）。
- **节点身份、双向传输、反向 SSH 中转与统一同步（`src/cluster/hub.ts`、`manager/node-agent.mjs`、`manager/node-sync.mjs`、`manager/node-model-proxy.mjs`、`relay/`）**：
  - 节点通过一次性配对令牌（`bnode_...`，数据库仅存哈希）绑定 Ed25519 公钥并换发绑定至 `node_id` 的短期会话（`bnsess_...`，均纳入全局红线脱敏），配对时强制核验上报 `driver` 与节点注册 `driver` 一致（防提权）；所有远端算力调用采用异步 `operation_id` 立即 ack、断线重连后按 `op.resume` 幂等续传、超阈结果自动 `op.chunk` 分片传输（支持最长 35 分钟启停/构建与 `<=25s` HTTPS 长轮询回退）。
  - 节点目录同步严格复用统一 `FileSyncEngine` 与 `runner/sync-client.mjs`（共享本地 CAS 对象缓存池，向 `/cluster/nodes/sync-token` 申请严格按节点绑定与助手归属校验的短期 `bsync_...` 令牌），不引入第二套同步或冲突合并实现。
  - `docker` 计算节点本地监听 `/run/model-gateway/gateway.sock`（只读挂入容器），将容器 `rrt_...` 模型请求、`rsg_...` SSH 请求（`/v1/ssh/{check,sign}` 及 `Upgrade: bot-ssh-tunnel`）与 `rsec_...` 项目密钥请求（`/v1/secrets/{list,get,env,add}`）经已认证节点 WebSocket（`model.*` / `ssh.tunnel.*`）或流式 HTTP/Upgrade 回退（`/cluster/nodes/model-proxy`、`/cluster/nodes/ssh-tunnel`）转发至控制面 `ModelGatewayHub`、`SshAccess` 与 `SecretAccess`，长期 API Key、SSH 私钥、真实 SSH 主机地址与项目密钥明文永不离开控制面持久落盘。
  - **轻量反向 SSH 中转节点（`driver = 'relay'`、`relay/`）**：纯 Go 零外部依赖单二进制 `bot-ssh-relay`（随 `control-plane.Dockerfile` 多阶段交叉编译内置 5 个平台静态文件并由 `src/projects/relay-binaries.ts` 提供下载）复用同一 Ed25519 配对与认证 WS（`/cluster/nodes/ws`）协议，但仅承载 `tunnel.{open,opened,data,close,error}` 反向 TCP 隧道转发；控制面 `ClusterHub` 在接口层拒绝 `relay` 节点调用 `sync-token`、`poll`、`ack`、`model-proxy`、`ssh-tunnel` 及 WS `model.request`/`ssh.tunnel.open`（`403 relay_node_forbidden`），客户端侧亦显式拒绝 `rpc.request` 与 `op.*` 帧，并以默认仅允许本机回环 `:22` 的拨号白名单收缩暴露面。
  - `src/projects/relay-commands.ts` 维护平台清单并生成安装与生命周期命令，`src/projects/relay-binaries.ts` 负责读取清单、提供二进制与校验和下载，并兼容原有命令导入。
- **助手电脑单写者与排水/改绑安全**：
  - 控制面通过 `assistant_placements`（`owner, node_id, epoch, generation, turn, state, lease_expires_at, affinity_until`）与多回合引用子表 `assistant_placement_turns`（`owner, turn, state, lease_expires_at`）执行 PostgreSQL CAS 租约（同一归属的条件更新串行在 `assistant:<归属>` 咨询锁下）：同一归属任何时刻至多运行一台容器，在线同节点且 `generation` 一致的并发回合直接登记新 `turn` 并共享该节点上的同一容器（不触发 `owner_busy` 或跨节点迁移；跨代次冲突返回 `owner_incompatible`、超出单容器并发上限/迁移/刷盘锁/旧节点失联且租约未过期返回 `owner_busy`、独占整理冲突返回 `owner_exclusive`），各回合独立续租与释放；显式整机销毁（`release(remove=true)` / `DELETE`）在调用节点销毁与远端 `flush-sync` 之前先经 `casBeginAssistantRemoval` 占用递增 epoch 的 `releasing` 排他锁（默认 180s、按请求超时 + 60s 刷盘窗口动态留足余量，并在各阶段经 `casExtendAssistantReleasing` 续期），未抢到锁（如过期 turn 或并发迁移/销毁进行中）绝不向节点发送破坏性请求；仅在节点明确确认容器已移除（`state='removed'`）后才经 `casFinishAssistantRelease(remove=true)` 删除 placement 与吊销同步令牌，若节点调用失败或未确认移除则保留 `releasing` 跟踪态以阻断跨节点双写，待后续 `DELETE`/巡检重试接管确认后再清理；`fence` 替换容器激活时仅按 reserve 起点记录的 `prior_turns` 单向清理陈旧 `turn`（绝不误删快照后刚并入的新回合）；常规释放即便节点返回 `removed` 也只删请求方自身 `turn`，仅当最后一个活跃 `turn` 释放后才在递增 epoch 的 `releasing` 排他锁保护下对远端节点执行 `flush-sync` 并转 `idle` 或删行（远端节点对已在运行且同 `generation` 的并发 `acquire` 跳过 `pullAssistantHome` 防止覆写未刷回的本地记忆改动）；跨节点迁移严格遵循「先停旧节点容器并经 `SyncClient` 刷回 `assistant-homes` → 原子提交新 placement → 再在新节点拉起容器」，消除跨节点双写。
  - 绑定状态机维护 `bound | active | draining | offline | rebinding`；节点排水后 `claimQueuedTask` 与 `ProjectService.reconcileProject` 立即拒绝新任务认领与失败自动重启，待在跑任务结束或超时后再停止容器；项目改绑先写回 `project-notes` 并就地回收旧节点容器/工作卷（不跨节点拷贝工作卷），孤儿笔记卷回收（`reclaimNotes` / `NotesReclaimer`）严格按 `node_id` 命中真实持卷节点。

## 5. 模块分层总览

```text
src/
├── main.ts / server.ts          # 启动编排、路由分派、静态资源服务、健康/就绪探针
├── core/                        # 加密密封、脱敏、参数校验、基础错误类型、共享 O(1) 单飞合并执行器、卡顿与运行时健康观测、资源与队列采样、共享平台告警状态机
├── identity/ & installations/   # Principal/Tenant、OAuth 登录、安装档案同步、成员缓存、ActorContext
├── dispatch/ & tasks/           # 对象持久 Manager 线程、常设规则、通用任务引擎、优先级/父子/协调
├── agent/ & roles/ & harness/   # runAgent、模型网关、RoleRun 协议、TaskToolGateway、多 Harness 后端
├── review/ & github/ & actions/ & releases/  # 检视与交付验证、github_write 与 Publisher、Actions 扫描、发版本
├── management/ & service-roles/ & channels/  # ManagementService、管理/群聊助手、飞书适配与本地消息账本
├── schedules/                   # 持久化 Schedule/Occurrence 租约与事件通知 Outbox
├── storage/ & memory/ & projects/ & sync/ & cluster/  # PostgreSQL/轨迹/Blob、项目知识、项目电脑、统一 FileSyncEngine、分布式节点集群
└── public-board/                # 公开看板增量采集、自定义静态站标签、OIDC 数据上传与托管
```
