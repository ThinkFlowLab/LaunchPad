# 外部 Agent API 与可安装 Skill

本特性允许已登录用户在控制台自助签发**个人 Agent API 令牌（`bpat_...`）**，让自己的外部 AI Agent（Claude Code、Codex、Cursor、Antigravity 或自研脚本）通过一套整理后的语义化工具集安全地操作 launchpad，而无需裸露全量内部控制台 API。

详细接口规范、curl 示例、MCP 配置与错误码见运行时文档 [`docs/agent-api.md`](../agent-api.md)（线上部署同步提供 `GET /docs/agent-api.md`）。

## 1. 控制台自助入口

- 页面入口（对所有已登录用户——项目管理员与超级管理员——全局可见）：
  - **顶部导航栏右侧**：点击 **`Agent API`** 快捷入口直达 `#/identity/agent-tokens`；
  - **左侧导航栏底部固定区**：点击 **`Agent API 与 Skill`**（在所有项目与单项目视图中均固定可见）；
  - **移动端账号菜单（`⋯`）** 与 **个人设置 → Agent API 与 Skill**（`#/identity/agent-tokens`）。
- 页面自上而下的操作流程：
  1. **我的 Agent 令牌（列表与快速新建）**：顶部提供单行快速新建（名称选填、可选 7–365 天有效期），不再要求手工勾选权限或项目，默认继承当前账号的全部受控 Agent API 权限并覆盖全部已授权项目；已签发令牌以 AES-256-GCM 密封保存，允许本人随时反复**查看/隐藏**、**复制令牌**、**点选填入下方提示词**或一键**删除**（删除即撤销并彻底移除记录与密文，不再展示已撤销令牌）。
  2. **一键复制给 Agent（粘贴即可工作）**：自动带入上方新建或点选的已有有效令牌（也支持取消勾选以复制通用占位符模板）及中文 / English 切换；内置当前实例免鉴权引导文档 URL（`/docs/agent-bootstrap.md`）与完整文档/工具目录/发现端点链接，粘贴给任意具备网页或 HTTP 能力的 Agent 即可立即工作。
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
   - 常用资源的标准 REST 别名（`/api/agent/v1/projects/:project/config|tasks|board|knowledge|overview|secrets|skills|schedules|usage|audit`）
3. **可安装 Agent Skill 包**：部署实例在 `/docs/agent-skill/` 提供 `manifest.json`、`SKILL.md`、`references/tools.md`、`references/workflows.md` 与零依赖 Python CLI `scripts/launchpad.py`。

## 3. 安全与权限边界

- **实时权限收敛**：令牌绝不突破持有者当前有效权限；持有者账号停用、GitHub 授权失效或令牌被撤销/过期后立即生效。
- **隔离内部接口**：`bpat_...` Bearer 令牌只可用于 `/api/agent/v1/*`，无法调用控制台内部 `/api/*`（包括签发/撤销令牌、修改登录/身份绑定、读取密钥明文、管理全局供应商凭据或删除仓库），即便是超级管理员签发的令牌也不会获得 `platform.manage` 或 `grants.manage`。
- **自动脱敏与扫描**：`bpat_` 前缀已纳入平台凭据脱敏与公开看板安全扫描规则，阻止令牌写入任务日志、知识文档或公开看板产物。
