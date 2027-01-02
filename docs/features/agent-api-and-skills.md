# 外部 Agent API 与可安装 Skill

本特性允许已登录用户在控制台自助签发**个人 Agent API 令牌（`bpat_...`）**，让自己的外部 AI Agent（Claude Code、Codex、Cursor、Antigravity 或自研脚本）通过一套整理后的语义化工具集安全地操作 launchpad，而无需裸露全量内部控制台 API。

详细接口规范、curl 示例、MCP 配置与错误码见运行时文档 [`docs/agent-api.md`](../agent-api.md)（线上部署同步提供 `GET /docs/agent-api.md`）。

## 1. 控制台自助入口

- 页面入口（对所有已登录用户——包括普通成员、项目管理员与超级管理员——全局可见）：
  - **桌面左侧导航栏底部固定区（常驻）**：点击 **`Agent API 与 Skill`** 直达 `#/identity/agent-tokens`（位于「个人设置」「系统设置」之上，在全部项目与单项目视图中均始终固定可见）；
  - **移动端账号菜单（`⋯`）** 与 **个人设置 → Agent API 与令牌**（`#/identity/agent-tokens`）。
- 页面自上而下的操作流程：
  1. **我的 Agent 令牌（列表、新建与在线编辑）**：
     - 顶部新建表单提供名称（选填）、有效期（7/30/90/365 天）、**权限范围**（默认全选 5 组受控作用域，提供「全选」「仅只读（含事件订阅）」快捷预设，也可按需逐项勾选）与**仓库范围**（默认「全部已授权仓库」并直接展示当前覆盖仓库列表，也可切换为「仅指定仓库」逐个勾选）；
     - 令牌列表每条记录均清晰展示已授权的**权限标签**、**仓库范围与仓库列表**、剩余有效期与最近使用时间；
     - 已签发令牌以 AES-256-GCM 密封保存，允许本人随时反复**查看/隐藏**、**复制令牌**、**点选填入下方提示词**、**修改权限 / 延期**（在线修改名称、权限作用域、仓库范围或延长有效期至最长距今 365 天，已过期令牌也可直接延期恢复生效，无需更换密钥）或一键**删除**（删除即撤销并彻底移除记录与密文，不再展示已撤销令牌）。
  2. **一键复制给 Agent（粘贴即可工作）**：选用上方新建或点选的已有有效令牌，支持中文 / English 切换。预览里的令牌始终遮住，点击复制时才读取完整令牌并写进剪贴板，取消勾选则复制通用占位符模板。打开页面、切换或新建令牌都不会显示完整令牌，需要时在列表中点「查看」或「复制令牌」；内置当前实例免鉴权引导文档 URL（`/docs/agent-bootstrap.md`）与完整文档/工具目录/发现端点链接，粘贴给任意具备网页或 HTTP 能力的 Agent 即可立即工作。
  3. **派给我的本地 Agent**。选择项目和接单令牌，可选填 Issue 编号，写明任务范围与验收标准。点击「派单」后复制接单指令，发给已配置该令牌的个人本地客户端。指令不含令牌。每台设备建议使用独立的 `tasks` 令牌，读取项目配置和知识另需 `read` 权限。
     - 任务卡显示最近 20 条记录，活动派单优先。页面有活动派单时每 5 秒刷新，可手动刷新或取消。取消会拒绝后续回写，已经运行的本地进程需要在本机停止。
     - 只有本人和指定令牌能读取派单。派单不会自动启动程序、给群聊发消息、代建 PR 或授权 Bot 接手分支。PR 编号由客户端报告，请在对应仓库核实。
  4. **手动接入与文档说明**：位于页面底部，集中提供直达文档链接以及 **Agent Skill 一键安装命令**、**MCP Streamable HTTP 配置片段** 与 **Web API `curl` 示例**。

## 2. 受控工具面与双协议

同一套精选工具注册表同时提供三种调用方式：

1. **MCP Streamable HTTP**：`POST /api/agent/v1/mcp`（JSON-RPC 2.0，支持 `initialize`、`ping`、`tools/list`、`tools/call`）。
2. **标准 Web API**：
   - `GET /docs/agent-bootstrap.md`（按当前实例地址动态生成的单入口 Agent 引导文档，免鉴权）
   - `GET /api/agent/v1`（免鉴权发现文档）、`GET /api/agent/v1/whoami`、`GET /api/agent/v1/tools`、`GET /api/agent/v1/tools/:name`
   - `POST /api/agent/v1/tools/:name`（统一工具调用，支持 `Idempotency-Key`）
   - 常用资源的标准 REST 别名（`/api/agent/v1/projects/:project/config|tasks|media|board|knowledge|overview|secrets|skills|schedules|usage|audit`）
   - 个人 Agent 事件订阅、48 小时通知中心与实时推送（`/api/agent/v1/events/subscriptions`、`/:id`、`/dry-run`、`/inbox`、`/ack`、WebSocket `/api/agent/v1/events/ws` 与 SSE `/api/agent/v1/events/stream`）
3. **可安装 Agent Skill 包**：部署实例在 `/docs/agent-skill/` 提供 `manifest.json`、`SKILL.md`、`references/tools.md`、`references/workflows.md` 与零依赖 Python CLI `scripts/launchpad.py`（含 `media-upload` 子命令，输出可粘贴 Markdown）。

### 个人图床上传（`media_upload`）

- 归入现有 **`tasks` 作用域**：令牌需勾选 `tasks`、仓库范围包含目标项目，且持有人对该项目具备 `tasks.write` 权限；在仓库里只有 GitHub `read` / `triage` 权限的人不能上传。只有个人 Agent API 能上传，不提供控制台上传页或匿名上传，也不改变 bot 的 `github_write` 贴图流程。
- **接口形态**：REST `POST /api/agent/v1/projects/:project/media` 直接接收图片原始字节并返回 `201`（`url` / `markdown` / `format` / `bytes`）；MCP 与 `POST /api/agent/v1/tools/media_upload` 使用 `project` + `content_base64`（建议仅用于很小图片，正常上传优先 REST 或 `launchpad.py media-upload`）。
- **格式与限额**：只接受 PNG、JPEG、GIF、WebP（按文件头识别、忽略 `Content-Type` 与扩展名，拒绝 SVG/HTML/视频），单张 ≤ 5 MiB（超限 `413`）。按人滚动窗口限流：最近 1 小时 180 张（`429 media_upload_hourly_limit`）、最近 24 小时 1 GiB（`429 media_upload_daily_limit`），跨本人所有令牌与项目合并计算，窗口过后自动恢复。
- **复用现有托管链路**：复用 `trajectory_blobs`、`hosted_pr_media` 与 `/pr-media/<64 位随机十六进制>` 匿名读取，不新增存储或读取路径；迁移只新增个人上传人、令牌编号（普通文本无级联外键）与上传时间字段，bot 贴图不写这些字段也不占额度；审计只记录上传人和项目，不记录链接或随机令牌。
- **安全与使用边界**：拿到链接的人都能看图（私有仓库也一样），上传前必须检查截图是否含密钥或隐私内容；链接只在响应中返回一次且无法列出或找回；撤销令牌或停用账号不影响已贴图片读取，项目删除后链接失效；bot 的 `fetch_github_media` 只按当前仓库解析托管图片，图片应上传到实际使用的项目；自建反向代理需允许至少 8 MiB 请求体；图片要在 120 秒内传到实例，超时返回没有正文的 `408`，压缩图片后重试即可。

## 3. 个人 Agent 事件订阅与 48 小时通知中心

面向本地个人 Agent 提供 Webhook 驱动的低延迟事件中转（无需新增 Web 配置页面，直接由本地 Agent 通过 REST 或 MCP 自助配置）：

- **统一并入 `read` 作用域**：个人订阅管理（`events_subscriptions_list`、`events_subscription_save`、`events_subscription_delete`、`events_subscription_dry_run`）、通知中心补拉与游标确认（`events_inbox`、`events_ack`）以及 WebSocket/SSE 推送全部归入 `read` 作用域；其中自助写操作显式标注 `read_only: false`，仅限本人个人订阅与个人游标，绝不写入项目配置或 GitHub。
- **灵活项目范围与共享个人匹配**：支持 `all_accessible`（随本人实时项目权限自动收敛）或 `selected`（显式项目列表），可选 `target_token_id` 绑定单个令牌，覆盖 33 种 GitHub 与平台事件，支持 `mentions_me`、`review_requested_for_me`、`assigned_to_me`、`codeowner_me`、`authored_by_me`、`exclude_self`、结构化 `filters` 与 QuickJS 沙箱 `filter_script` 及零 LLM 试跑。
- **48 小时留存与双模消费**：命中事件经脱敏落入 48 小时通知中心（单用户上限 5000 条），支持按 `token:<token_id>` 默认隔离或按 `consumer:<consumer_id>` 自定义隔离游标；支持 WebSocket（全双工 `hello`/`event`/`ack`/`ping`/`pong`/`closing`）与 SSE（`Last-Event-ID` + 25 秒 `: keepalive`）自动补发积压再无缝切入实时推送，游标落后于 48 小时留存或裁剪水位时精准返回 `expired_gap: true`。
- **边界隔离**：LaunchPad 仅中转脱敏事件，不代本地 Agent 回写 GitHub。

## 4. 安全与权限边界

- **实时权限收敛**：令牌绝不突破持有者当前有效权限；持有者账号停用、GitHub 授权失效或令牌被撤销/过期后立即生效，活跃 WebSocket/SSE 长连接立即断开，通知中心不再返回无权仓库事件；实时推送端点严格拒绝 URL query 携带明文令牌。
- **隔离内部接口**：`bpat_...` Bearer 令牌只可用于 `/api/agent/v1/*`，无法调用控制台内部 `/api/*`（包括签发/撤销令牌、修改登录/身份绑定、读取密钥明文、管理全局供应商凭据或删除仓库），即便是超级管理员签发的令牌也不会获得 `platform.manage` 或 `grants.manage`。
- **自动脱敏与扫描**：`bpat_` 前缀已纳入平台凭据脱敏与公开看板安全扫描规则，阻止令牌写入任务日志、知识文档或公开看板产物。
