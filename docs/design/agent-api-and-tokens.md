# 外部 Agent API、个人令牌与可分发 Skill 设计

本文说明 `src/agent-api/` 模块的架构设计、认证鉴权模型、双协议路由（标准 Web API + MCP Streamable HTTP）及 Skill 资产托管方案。

## 1. 模块划分

- `src/agent-api/tokens.ts`：
  - `agent_api_tokens` PostgreSQL 表（`db/migrations/control/0033_automation_eval_tokens.sql`；`token_hash` 唯一索引用于鉴权查表；`token_encrypted` 使用控制面主密钥 AES-256-GCM `store.secrets.seal(..., 'agent-token:' + id)` 密封存储，绝不落明文；支持 `scopes`、`project_ids`、`expires_at`、`last_used_at`；`user_id`、`principal_id` 外键级联，删除用户时令牌随同一事务删除）。撤销直接硬删记录并与 `audit` 审计同事务提交；导入时跳过已撤销的旧行。签发在事务内先锁用户行再统计有效令牌，同一用户并发签发不会超过上限。
  - 控制台会话专用自助管理接口 `agentTokensConsoleApi`（`GET/POST /api/identity/tokens`、`GET /api/identity/tokens/:id/secret`、`DELETE /api/identity/tokens/:id`），强制走 `channel === 'web'` 浏览器会话、归属用户校验与 `Cache-Control: no-store`，仅允许人类用户管理与反复查看自己的令牌。`POST /api/identity/tokens` 省略 `scopes`/`project_ids` 时默认授予全部 5 组受控作用域并覆盖持有者当前全部已授权项目。
  - `authenticateAgentToken`：校验 `Authorization: Bearer bpat_<12hex>.<48hex>`，通过 `resolvePrincipalActor(..., 'api')` 实时重建持有者权限，再经 `narrowActor` 严格收敛到令牌作用域映射的能力集合（显式排除 `platform.manage` 与 `grants.manage`），并经 `restrictActor` 挂载实时撤销/过期守卫：删除令牌行的触发器 `pg_notify('agent_token_revoked', id)`，各进程收到通知后把该令牌记入内存撤销集合，守卫同步检查该集合与过期时间，已在执行的请求在下一次授权检查时停止（本进程的撤销在提交后立即记入；监听连接重建时复查本进程认证过的令牌，补上断线期间错过的撤销）。
- `src/agent-api/catalog.ts`：
  - 单一声明源 `AGENT_TOOL_CATALOG`：定义 51 个语义化、闭集 JSON Schema 校验的精选工具（覆盖身份自省、项目、任务、公开看板脚本/数据/OIDC 规则/静态站标签、知识库、仓库概览与看护目标、项目配置/Skill/凭据占位/项目电脑、定时与用量审计），并附带 `scope`、`read_only`、`destructive`、`idempotent` 元数据与 `toMcpToolDescriptor` 转换器。
- `src/agent-api/service.ts`：
  - `AgentApiService`：统一工具调度器，先校验令牌 `scopes` 与 `project_ids` 限制，再支持按数字仓库 ID 或 `owner/repo` 解析目标项目，最终全部委托 `ManagementService.query` / `ManagementService.submit` 执行，复用统一的审计回执、乐观锁（`expected_revision`）、幂等键（`idempotency_key`）与凭据脱敏链路（命令来源统一标记为 `agent-token:<token_id>`）。
- `src/agent-api/http.ts`：
  - `createAgentApiHttpHandler`：挂载于 `src/server.ts` 控制台会话鉴权之前，仅处理 `/api/agent/v1` 及 `/api/agent/v1/*`：
    - `GET /api/agent/v1`：免鉴权发现端点。
    - `GET /api/agent/v1/whoami`、`GET /api/agent/v1/tools`、`GET /api/agent/v1/tools/:name`、`POST /api/agent/v1/tools/:name` 与常用 REST 别名（`/api/agent/v1/projects/:project/...`）。
    - `POST /api/agent/v1/mcp`：无状态 MCP Streamable HTTP JSON-RPC 2.0 端点，直接复用 `AgentApiService` 与 `AGENT_TOOL_CATALOG`。
  - `handleAgentSkillDocs`：对外提供动态按当前实例入口渲染的 `/docs/agent-bootstrap.md`（单入口 URL 引导文档，列出全部免鉴权文档与 Web API / MCP 接入步骤）、`/docs/agent-api.md` 与 `/docs/agent-skill/*`（含动态带入当前部署公开入口的 `manifest.json`）。

## 2. 关键安全不变量

1. **认证面隔离**：Agent Bearer Token 只在 `/api/agent/v1/*` 生效，绝不被控制台 `/api/*` 接受；反之 `/api/identity/tokens` 只接受 `channel === 'web'` 的浏览器会话，杜绝令牌自我签发或提权。
2. **权限永不放大**：`narrowActor` 叠加 `resolvePrincipalActor` 的实时 `listEffectiveScopes`，任何时候令牌的有效权限都是「用户当前实时授权 ∩ 令牌勾选作用域 ∩ 令牌项目白名单 ∩ 精选工具白名单」的交集。
3. **凭据防泄漏**：`bpat_` 格式已同步加入 `runner/credential-redaction.mjs` 与 `src/public-board/security-scan.ts`；项目密钥接口仅暴露元数据列表与只增不改的 `secrets_add`。
4. **内外 Skill 隔离**：仓库根目录 `skills/` 专供 bot 内部角色技能库使用；面向外部用户 Agent 安装的 Skill 资产独立存放在 `agent-skill/launchpad/`，随控制面镜像打包并通过 `/docs/agent-skill/*` 分发。
