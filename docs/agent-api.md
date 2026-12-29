# Launchpad Agent API 与 Skill 接入指南

Launchpad 提供面向外部 AI Agent（Claude Code、Codex、Cursor、Antigravity 或自研脚本）的**受控 Agent API**：

- **不是全量裸露内部控制台 API**：只开放整理后的语义化工具集，围绕项目日常协作（查询项目/任务/知识/概览、创建与控制任务、上传可贴入 Issue/PR 的个人图床图片、定制并发布公开看板、维护知识与 Skill、登记密钥占位、管理定时计划），并显式排除账号/会话/自签 Token、读取或覆写密钥明文、删除仓库及平台级敏感运维接口。
- **双协议同源**：同一套工具目录、JSON Schema 与权限边界，同时支持 **MCP Streamable HTTP（`/api/agent/v1/mcp`）** 和 **标准 Web API（`/api/agent/v1/*`）**。
- **用户自助令牌（Personal Agent API Token）**：任意已登录用户点击桌面左侧导航栏底部常驻入口「**Agent API 与 Skill**」（全部项目与单项目视图均始终可见；移动端位于右上角 `⋯` 账号菜单内，或经「个人设置 → Agent API 与令牌」进入，`#/identity/agent-tokens`）即可创建并管理个人令牌：创建时默认勾选全部受控 Agent API 权限并覆盖全部已授权仓库，也可按需收窄权限与仓库范围；列表随时展示每个令牌的权限与仓库范围，并支持在线修改权限/仓库、延期、反复查看/复制、填入接入提示词或一键撤销。
- **一段话直连任意 Agent（免本地安装）**：页面中部提供「**一键复制给 Agent（粘贴即可工作）**」（支持中文 / English），新建令牌或点选上方任意已有有效令牌即可自动填入对应 `bpat_...` 令牌；粘贴给任意具备网页/HTTP 能力的 Agent 后，Agent 会直接通过免鉴权 URL `/docs/agent-bootstrap.md`（以及 `/docs/agent-api.md`、`/docs/agent-skill/references/tools.md`、`/api/agent/v1`）自行获取文档并开始工作。
- **配套可安装 Agent Skill**：也可从当前实例下载安装标准 Skill 包（`/docs/agent-skill/SKILL.md` 及配套参考文档、零依赖 Python CLI）。

---

## 1. 创建与管理个人 Agent API 令牌

1. 登录 Launchpad 控制台，点击桌面左侧导航栏底部常驻入口 **Agent API 与 Skill**（全部项目与单项目视图均始终可见；`#/identity/agent-tokens`，移动端位于右上角 `⋯` 账号菜单内，也可经「个人设置 → Agent API 与令牌」进入）。
2. 在页面顶部 **「我的 Agent 令牌」** 中配置并点击 **新建令牌**（名称选填、留空自动命名，默认 30 天有效期，可选 7/30/90/365 天）：
   - **权限范围**：默认勾选全部 5 组受控作用域（`read`、`tasks`、`knowledge`、`board`、`config`），提供「全选」「仅只读（含事件订阅）」快捷预设，也可按需逐项勾选收窄。
   - **仓库范围**：默认「全部已授权仓库」（直接展示当前覆盖的仓库列表，权限变动实时同步），也可切换为「仅指定仓库」勾选具体仓库。
3. **查看、修改权限与延期**：
   - 令牌列表每条记录均清晰展示状态、已授权的**权限范围**、**仓库范围与仓库列表**、剩余到期时间与最近使用时间。
   - 点击任意令牌（含已过期令牌）的 **「修改权限 / 延期」**（对应控制台接口 `PATCH /api/identity/tokens/:id`），可在不更换令牌密钥的前提下在线修改名称、权限作用域、仓库范围或延长有效期（支持 `+7/+30/+90 天` 或重置为距今 `365 天`，延期后到期时间不超过距今 365 天）；变更实时生效（含已建立的 WebSocket / SSE 推送长连接）。
4. 令牌格式为 `bpat_<12位十六进制前缀>.<48位十六进制密钥>`。新签发令牌在控制面以 AES-256-GCM 加密密封保存，**仅本人登录后可在控制台随时反复查看、复制或点选填入下方「一键复制给 Agent」提示词**；删除（撤销）后记录与密文立即从数据库移除并终止访问（不再在列表中保留已撤销条目）。请勿将令牌写入仓库代码、日志、知识库或公开看板。

### 令牌作用域与安全边界

| 作用域 | 说明 | 映射底层能力 |
| --- | --- | --- |
| `read` | 只读查询 + **个人事件自助例外**：项目列表与生效配置、任务/运行/日志、知识搜索与读取、Skill 列表、仓库概览/目标、项目电脑状态、定时列表、用量与审计；另含本人个人 Agent 事件订阅自助管理、48 小时通知中心拉取/游标确认（ACK）与 WebSocket/SSE 实时推送（写操作在工具目录中显式标注 `read_only: false`，仅限本人可读项目范围，绝不改动项目配置或 GitHub） | `tasks.read`、`knowledge.read`、`audit.read` |
| `tasks` | 创建与控制任务（暂停/取消/重试/改优先级/补充指令/改合同/关联），管理仓库概览目标、不足项状态与触发只读看护评估，上传个人图床图片（`media_upload`） | `tasks.write`、`tasks.manage_own` |
| `knowledge` | 按精确版本创建、更新、删除或恢复项目知识文件（自动脱敏已登记凭据） | `knowledge.write` |
| `board` | 查看与修改公开看板配置、读写/删除 `$BOARD_SCRIPTS_DIR` 脚本与 `$BOARD_DATA_DIR` 数据、管理 GitHub Actions OIDC 上传规则与 AI 任务看板数据写入规则、配置与试跑（`dry_run`）/发布（`publish`）/删除自定义静态站标签页 | `config.write`（仅限人类管理员本人） |
| `config` | 更新项目策略、Manager 规则、项目 Skill 库、项目电脑叠加环境、创建/更新/控制定时计划、项目事件触发 AI 任务规则与通知订阅，查看或仅新增项目凭据占位（永不读出或覆写已有密钥） | `config.write`、`roles.edit`、`schedules.manage` |

**强制安全红线（控制面执行）**：
- 令牌权限永不大于持有者**当前实时有效权限**；一旦持有者账号被停用、GitHub 仓库权限失效或令牌被撤销/过期，接口立即返回 `401` 或 `403`。
- 即便持有者是超级管理员，Agent API 令牌也不会获得 `platform.manage` 或 `grants.manage`，也无法调用内部控制台 `/api/*`（如签发/撤销令牌、管理全局凭据、绑定身份等）。
- 令牌前缀 `bpat_` 已纳入平台凭据脱敏与公开看板安全扫描规则，禁止落盘到任务日志、轨迹或公开看板产物。

### 零安装：一段话直接发给任意 Agent

创建完令牌后，可以直接在控制台 **Agent API 与 Skill**（`#/identity/agent-tokens`）点击 **「一段话接入任意 Agent」→「一键复制给 Agent」**（或创建成功横幅上的 **「一键复制给 Agent（含此令牌）」**），将整段话直接粘贴给任意具备网页/HTTP 能力的 Agent（支持中文 / English 切换）。

Agent 会直接通过免鉴权 URL 读取按当前实例动态生成的单入口引导文档与配套参考：

- 单入口引导文档：`GET https://<your-launchpad-host>/docs/agent-bootstrap.md`
- 发现端点 JSON：`GET https://<your-launchpad-host>/api/agent/v1`
- 完整文档与工具参考：`/docs/agent-api.md`、`/docs/agent-skill/SKILL.md`、`/docs/agent-skill/references/tools.md`、`/docs/agent-skill/references/workflows.md`

---

## 2. 安装 Agent Skill（可选）

从当前部署实例拉取清单即可一键安装到 `~/.agents/skills/launchpad/`（适用于 Claude Code、Codex、Antigravity、OpenClaw 等支持 Agent Skills 规范的客户端）：

```sh
# 查看当前实例的 Skill 清单与安装命令
curl -fsSL "https://<your-launchpad-host>/docs/agent-skill/manifest.json" | jq .
```

或手动拉取全部文件：

```sh
BASE="https://<your-launchpad-host>"
mkdir -p ~/.agents/skills/launchpad/references ~/.agents/skills/launchpad/scripts
curl -fsSL "$BASE/docs/agent-skill/SKILL.md" -o ~/.agents/skills/launchpad/SKILL.md
curl -fsSL "$BASE/docs/agent-skill/references/tools.md" -o ~/.agents/skills/launchpad/references/tools.md
curl -fsSL "$BASE/docs/agent-skill/references/workflows.md" -o ~/.agents/skills/launchpad/references/workflows.md
curl -fsSL "$BASE/docs/agent-skill/scripts/launchpad.py" -o ~/.agents/skills/launchpad/scripts/launchpad.py
chmod +x ~/.agents/skills/launchpad/scripts/launchpad.py
```

配置环境变量后即可直接运行：

```sh
export LAUNCHPAD_URL="https://<your-launchpad-host>"
export LAUNCHPAD_TOKEN="bpat_..."

python3 ~/.agents/skills/launchpad/scripts/launchpad.py whoami
python3 ~/.agents/skills/launchpad/scripts/launchpad.py tools
```

---

## 3. 方式一：MCP Streamable HTTP 接入

支持 HTTP MCP 的客户端无需安装本地桥接脚本，直接配置远程 MCP 地址即可：

```json
{
  "mcpServers": {
    "launchpad": {
      "type": "http",
      "url": "https://<your-launchpad-host>/api/agent/v1/mcp",
      "headers": {
        "Authorization": "Bearer ${LAUNCHPAD_TOKEN}"
      }
    }
  }
}
```

协议说明：
- 端点：`POST /api/agent/v1/mcp`（无状态 JSON-RPC 2.0，兼容 `2025-03-26` 与 `2024-11-05`）。
- 认证：`Authorization: Bearer bpat_...`（无需浏览器 Cookie 或 CSRF Token）。
- 支持方法：`initialize`、`notifications/initialized`（返回 `202`）、`ping`、`tools/list`（自动按当前令牌作用域过滤并附带 `readOnlyHint` / `destructiveHint` / `idempotentHint` 注解）、`tools/call`（同时返回 `content` 文本与 `structuredContent` 结构化 JSON）。

---

## 4. 方式二：标准 Web API 接入

所有请求均以 `Authorization: Bearer <token>` 认证（无需 CSRF 头），写请求使用 `Content-Type: application/json`，支持可选 `Idempotency-Key` 请求头保证幂等重试。

### 4.1 发现与自省端点

| 方法与路径 | 是否需认证 | 说明 |
| --- | --- | --- |
| `GET /api/agent/v1` | 否 | 返回 API 版本、端点清单、文档/Skill 地址与作用域定义 |
| `GET /api/agent/v1/whoami` | 是 | 返回当前用户、令牌元数据、作用域、可访问项目及已启用工具列表 |
| `GET /api/agent/v1/tools` | 是 | 列出当前令牌可用工具及其 JSON Schema（支持 `?category=<分类>` 与 `?all=1`） |
| `GET /api/agent/v1/tools/:name` | 是 | 读取单个工具的完整 `input_schema` 与 REST 路径提示 |
| `POST /api/agent/v1/tools/:name` | 是 | 统一按工具名调用任意受控工具，返回 `{ "ok": true, "tool": "...", "result": ... }` |

### 4.2 常用标准 REST 路径（与工具调用完全等价）

路径中的 `:project` 同时支持**数字仓库 ID**（如 `1410235820`）或 **URL 编码后的 `owner%2Frepo`**（在 JSON 参数 `project` 中可直接传 `"owner/repo"`）：

| 方法与路径 | 对应工具 | 所需作用域 |
| --- | --- | --- |
| `GET /api/agent/v1/projects` | `projects_list` | `read` |
| `GET /api/agent/v1/projects/:project/config` | `project_get_config` | `read` |
| `PATCH /api/agent/v1/projects/:project/config` | `project_update` | `config` |
| `GET /api/agent/v1/projects/:project/tasks` | `tasks_list` | `read` |
| `POST /api/agent/v1/projects/:project/tasks` | `task_create` | `tasks` |
| `GET /api/agent/v1/projects/:project/tasks/:taskId` | `task_get` | `read` |
| `POST /api/agent/v1/projects/:project/tasks/:taskId/control` | `task_control` | `tasks` |
| `POST /api/agent/v1/projects/:project/media` | `media_upload`（请求体为图片原始字节，忽略 `Content-Type`） | `tasks` |
| `GET /api/agent/v1/projects/:project/board` | `board_get_config` | `board` |
| `PATCH /api/agent/v1/projects/:project/board` | `board_update_settings` | `board` |
| `GET /api/agent/v1/projects/:project/board/scripts` | `board_scripts_list` / `board_script_read`（带 `?path=`） | `board` |
| `PUT /api/agent/v1/projects/:project/board/scripts` | `board_script_save` | `board` |
| `DELETE /api/agent/v1/projects/:project/board/scripts` | `board_script_delete` | `board` |
| `GET /api/agent/v1/projects/:project/board/data` | `board_data_list` / `board_data_read`（带 `?path=`） | `board` |
| `PUT /api/agent/v1/projects/:project/board/data` | `board_data_save` | `board` |
| `DELETE /api/agent/v1/projects/:project/board/data` | `board_data_delete` | `board` |
| `GET /api/agent/v1/projects/:project/board/oidc-rules` | `board_oidc_rules_list` | `board` |
| `PUT /api/agent/v1/projects/:project/board/oidc-rules` | `board_oidc_rule_save` | `board` |
| `DELETE /api/agent/v1/projects/:project/board/oidc-rules/:ruleId` | `board_oidc_rule_delete` | `board` |
| `GET /api/agent/v1/projects/:project/board/oidc-uploads` | `board_oidc_uploads_list` | `board` |
| `GET /api/agent/v1/projects/:project/board/task-data-rules` | `board_task_data_rules_list` | `board` |
| `PUT /api/agent/v1/projects/:project/board/task-data-rules` | `board_task_data_rule_save` | `board` |
| `DELETE /api/agent/v1/projects/:project/board/task-data-rules/:ruleId` | `board_task_data_rule_delete` | `board` |
| `GET /api/agent/v1/projects/:project/board/task-data-writes` | `board_task_data_writes_list` | `board` |
| `GET /api/agent/v1/projects/:project/board/extensions` | `board_extensions_list` | `board` |
| `GET /api/agent/v1/projects/:project/board/extensions/:slug` | `board_extension_get` | `board` |
| `PUT /api/agent/v1/projects/:project/board/extensions/:slug` | `board_extension_save` | `board` |
| `DELETE /api/agent/v1/projects/:project/board/extensions/:slug` | `board_extension_delete` | `board` |
| `POST /api/agent/v1/projects/:project/board/extensions/:slug/runs` | `board_extension_run` | `board` |
| `GET /api/agent/v1/projects/:project/knowledge` | `knowledge_search` / `knowledge_read`（带 `?id=`） | `read` |
| `PUT /api/agent/v1/projects/:project/knowledge` | `knowledge_revise` | `knowledge` |
| `GET /api/agent/v1/projects/:project/overview` | `overview_get` | `read` |
| `GET /api/agent/v1/projects/:project/secrets` | `secrets_list` | `config` |
| `POST /api/agent/v1/projects/:project/secrets` | `secrets_add` | `config` |
| `GET /api/agent/v1/projects/:project/skills` | `skills_list` | `read` |
| `GET /api/agent/v1/projects/:project/schedules` | `schedules_list` | `read` |
| `PUT /api/agent/v1/projects/:project/schedules` | `schedule_save` | `config` |
| `POST /api/agent/v1/projects/:project/schedules/:id/:action` | `schedule_control` | `config` |
| `GET /api/agent/v1/projects/:project/event-triggers` | `event_trigger_list`（兼容旧 5 类事件触发器；支持 `view=triggers|runs|script_revisions`） | `read` |
| `GET /api/agent/v1/projects/:project/event-triggers/:id/script-revisions` | `event_trigger_list`（`view=script_revisions`） | `read` |
| `PUT /api/agent/v1/projects/:project/event-triggers` | `event_trigger_save`（兼容旧 5 类事件触发器；支持 `priority`、`stop_on_match`、`action_mode`、`permissions`、`script`） | `config` |
| `POST /api/agent/v1/projects/:project/event-triggers/:id/:action` | `event_trigger_control`（支持 `pause`/`resume`/`delete`/`rollback_script`/`apply_script_proposal`） | `config` |
| `GET /api/agent/v1/projects/:project/automation-rules` | `automation_rules_list`（统一自动化规则引擎全部 23 类事件含 6 条内置预置规则；支持 `view=rules|runs`） | `read` |
| `PUT /api/agent/v1/projects/:project/automation-rules` | `automation_rule_save`（新建/更新任意统一自动化规则，强制双重封顶并返回中文权限清单） | `config` |
| `POST /api/agent/v1/projects/:project/automation-rules/reorder` | `automation_rule_reorder`（批量调整规则优先级顺序） | `config` |
| `POST /api/agent/v1/projects/:project/automation-rules/:id/:action` | `event_trigger_control`（启停/删除自定义规则/回滚脚本/应用脚本修复提案；内置预置规则不可删除） | `config` |
| `GET /api/agent/v1/projects/:project/automation-rules/runs` | `automation_rules_list`（`view=runs`，统一规则运行审计台账，整合规则命中/跳过/脚本/失败兜底与 AI 分派） | `read` |
| `GET /api/agent/v1/projects/:project/rule-suggestions` | `rule_suggestions_list`（查询近 14 天 0 LLM 离线挖掘的待采纳规则建议，支持 `?refresh=1`） | `read` |
| `GET /api/agent/v1/projects/:project/rule-suggestions/:id` | `rule_suggestions_list`（带 `id` 读取单条建议详情、样本事件与候选规则草案） | `read` |
| `POST /api/agent/v1/projects/:project/rule-suggestions/:id/adopt` | `rule_suggestion_adopt`（支持带微调 `overrides` 一键转正，强制双重封顶 + 7 天干跑门禁 + 防重复采纳） | `config` |
| `POST /api/agent/v1/projects/:project/rule-suggestions/:id/dismiss` | `rule_suggestion_dismiss`（驳回建议并进入 7 天冷却窗口） | `config` |
| `GET /api/agent/v1/events/automation-script-sdk` | `automation_script_sdk_describe`（确定性脚本 SDK 单一事实源契约文档） | `read` |
| `GET /api/agent/v1/projects/:project/usage` | `usage_get` | `read` |
| `GET /api/agent/v1/projects/:project/audit` | `audit_list` | `read` |
| `GET /api/agent/v1/events/subscriptions` | `events_subscriptions_list` | `read`（只读） |
| `POST /api/agent/v1/events/subscriptions` | `events_subscription_save` | `read`（个人自助写，`read_only: false`） |
| `PATCH /api/agent/v1/events/subscriptions/:id` | `events_subscription_save` | `read`（个人自助写，`read_only: false`） |
| `DELETE /api/agent/v1/events/subscriptions/:id` | `events_subscription_delete` | `read`（个人自助删，`read_only: false`） |
| `POST /api/agent/v1/events/subscriptions/dry-run` | `events_subscription_dry_run` | `read`（只读，零 LLM） |
| `GET /api/agent/v1/events/inbox` | `events_inbox` | `read`（只读，48h 通知中心） |
| `POST /api/agent/v1/events/ack` | `events_ack` | `read`（个人游标写，`read_only: false`） |
| `GET /api/agent/v1/events/ws` | —（WebSocket 实时推送） | `read`（仅 Bearer Header） |
| `GET /api/agent/v1/events/stream` | —（SSE 实时推送） | `read`（仅 Bearer Header） |

> 其余精细化工具（如 `manager_update`、`skill_save`、`skill_import`、`skill_delete`、`environment_get`、`environment_configure`、`environment_lifecycle`、`overview_goal_*`、`overview_finding_state`、`overview_evaluate_now`、`schedule_control`）统一通过 `POST /api/agent/v1/tools/:name` 或 MCP `tools/call` 调用。

---

## 5. 常见操作示例

### 5.1 检查令牌身份与可访问项目

```sh
curl -fsS "$LAUNCHPAD_URL/api/agent/v1/whoami" \
  -H "Authorization: Bearer $LAUNCHPAD_TOKEN"
```

### 5.2 创建受控开发任务

```sh
curl -fsS -X POST "$LAUNCHPAD_URL/api/agent/v1/projects/owner%2Frepo/tasks" \
  -H "Authorization: Bearer $LAUNCHPAD_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: issue-123-dev-1" \
  -d '{
    "request": "修复 Issue #123 中的超时问题并补充回归测试",
    "intent": "development",
    "writes": ["pull_request"],
    "target": { "type": "issue", "number": 123 },
    "contract": {
      "goal": "解决测试超时并确保 CI 稳定通过",
      "scope": ["src/", "test/"],
      "criteria": ["npm run check 通过", "新增回归测试稳定通过"],
      "endpoint": "reviewable_pull_request"
    }
  }'
```

### 5.3 上传看板脚本并试跑/发布自定义静态标签页

```sh
# 1. 上传脚本（或直接用 scripts/launchpad.py board-upload 批量上传）
curl -fsS -X PUT "$LAUNCHPAD_URL/api/agent/v1/projects/owner%2Frepo/board/scripts" \
  -H "Authorization: Bearer $LAUNCHPAD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"path":"builders/build_bench.py","encoding":"utf8","content":"#!/usr/bin/env python3\n..."}'

# 2. 试跑（不改动线上公开看板）
curl -fsS -X POST "$LAUNCHPAD_URL/api/agent/v1/projects/owner%2Frepo/board/extensions/bench/runs" \
  -H "Authorization: Bearer $LAUNCHPAD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"mode":"dry_run"}'

# 3. 确认无误后正式发布
curl -fsS -X POST "$LAUNCHPAD_URL/api/agent/v1/projects/owner%2Frepo/board/extensions/bench/runs" \
  -H "Authorization: Bearer $LAUNCHPAD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"mode":"publish"}'
```

---

### 5.4 领取和回写个人派单

在「Agent API 与令牌 → 派给我的本地 Agent」选定接单令牌。需要 `tasks` 作用域和本人当前项目读写权限。通过 MCP 的 `tools/call` 或 `POST /api/agent/v1/tools/<工具名>` 传入以下参数。

| 工具 | 示例参数 |
| --- | --- |
| `personal_jobs_list` | `{"project":"owner/repo"}` |
| `personal_job_update` | `{"project":"owner/repo","job_id":"<id>","expected_revision":1,"action":"claim"}` |
| `personal_job_update` | `{"project":"owner/repo","job_id":"<id>","expected_revision":2,"action":"progress","summary":"已复现，正在回归测试"}` |
| `personal_job_update` | `{"project":"owner/repo","job_id":"<id>","expected_revision":3,"action":"complete","summary":"测试通过，产物见 PR","pr_number":42}` |

仅处理本人明确指定的派单。核对 `full_name`、`issue_number` 与 `request`，领取成功后再执行。每次使用最新返回的 `revision`，遇到 409 请停止并重读状态。失败时用 `fail` 和 `summary` 说明原因。进度和结果摘要最多 2000 字符，更新会覆盖上次摘要。只有 `complete` 可附带已有 PR 编号，它不会触发发布或接管。不得回写密钥、令牌或私密日志。

### 5.5 个人 Agent 事件订阅、48 小时通知中心与 WebSocket/SSE 实时推送

面向本地个人 Agent（例如 Codeowner / Maintainer 在本机运行自主检视或决策脚本），LaunchPad 提供基于统一事件流的**低延迟事件订阅与中转**，免去本地 Agent 轮询 GitHub API：

- **职责与安全边界**：
  - 全部个人事件端点与 MCP 工具统一归入 **`read` 作用域**（自助管理写操作 `events_subscription_save`、`events_subscription_delete` 与游标推进 `events_ack` 在工具目录中显式标注 `read_only: false` / MCP `readOnlyHint: false`，属于 `read` 作用域的个人自助例外：仅影响本人个人订阅与个人消费游标，严格收敛于本人实时可读项目与 `token.project_ids`，绝不改动任何项目配置、任务或 GitHub 状态）。
  - **LaunchPad 不参与 GitHub 回写**：本地个人 Agent 收到事件后的检视、评论、决策等操作完全由本地 Agent 自行完成。
  - **与外部执行端（`/external/*`）严格隔离**：独立数据表与路由，不与项目级外部执行端/Webhook 转发混用。
  - **实时权限重验**：写入 48 小时通知中心、WebSocket/SSE 推送前以及 `/events/inbox` 拉取时均实时校验用户账号活跃状态、仓库访问权限、令牌未撤销/未过期及 `token.project_ids`。

#### 订阅管理与零 LLM 试跑

- `project_scope` 支持 `'all_accessible'`（自动覆盖本人当前有权限的全部项目，权限变动实时收敛）或 `'selected'`（显式指定 `project_ids`，支持数字 ID 或 `"owner/repo"`）。
- 可选 `target_token_id`：`null`（默认，本人全部含 `read` 作用域令牌均可见/可消费）、`"self"`（绑定当前令牌）或本人另一有效 `read` 令牌 ID；指定后仅该令牌可见/可消费，且该令牌撤销时自动级联停止匹配。
- `events` 支持全部 33 种个人订阅事件（含 `pull_request_review_comment.created`、`pull_request.review_requested`、`pull_request.synchronize`、`pull_request.assigned`、`issue.assigned`、`check_run.completed` 及平台告警事件等）。
- `personal_filters` 复用共享个人匹配内核：`mentions_me`、`review_requested_for_me`、`assigned_to_me`、`codeowner_me`、`authored_by_me`（多选为 OR 关系，所有命中原因写入 `match_reasons`）及 `exclude_self`（默认 `true`）；与结构化 `filters` 及可选 QuickJS WASM `filter_script` 为 AND 关系。
- 配额：单用户上限 30 条订阅；修改订阅需带乐观锁 `expected_revision`（冲突返回 `409 agent_event_subscription_revision_conflict`）。

```sh
# 1. 基于最近 7 天事件零 LLM 试跑规则
curl -fsS -X POST "$LAUNCHPAD_URL/api/agent/v1/events/subscriptions/dry-run" \
  -H "Authorization: Bearer $LAUNCHPAD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "project_scope": "all_accessible",
    "events": ["pull_request.review_requested", "issue.commented", "pull_request_review_comment.created"],
    "personal_filters": { "mentions_me": true, "review_requested_for_me": true, "exclude_self": true }
  }'

# 2. 创建个人订阅（覆盖本人有权限的全部项目）
curl -fsS -X POST "$LAUNCHPAD_URL/api/agent/v1/events/subscriptions" \
  -H "Authorization: Bearer $LAUNCHPAD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "待我检视与 @我 提醒",
    "project_scope": "all_accessible",
    "events": ["pull_request.review_requested", "issue.commented", "pull_request_review_comment.created"],
    "personal_filters": { "mentions_me": true, "review_requested_for_me": true, "exclude_self": true }
  }'
```

#### 48 小时通知中心补拉与游标隔离

- 命中事件经平台凭据脱敏后落入 48 小时留存的通知中心（单用户最多保留最新 5000 条，超期或超限自动清理）。
- **消费游标隔离**：默认按当前令牌隔离（`token:<token_id>`）；传入可选 `consumer_id` 时按 `consumer:<consumer_id>` 隔离（支持同一令牌多脚本独立消费，或轮换令牌后沿用同一 `consumer_id` 无缝续接）。
- `GET /api/agent/v1/events/inbox` 支持 `consumer_id`、`after_seq`、`since`、`project`、`subscription_id`、`limit`（1–200，默认 50）。省略 `after_seq` 时自动从当前 `consumer_key` 上次 `last_acked_seq` 继续返回；若该消费视角下存在早于当前游标之后已过期或被裁剪的事件，返回 `expired_gap: true`（严格按主体、令牌、仓库与订阅范围隔离，绝不跨主体或跨令牌误报）。
- `POST /api/agent/v1/events/ack` 提交 `{ "consumer_id"?: "...", "seq": 121 }` 单调推进游标（重复或更小 `seq` 幂等不回退；超出当前令牌可见高水位的越界 `seq` 返回 `400 agent_event_ack_out_of_range`）。

```sh
# 补拉未消费事件并确认水位线
curl -fsS "$LAUNCHPAD_URL/api/agent/v1/events/inbox?consumer_id=laptop-reviewer&limit=50" \
  -H "Authorization: Bearer $LAUNCHPAD_TOKEN"

curl -fsS -X POST "$LAUNCHPAD_URL/api/agent/v1/events/ack" \
  -H "Authorization: Bearer $LAUNCHPAD_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"consumer_id":"laptop-reviewer","seq":121}'
```

#### WebSocket（全双工首选）与 SSE（单向轻量流）实时推送

- **严格 Bearer Header 认证**：`/api/agent/v1/events/ws` 与 `/api/agent/v1/events/stream` **仅接受 `Authorization: Bearer bpat_...` 请求头，严禁在 URL query 参数中传递令牌**（携带 `token`/`access_token`/`auth` 等参数或 `bpat_` 值直接返回 `400 query_token_forbidden`）。
- **并发与背压保护**：单用户同时最多保持 5 条长连接（WS + SSE 合计，超限返回 `429 agent_event_connection_limit_reached`）；慢消费缓冲超限时主动断连（客户端携带最新 `after_seq` 重连补拉）；令牌撤销/过期（WS `4401`）或账号停用（WS `4403`）时立即断开；控制面安全停机时下发 `closing` 通知并优雅关闭。
- **WebSocket**（`GET /api/agent/v1/events/ws?consumer_id=<可选>&after_seq=<可选>&subscription_id=<可选>&project=<可选>`）：
  - 服务端 → 客户端：`{"type":"hello","consumer_key":"...","cursor_seq":120,"last_acked_seq":120,"latest_seq":125,"retention_hours":48,"expired_gap":false}`、`{"type":"event","seq":121,"event":{...}}`（自动先按序补发积压事件再无缝切入实时推送）、`{"type":"ack_ok","seq":121,"consumer_key":"...","advanced":true}`、`{"type":"pong","ts":...}`、`{"type":"error","code":"..."}`、`{"type":"closing","reason":"maintenance"}`。
  - 客户端 → 服务端：`{"type":"ack","seq":121}`、`{"type":"ping","ts":...}`。
- **SSE**（`GET /api/agent/v1/events/stream`，支持 `Last-Event-ID` 请求头或 `?after_seq=` / `?consumer_id=` / `?subscription_id=` / `?project=`）：
  - 首帧输出 `event: hello`，随后每条事件输出 `id: <seq>\nevent: message\ndata: <json>\n\n`，每 25 秒输出 `: keepalive\n\n` 心跳穿透网关与 Tunnel 超时。

```sh
# 使用 curl 或内置 Skill CLI 订阅 SSE 实时事件流
curl -fsSN "$LAUNCHPAD_URL/api/agent/v1/events/stream?consumer_id=laptop-reviewer" \
  -H "Authorization: Bearer $LAUNCHPAD_TOKEN"
```

### 5.6 上传图片到个人图床（`media_upload`）

个人 Agent API 令牌可把截图上传到 LaunchPad 托管图床，得到随机 `https://<host>/pr-media/<64 位随机十六进制>` 链接，直接贴进 Issue、PR 或评论即可显示。需要 `tasks` 作用域、令牌仓库范围包含目标项目，且持有者对该项目具备 `tasks.write` 权限（在仓库里只有 GitHub `read` / `triage` 权限的人不能上传）。

- **REST（推荐，原始字节）**：

```sh
curl -fsS -X POST "$LAUNCHPAD_URL/api/agent/v1/projects/owner%2Frepo/media" \
  -H "Authorization: Bearer $LAUNCHPAD_TOKEN" \
  -H "Content-Type: image/png" \
  --data-binary @screenshot.png
```

成功返回 `201`：

```json
{
  "ok": true,
  "tool": "media_upload",
  "result": {
    "url": "https://<host>/pr-media/<64 位随机十六进制>",
    "markdown": "![image](https://<host>/pr-media/<64 位随机十六进制>)",
    "format": "png",
    "bytes": 183204
  }
}
```

- **MCP 与统一工具接口**：`media_upload` 接收 `project` 与 `content_base64`。base64 需要由模型逐字输出，接近上限的图片体积很大，因此普通图片请优先使用上面的 `curl` 原始字节上传或下面的命令行脚本，`content_base64` 只用于很小的图片。`POST /api/agent/v1/tools/media_upload` 属于大请求体名单（16 MiB）。
- **命令行脚本**：`python3 scripts/launchpad.py media-upload owner/repo ./screenshot.png` 直接输出可粘贴的 Markdown 图片链接。
- **格式与校验**：只接受 PNG、JPEG、GIF、WebP，单张不超过 5 MiB（超过返回 `413 payload_too_large`）。格式只看文件头魔数，不看 `Content-Type` 和扩展名，返回识别出的格式（JPEG 返回 `jpg`）；SVG、HTML、视频及其他文件一律以 `400 media_upload_invalid_format` 拒绝。上传内容会复用平台凭据扫描，命中已登记凭据时返回 `400 media_upload_credential_detected` 且不产生可读链接。
- **前置检查与安装/来源**：服务端先完成令牌、项目范围、`tasks.write`、安装状态、公网地址和额度检查，再读取请求体。项目安装已停用/不可用时返回 `403 media_upload_installation_unavailable`；当前实例未配置公网 HTTPS 地址时返回 `409 media_upload_origin_missing`。
- **额度（按上传人滚动窗口）**：同一用户的所有令牌、所有项目合并计算：最近 1 小时最多 180 张（超出 `429 media_upload_hourly_limit`），最近 24 小时最多 1 GiB 上传字节（超出 `429 media_upload_daily_limit`）。窗口过后自动恢复；bot 自己的 `github_write` 贴图不占额度。
- **公开性、项目归属与留存**：
  - **拿到链接的人都能看图，私有仓库也一样**。上传前务必检查截图里有没有密钥、令牌或隐私内容。
  - 链接只在当前上传响应里返回一次，之后没有列表或查询接口，丢失只能重新上传；相同内容复用同一份存储文件，但每次上传仍生成新的随机链接并计入额度。
  - `project` 填准备贴图的仓库：bot 的 `fetch_github_media` 只按当前仓库解析托管图片，上传到 A 仓库却贴到 B 仓库时，GitHub 上能显示，但 B 仓库的 bot 读不到。
  - 上传后撤销令牌或停用账号，已经贴出去的图片仍可读取；项目删除后链接失效（404）。审计只记录上传人和项目，不记录链接或随机令牌。
  - 自建反向代理请把请求体上限放宽到至少 8 MiB（例如 nginx 默认仅 1 MiB）。
  - 图片要在 120 秒内传到实例，超时会断开并返回没有正文的 `408`。经隧道访问时，隧道到实例的速度也计算在内：传满 5 MiB 平均要达到约 45 KB/s，用 `content_base64` 上传时约 60 KB/s。遇到 `408` 时压缩图片后重试。

## 6. 并发控制、幂等与错误码

- **统一响应包络**：
  - 成功：`{ "ok": true, "tool": "<name>", "result": { ... } }`（写命令结果附带最新 `revision` 与 `command_id`）。
  - 失败：`{ "ok": false, "error": "<error_code>", "field"?: "...", "detail"?: ... }`。
- **常见错误码**：
  - `401 agent_token_required` / `invalid_agent_token`：缺少 Bearer 令牌，或令牌无效/过期/已撤销/账号已停用。
  - `403 token_scope_forbidden`：令牌未勾选该工具所需作用域（`detail.required_scope`）。
  - `403 token_project_forbidden`：令牌已限定项目范围，不包含目标项目。
  - `403 capability_forbidden`：令牌持有者当前在该项目上不具备对应底层权限。
  - `400 query_token_forbidden`：在 `/events/ws` 或 `/events/stream` 的 URL 查询参数中传入了令牌；必须改为 `Authorization: Bearer <token>` 请求头。
  - `400 agent_event_ack_out_of_range`：`events_ack` 提交的 `seq` 超出当前令牌可见收件箱高水位（`detail.max_ackable_seq`）。
  - `409 management_revision_conflict` / `agent_event_subscription_revision_conflict`：提交的 `expected_revision` 已过期（`detail.current_revision` 给出最新修订号），需重读后重试。
  - `429 agent_event_connection_limit_reached`：当前用户并发 WebSocket/SSE 长连接数达到上限（5 条）。
  - `400 media_upload_invalid_format` / `media_upload_invalid_base64` / `media_upload_credential_detected`：图床图片格式不支持（仅 PNG/JPEG/GIF/WebP）、`content_base64` 非法，或图片中包含已登记凭据。
  - `403 media_upload_installation_unavailable`：项目 GitHub 安装已停用或不可执行。
  - `409 media_upload_origin_missing`：当前实例没有配置公网 HTTPS 地址，无法生成可公开访问的图片链接。
  - `413 payload_too_large`：超出请求体上限（普通调用 1 MiB，`board_script_save` / `board_data_save` / `skill_save` / `knowledge_revise` / `mcp` / `media_upload` 统一工具为 16 MiB；REST 图床上传原始字节与单张图片上限为 5 MiB）。
  - `429 media_upload_hourly_limit` / `media_upload_daily_limit`：个人图床超出每人最近 1 小时 180 张，或最近 24 小时 1 GiB 滚动上限（`detail` 区分窗口与额度）。

---

## 7. GitHub Actions OIDC 免密上传看板数据（`/api/board-ingest/v1`）

除人工或外部 Agent 通过 `bpat_...` 操作看板外，GitHub Actions 工作流还可通过 **OIDC 短期身份令牌**直接向项目看板数据目录（`$BOARD_DATA_DIR`）写入测试/基准数据，无需在 GitHub Secrets 中存放长期令牌：

1. 管理员先在控制台「项目设置 → 接入与对外 → 公开看板」或调用 `board_oidc_rule_save` 新增规则（精确限定 `.github/workflows/<file>.yml`、受信任分支/标签 `refs`、非 PR 事件、目录前缀 `path_prefix` 及可选自动触发重建的 `trigger_extensions`）。
2. 通过 `GET /api/board-ingest/v1` 或 `board_oidc_rules_list` 获取当前部署的固定 `audience`（默认 `${LAUNCHPAD_URL}/api/board-ingest/v1`）。
3. 在 GitHub Actions 中开启 `permissions: { contents: read, id-token: write }`，以 `Authorization: Bearer <oidc_jwt>` 调用：
   - **单文件原始上传**：`PUT /api/board-ingest/v1/files/<path>`（或显式指定仓库 `PUT /api/board-ingest/v1/repos/<owner>/<repo>/files/<path>`；可选 `?rule=<id>&trigger=true|false`）
   - **多文件批量 JSON 上传**：`POST /api/board-ingest/v1/uploads`（或 `/repos/<owner>/<repo>/uploads`），请求体为 `{ "files": [{ "path": "...", "content": "...", "encoding": "utf8"|"base64" }], "rule_id"?: "...", "trigger"?: true }`
4. 上传内容经 fail-closed 凭据/私钥/预签名 URL（含 Gzip 解压）扫描后写入 `$BOARD_DATA_DIR`（构建自定义静态标签时以只读、非可执行方式挂载），并按规则自动触发对应静态标签重建。
