# 外部 Agent API、个人令牌与可分发 Skill 设计

本文说明 `src/agent-api/` 模块的架构设计、认证鉴权模型、双协议路由（标准 Web API + MCP Streamable HTTP）及 Skill 资产托管方案。

## 1. 模块划分

- `src/agent-api/tokens.ts`：
  - `agent_api_tokens` PostgreSQL 表（`db/migrations/control/0033_automation_eval_tokens.sql`；`token_hash` 唯一索引用于鉴权查表；`token_encrypted` 使用控制面主密钥 AES-256-GCM `store.secrets.seal(..., 'agent-token:' + id)` 密封存储，绝不落明文；支持 `scopes`、`project_ids`、`expires_at`、`last_used_at`；`user_id`、`principal_id` 外键级联，删除用户时令牌随同一事务删除）。撤销直接硬删记录并与 `audit` 审计同事务提交；导入时跳过已撤销的旧行。签发在事务内先锁用户行再统计有效令牌，同一用户并发签发不会超过上限。
  - 控制台会话专用自助管理接口 `agentTokensConsoleApi`（`GET/POST /api/identity/tokens`、`GET /api/identity/tokens/:id/secret`、`PATCH /api/identity/tokens/:id`、`DELETE /api/identity/tokens/:id`），强制走 `channel === 'web'` 浏览器会话、归属用户校验与 `Cache-Control: no-store`，仅允许人类用户管理、反复查看、修改权限/仓库范围与延期自己的令牌。列表接口只返回前缀，页面只在本人点击复制或查看时请求 `/secret`，加载、选用、新建、编辑和删除令牌都不读取明文。`POST /api/identity/tokens` 省略 `scopes`/`project_ids` 时默认授予全部 5 组受控作用域并覆盖持有者当前全部已授权项目；`PATCH /api/identity/tokens/:id` 在事务内锁用户行与目标令牌行，校验新作用域、当前实时可访问仓库与 `extend_days`/`expires_in_days` 距今 365 天上限（延期恢复已过期令牌时同步受单用户 20 个有效令牌上限约束），并写入 `agent_token.updated` 审计。
  - `authenticateAgentToken`：校验 `Authorization: Bearer bpat_<12hex>.<48hex>`，通过 `resolvePrincipalActor(..., 'api')` 实时重建持有者权限，再经 `narrowActor` 严格收敛到令牌作用域映射的能力集合（显式排除 `platform.manage` 与 `grants.manage`），并经 `restrictActor` 挂载实时撤销/过期/变更守卫：删除令牌行的触发器 `pg_notify('agent_token_revoked', id)`，修改 `scopes`/`project_ids`/`expires_at` 的触发器 `pg_notify('agent_token_updated', id)`（`db/migrations/control/0093_agent_token_updated_notify.sql`），各进程收到通知后同步更新撤销集合或递增令牌版本号，已在执行的请求在下一次授权检查时停止或要求重新鉴权（本进程的撤销/更新在提交后立即生效；监听连接重建时复查本进程认证过的令牌，补上断线期间错过的撤销与变更）。
- `src/agent-api/catalog.ts`：
  - 单一声明源 `AGENT_TOOL_CATALOG`：定义使用闭集 JSON Schema 校验的精选工具（覆盖身份自省、项目、任务、公开看板脚本/数据/OIDC 规则/静态站标签、知识库、仓库概览与看护目标、项目配置/Skill/凭据占位/项目电脑、定时与用量审计），并附带 `scope`、`read_only`、`destructive`、`idempotent` 元数据与 `toMcpToolDescriptor` 转换器。
- `src/agent-api/service.ts`：
  - `AgentApiService`：统一工具调度器，先校验令牌 `scopes` 与 `project_ids` 限制，再支持按数字仓库 ID 或 `owner/repo` 解析目标项目，个人派单走下述私有状态机，其余项目管理操作委托 `ManagementService.query` / `ManagementService.submit` 执行，复用统一的审计回执、乐观锁（`expected_revision`）、幂等键（`idempotency_key`）与凭据脱敏链路（命令来源统一标记为 `agent-token:<token_id>`）。
- `src/agent-api/personal-jobs.ts` 管理个人派单。`personal_agent_jobs` 按主体、项目和令牌隔离，不写共享任务表，不触发项目调度器或群聊通知。请求和最新进度使用派单 ID 绑定的密文保存，写入前检测凭据。审计只记录操作和标识。
  - 仅本人 Web 会话可创建或取消。Agent 通过 `tasks` 作用域读取和更新指定给当前令牌的派单。两侧均复核当前项目读写权限。写入时锁定有效令牌，校验所属主体、项目范围和到期时间。删除令牌后外键置空，原记录仅供本人查看或取消。
  - 状态按 `queued → running → completed / failed` 流转，两种活动状态均可由本人取消。写入按行加锁，`expected_revision` 必须与当前版本相等，避免并发领取和过期回写。每人每项目最多 20 个活动派单。PR 编号只表示客户端自报的引用，不登记 Bot 分支归属，不授予任何发布权限。
- `src/agent-api/events-service.ts`、`src/agent-api/events-consumer.ts`、`src/agent-api/events-broker.ts`（`db/migrations/control/0090_personal_agent_events.sql`）：
  - **独立数据模型（与 `src/personal-delegates/` 完全隔离）**：
    - `agent_event_subscriptions`：归属 `principal_id`，支持 `project_scope`（`all_accessible` / `selected`）、可选 `target_token_id`（外键 `ON DELETE CASCADE`，令牌删除时自动停配且永不向其他令牌扩权）、33 种个人事件、`personal_filters`、结构化 `filters`、QuickJS `filter_script`、`created_feed_id` 防历史回放基线与乐观锁 `revision`；每用户上限 30 条（事务内锁主体行防并发突破）。
    - `agent_event_inbox`：48 小时通知中心（`seq BIGSERIAL`、唯一约束 `(principal_id, subscription_id, event_key)`、`payload_json` 经 `configuredRedactor` 脱敏、`expires_at = created_at + 48h`），单用户保留上限 5000 条。
    - `agent_event_inbox_watermarks`：按 `(principal_id, subscription_id, target_token_key, repository_id)` 原子记录过期清理与超限裁剪的最大 `max_pruned_seq` 与 `max_pruned_created_at`，与未清理超期行共同计算精准的 `expired_gap` 与单调 `ack` 上界，彻底杜绝跨主体、跨令牌或跨项目误报与游标越界。
    - `agent_event_cursors`：主键 `(principal_id, consumer_key)`，默认 `token:<token_id>`，传入 `consumer_id` 时规范化为 `consumer:<consumer_id>`，通过 `GREATEST` 保证单调推进。
  - **后台消费者（`PersonalAgentEventConsumer`）**：监听 `channel_event_feed` 语句级 `AFTER INSERT` 触发器发送的 PG `NOTIFY channel_event_feed`（辅以定时兜底轮询），经 `acquirePlatformEventFeedWindow` 非阻塞推进独立游标 `event_feed_cursors('agent_event_subscriptions')`；复用 `src/events/personal-matcher.ts`（`matchPersonalEventRules` 单事件共享懒加载上下文），写收件箱前实时重验主体活跃、仓库权限与目标令牌状态，提交事务内发送 PG `NOTIFY agent_event_inbox`，并定期清理超期条目与超限溢出。
  - **实时推送 Broker（`PersonalEventBroker`）**：复用 `runner/wire-protocol.mjs` 的零依赖 RFC 6455 实现承载 `GET /api/agent/v1/events/ws`（`webhook/main.mjs` 的 `ALLOWED_UPGRADE_ROUTES` 放行），同时承载 `GET /api/agent/v1/events/stream` SSE（25s `: keepalive`、支持 `Last-Event-ID`、`webhook/main.mjs` 对 `text/event-stream` 禁用空闲超时）。严禁 URL query 传令牌（返回 `400 query_token_forbidden`）；单用户合并限流 5 条长连接与慢消费背压断连；通过单飞串行 `pump()` 实现积压补发到实时推送无缝衔接；监听 PG `agent_token_revoked`、`agent_token_updated`、`identity` 与 `safeShutdown.onPause`，令牌撤销/过期、移除 `read` 作用域或账号停用立即断连，修改 `project_ids` 或延期后实时刷新连接权限与到期定时器，每批推送前实时复核仓库权限与 `token.project_ids`，安全停机时发送 `closing` 并优雅关闭。
- `src/agent-api/media.ts`（`db/migrations/control/0111_hosted_media_uploads.sql`）：
  - **个人图床上传（`media_upload`）**：仅通过个人 Agent API 开放，归入现有 `tasks` 作用域并要求项目 `tasks.write`。`prepareMediaUpload` 在 HTTP 读取原始字节前完成作用域、令牌项目范围、`tasks.write`、`installationExecutionDenied`（安装停用/不可用即拒绝）、`hostedMediaOrigin`（缺少公网 HTTPS 来源即拒绝）与当前滚动额度预检；`storeMediaUpload` 再对读入字节做 5 MiB/魔数（仅 PNG/JPEG/GIF/WebP，忽略 `Content-Type`）与已登记凭据扫描，并复核实时权限与 24 小时字节额度。
  - **存储与额度**：复用 `src/github/media-format.ts` 的格式识别、`src/github/pull-request-media.ts` 导出的 `assertMediaRedacted` + `registeredRedactor(store)`、`trajectory_blobs`（`putBlob` 内容寻址，重复内容只存一份）与 `hosted_pr_media`（每次生成新随机令牌，只存哈希）。迁移给 `hosted_pr_media` 增加可空 `uploader_user_id`、`uploader_token_id`（普通文本、无外键，撤销令牌硬删不会影响历史图片）、`uploaded_at` 及 `(uploader_user_id, uploaded_at)` 索引；bot 贴图保持三列为 NULL，不占额度。按上传人（跨令牌、跨项目）查询 `hosted_pr_media`：最近 1 小时计数 ≥ 180 返回 `429 media_upload_hourly_limit`，最近 24 小时字节合计 ≥ 1 GiB 或加新图超过 1 GiB 返回 `429 media_upload_daily_limit`，预检与读入后各检查一次且不加锁。
  - **读取与审计**：继续复用 `serveHostedMedia` / `/pr-media/<token>` 与 `readHostedMediaForRepository`，`/pr-media/` 读取不依赖令牌或用户状态，因此撤销令牌、停用账号后已贴图片仍可读，项目删除由 `hosted_pr_media.repository_id` 级联删除并使链接 404；同时 `fetch_github_media` 可在同一仓库本地解析这些托管图片。每次成功后与媒体行同事务写入 `audit`：`user_id` 为上传人、`repository_id` 为目标项目、`action='agent_media.upload'`，不写链接或随机令牌。
- `src/agent-api/http.ts`：
  - `createAgentApiHttpHandler`：挂载于 `src/server.ts` 控制台会话鉴权之前，仅处理 `/api/agent/v1` 及 `/api/agent/v1/*`：
    - `GET /api/agent/v1`：免鉴权发现端点（包含个人事件 REST/WS/SSE 端点清单）。
    - `GET /api/agent/v1/whoami`、`GET /api/agent/v1/tools`、`GET /api/agent/v1/tools/:name`、`POST /api/agent/v1/tools/:name`、项目 REST 别名（`/api/agent/v1/projects/:project/...`，其中 `POST .../:project/media` 单独先预检再读取 5 MiB 原始请求体并返回 `201`）及个人事件路由（`/api/agent/v1/events/subscriptions*`、`/inbox`、`/ack`、`/stream`，`/ws` 经 `server.on('upgrade')` 接管）。
    - `POST /api/agent/v1/mcp`：无状态 MCP Streamable HTTP JSON-RPC 2.0 端点，直接复用 `AgentApiService` 与 `AGENT_TOOL_CATALOG`。
  - `handleAgentSkillDocs`：对外提供动态按当前实例入口渲染的 `/docs/agent-bootstrap.md`（单入口 URL 引导文档，列出全部免鉴权文档与 Web API / MCP 接入步骤，并说明 `media_upload` 的公网可见性、一次性链接、项目归属与反向代理 8 MiB 请求体要求）、`/docs/agent-api.md` 与 `/docs/agent-skill/*`（含动态带入当前部署公开入口的 `manifest.json`）。

## 2. 关键安全不变量

1. **认证面隔离**：Agent Bearer Token 只在 `/api/agent/v1/*` 生效，绝不被控制台 `/api/*` 接受；反之 `/api/identity/tokens` 只接受 `channel === 'web'` 的浏览器会话，杜绝令牌自我签发或提权。
2. **权限永不放大**：`narrowActor` 叠加 `resolvePrincipalActor` 的实时 `listEffectiveScopes`，任何时候令牌的有效权限都是「用户当前实时授权 ∩ 令牌勾选作用域 ∩ 令牌项目白名单 ∩ 精选工具白名单」的交集。`read` 作用域对个人事件订阅自助写与游标确认的例外严格限定在本人个人订阅与个人游标表，显式标记 `read_only: false`，且写收件箱、WS/SSE 推送与 Inbox 拉取三处全链路实时复核仓库授权与 `token.project_ids`。
3. **凭据防泄漏**：`bpat_` 格式已同步加入 `runner/credential-redaction.mjs` 与 `src/public-board/security-scan.ts`；项目密钥接口仅暴露元数据列表与只增不改的 `secrets_add`。
4. **个人图床链接边界**：`media_upload` 只写个人上传字段并通过现有 `/pr-media/` 读取，链接对任何持链接者可见（含私有仓库），日志、错误与审计中不落链接令牌，审计仅含上传人和项目；项目删除后链接失效，撤销令牌/停用账号不影响已贴图片。
5. **内外 Skill 隔离**：仓库根目录 `skills/` 专供 bot 内部角色技能库使用；面向外部用户 Agent 安装的 Skill 资产独立存放在 `agent-skill/launchpad/`，随控制面镜像打包并通过 `/docs/agent-skill/*` 分发。
