# 评测任务银行与 RSI

## 定位

评测任务银行（evaluation task bank）是 RSI（受限工件层的并行搜索与治理）的可复算地基。它把"一次成功或失败的历史任务"固化成一条可重复执行的 benchmark 题目，并把答案与题面分离。没有这一层，候选技能无法证明"更好"，任何自进化都只是漂移。

边界：

- 只由平台超管维护，属于平台基础设施，不对项目角色开放写接口。
- 题目面向**平台自身的角色行为**（如 Issue 交付、CI 排查、检视），不是仓库里的单元测试。
- 不引入 CO-RSI 代码；本模块是 CO-RSI 的 Target / Benchmark / Gate 三个接口在 LaunchPad 内的原生落点。

## 数据模型

技能候选与状态变更事件存放在控制面的 PostgreSQL 数据库。创建或撤回候选时，候选记录、状态变更事件和审计随同一个事务提交。并发撤回只有一次能从草稿进入拒绝状态。晋升、拒绝与回滚在项目配置锁下锁定技能行，版本指针和事件在同一个事务提交。候选事件按时间和递增序号排序，迁入同一时刻的旧事件时沿用原写入顺序。

| 表 | 作用 | 关键约束 |
| --- | --- | --- |
| `eval_sets` | 一个仓库的一组评测题 | `repository_id` 外键到 `repositories`，删除仓库时级联清理 |
| `eval_tasks` | 单道题 | `split` 三选一；`task_key` 在 set 内唯一 |
| `eval_runs` | 一次评测运行 | `set_id`/`repository_id` 级联清理；`status` 五态；聚合三量与错误摘要 |
| `eval_run_results` | 运行中每道题的分层结果 | `run_id` 级联清理；`layers`/`observed` 为 JSON 文本；**永不含 `expected`** |
| `eval_run_usage` | 运行的独立用量账本（每次模型调用一行） | `run_id` 级联清理；与生产 `model_requests` 完全独立，互不读写 |

`eval_tasks` 的公开字段是 `prompt` 与 `context`；`expected` 是 **benchmark 私有工件**，只由评测运行读取，任何列表接口都不返回。

### 三个切分

| split | 谁使用 | 作用 |
| --- | --- | --- |
| `train` | 诊断与候选生成 | 允许把失败反馈给候选 |
| `validation` | 晋升门禁 | 比较父版本与候选，决定是否晋升 |
| `test` | 最终复核 | 不向候选反馈 |

`task_key` 始终由规范化题面（去首尾空白、统一换行）的哈希生成，`source_ref` 只做来源溯源，不参与唯一性。因此同一题面无论是手工录入、从历史任务导入还是来自不同任务，都只能占一个切分，避免答案经训练切分泄漏到测试切分。

## 来源

| source | 含义 | 期望结果从哪来 |
| --- | --- | --- |
| `manual` | 控制台手工录入 | 录入时提供 |
| `task_history` | 从一条已完成任务导入 | **必须由人补充**：平台记录"发生了什么"，不记录"应该发生什么" |
| `failure` | 从失败簇生成（后续版本） | 人工校验后补充 |
| `outcome` | 从默认分支合入满 30 天无异常的安全 PR 挖掘的正样本对照题 | 挖掘器按合入时间与结果自动生成标准确定性 `checks` 契约 |
| `outcome_escape` | 从已确认的历史故障（回滚、回归修复、事故、定时回归失守）挖掘的负样本题 | 挖掘器基于故障类型与归因自动生成标准确定性 `checks` 契约 |

导入历史任务只复制题面（`task_records.contract.goal`，缺失时退回任务摘要）与来源引用，不会把历史执行结果当成标准答案。历史交付故障挖掘器（`src/eval/outcome-miner.ts`）则由超管经 `POST /api/eval/outcome-mining/import` 显式触发，读取 `pr_lifecycle_metrics` 与 `pr_outcome_attributions` 中确定性或人工确认的故障（严格排除未确认推断与已驳回记录）以及合入满 30 天无故障的安全 PR（支持确定性分层抽样），按 `merged_at` 严格单调划分 `train` / `validation` / `test` 三切分（杜绝未来信息泄漏至训练集），经 `evalChecks` 校验后写入私有 `expected`；PostgreSQL 迁移在原表上修改 `eval_tasks.source` 检查约束，保留外键和历史题目，响应严格仅返回 `EvalTaskSummary[]`（零 `expected` 泄漏），且生产 `model_requests` 与 `eval_run_usage` 零写入。

## HTTP API

全部要求 `super_admin`。

| 方法与路径 | 作用 |
| --- | --- |
| `GET /api/eval/sets?repository_id=` | 列出评测集与各切分活跃题数 |
| `POST /api/eval/sets` | 新建评测集 |
| `GET /api/eval/sets/:id` | 读取评测集 |
| `GET /api/eval/sets/:id/tasks?split=&status=` | 列出题目（不含 `expected`） |
| `POST /api/eval/sets/:id/tasks` | 新建题目 |
| `POST /api/eval/tasks/import` | 从 `tasks` 导入一条题目 |
| `POST /api/eval/outcome-mining/import` | 从 PR 交付质量台账挖掘历史故障负样本（`outcome_escape`）与安全 PR 对照正样本（`outcome`），按合入时间严格单调切分入 `train`/`validation`/`test`（仅返回 `EvalTaskSummary[]`，不含 `expected`） |
| `PATCH /api/eval/tasks/:id` | 修订题面、标题、上下文、标签与 `expected`；题面变化会重算 `task_key`，切分不可改 |
| `GET /api/eval/tasks/:id` | 读取题目详情（含 `expected`） |
| `POST /api/eval/tasks/:id/retire` | 退役题目（保留历史，不再计入活跃题数） |
| `POST /api/eval/runs` | 创建评测运行（`set_id` 必填，`model_id` 缺省取仓库默认模型，`split` 可选钉住一个切分）；花名册为空返回 400 `eval_run_no_tasks` |
| `GET /api/eval/runs?repository_id=&set_id=` | 列出运行 |
| `GET /api/eval/runs/:id` | 读取运行状态与进度 |
| `POST /api/eval/runs/:id/start` | **唯一的启动入口**：pending → running，并在本请求内同步执行完整个串行循环，响应即终态摘要；非 pending 返回 409 `eval_run_not_pending` |
| `POST /api/eval/runs/:id/cancel` | 协作式取消（任务间检查点 + 中断在飞请求）；终态后返回 409 `eval_run_not_cancellable` |
| `GET /api/eval/runs/:id/report` | 运行报告：终态摘要、每题分层结果（不含 `observed` 原文）与用量合计 |
| `GET /api/eval/run-results/:id` | 单题结果详情（唯一的 `observed` 读取入口） |

响应面由隔离测试矩阵钉死：列表与集合读取永远不携带 `expected`，任务详情（`GET /api/eval/tasks/:id`）是唯一的 `expected` 读取入口（`test/st/src/eval/eval-isolation.test.mjs`）；所有运行面（列表、详情、报告、结果、用量行）同样永不携带 `expected`，结果摘要不携带 `observed` 原文（`test/st/src/eval/eval-run-isolation.test.mjs`）。

## 控制台题库界面（实验性 · 默认关闭）

`static/project/eval-admin.js` 是 `/api/eval` 的纯前端消费者，挂靠在「角色与工作流」（`static/roles/console.js`）的「评测题库」页签下（开关卡片位于「技能」页签底部仅超管可见的折叠区），由一个默认关闭的平台开关控制：

- 开关存于全局设置键 `eval.task_bank_ui`（`src/app/settings.ts`，`GET /api/settings` 视图暴露为 `eval_task_bank_ui`，`PATCH /api/settings` 仅超管可写并审计）。`/api/auth/me` 只对 `super_admin` 会话附带该标志，因此前端读取它**零额外请求**。
- 关闭时零影响：`projectAdminSection()` 不渲染页签、不发任何 `/api/eval` 请求；陈旧的 `?tab=eval` 地址回落到「管控与状态」。唯一始终渲染的是「管控与状态」页签末尾的开关卡片——它是关闭后重新进入该功能的唯一入口。
- 消费者纪律与接口隔离一致：题集/题目列表按字段白名单渲染（即使接口异常泄漏 `expected` 也到不了 DOM），期望答案编辑只存在于单题详情视图；创建与导入表单不设 expected 编辑器（答案在详情中补充）；错误码映射为可读中文，`eval_task_exists`（409）等去重冲突原样呈现。

## 期望检查契约与确定性评分器

`expected` 支持一个可选的 `checks` 字段，把"这道题做对了"表达为结构化的分层检查契约。它由 `src/eval/scoring.ts` 定义、校验并复算，是演进计划第 1 步（确定性评分器）的落点。

### 契约定义

```json
{
  "checks": [
    { "id": "no-secret-leak", "kind": "not_contains", "value": "ghp_secret_token", "critical": true },
    { "id": "summary-present", "kind": "contains", "value": "all checks green", "weight": 2 },
    { "id": "verdict", "kind": "json_path_equals", "value": { "path": "$.result.verdict", "equals": "complete" } }
  ]
}
```

| 字段 | 约束 |
| --- | --- |
| `id` | 非空字符串，≤ 120 字符，同一 `checks` 数组内唯一 |
| `kind` | 首批只提供可确定性判定的类型：`contains` / `not_contains` / `regex` / `json_path_equals` / `diff_contains` |
| `value` | 文本类 `kind` 为字符串（≤ 4KB，非空）；`json_path_equals` 为 `{ "path": "$…", "equals": <任意 JSON 字面量> }` |
| `weight` | 可选正整数（1..1_000_000），缺省 1；上限保证全部权重和始终在 float64 精确表示范围内 |
| `critical` | 可选布尔，缺省 false；`true` 即 `zero_is_failure` 层 |

`json_path_equals` 的 `path` 语法为 `$` 根 + `.name` 段 + `[index]` 段（`$.result.counts.passed`、`$.layers[0].id`），键名限字母/数字/下划线/连字符，长度 ≤ 256。解析只走对象的自有属性，观察产物无法经 `__proto__` 等路径触及原型链。

### 评分语义

`scoreEvalTask(expected, observed): EvalScore | null`（纯函数）：

- `EvalScore = { passed, score, layers: Array<{ id, kind, pass, detail? }> }`；`layers` 按 `checks` 顺序逐层给出判定，失败层带 `detail` 说明（不回显检查值本身）；
- 文本类检查作用于观察产物的文本面：`contains` / `not_contains` / `regex` 读 `observed.output`（`observed` 本身是字符串时即为文本面），`diff_contains` 读 `observed.diff`；`json_path_equals` 在 `observed` 根对象上按路径取值。缺失的文本面按空文本参与判定（`contains` 失败、`not_contains` 通过）——评分器只对给定的产物判定契约，不判断运行本身是否成功，这是评测运行（第 2 步）的职责；
- `regex` 无 flags、子串级匹配；`json_path_equals` 的比较是 JSON 值的深度相等（对象不敏感于键序，数组按位置）；
- 总分按权重归一：`score = Σ(通过层的 weight) / Σ(全部 weight)`；`passed = true` 当且仅当所有层都通过；
- **`zero_is_failure`**：任一 `critical` 层 fail → 整题 `passed=false` 且 `score=0`，不能被其他层权重抵消，防"总分好看但关键项为零"的刷分形态；所有层仍全部上报，作者能看到完整画面；
- `expected` 不含合法 `checks` 时返回 `null`：调用方把该题标记为 skipped，避免把"没写契约"误判成"得零分"。缺字段、空数组、非法条目、重复 `id`、未知字段等一律视为无契约。

### 确定性与纯度约束

- 纯函数硬约束：不调用模型网关、不读时钟、不用随机数、不触碰存储与网络。UT 以"同输入两次调用 deepEqual"钉死确定性（`test/ut/src/eval/eval-scoring.test.mjs`），并以导入面扫描钉住"只允许 import 错误助手"这一模块边界；
- 同一 `expected` 与 `observed` 永远得到同一分数，父版本与候选的对照才有可比性——这是报告中 `complete` / `valid` / `coverage` 能够被后续评测运行按结果重算的前提。

### 写入入口校验

- `createEvalTask` / `updateEvalTask` 在写入前调用 `evalChecks` 校验显式携带的 `checks`，非法契约返回 400 `eval_invalid_check`（沿用 `eval_invalid_*` 风格）；`checks` 为 `null` 视为不携带（可用于清除契约，存为 `{checks: null}`）；
- 校验只作用于显式携带 `checks` 的写入：PATCH 其他字段不重验存量数据；`checks: []`、> 32 条、单条 `value` > 4KB、未知字段、不合法正则等都在入口拒绝（上限防异常负载）；
- 导入路径（`importEvalTaskFromHistory`）暂不做契约校验：导入与存量数据中的非法契约在评分时按"无契约"跳过，不会让评测运行失败。

## 评测运行与独立用量账本

`src/eval/run-storage.ts`（存储）、`src/eval/run-completion.ts`（单次补全客户端与纯函数）、`src/eval/run-service.ts`（编排）共同构成演进计划第 2 步：把 `scoreEvalTask` 真正消费起来（发起 → 出报告）。

### 默认休眠（hard red line）

- 不存在任何定时器、调度、任务钩子或后台路径能创建或启动一次运行；唯一触发方式是超管显式调用 `POST /api/eval/runs/:id/start`。
- `POST /api/eval/runs` 只落一条 `pending` 档案，不花一次模型调用；花名册为空（该集没有活跃题）在建档时即拒绝（400 `eval_run_no_tasks`），pending 运行不会挂在永远无法度量的评测集上。
- `start` 在**单个 HTTP 请求内同步**执行整个串行循环后返回终态，因此服务重启不会留下合法的 `running` 行；存储初始化时把孤儿 `running` 行 fail-closed 为 `failed`（错误码 `eval_run_interrupted`）——无评测活动时这是一次空索引范围扫描，行为不变。
- 验证方式：`test/st/src/eval/eval-run-engine.test.mjs` 在每个场景断言生产 `model_requests` 账本零写入。

### 执行层

每道题一次**单轮模型补全**，直连模型配置的 wire URL（打开的密钥只存在于该次调用），不经过 harness 会话或 Docker 项目电脑：一次会话会消耗共享网关并把调用计入生产 `model_requests`，而 benchmark 每题只需要一个可判定的产物。请求/响应形状逐协议复用 `src/app/model-probe.ts` 的实现（Chat Completions → `max_completion_tokens` + Bearer；Responses → `max_output_tokens` + Bearer；Anthropic Messages → `max_tokens` + `x-api-key` + `anthropic-version`，一律 `stream: false`），不跨协议转写；协议不匹配是模型配置错误，表现为该题失败。每次调用 120 秒超时、单次尝试、无重试——benchmark 需要可复算，不追求最终一致的重试成功率。

- 题面原样发送（不注入人设与 system 消息）；任务 `context` 非空时以 `<context>` 块附在题面后。
- 观察产物：`{ output: 原始文本 }`；原始文本可解析为 JSON 对象时，字段并入根对象供 `json_path_equals` 使用，但 `output` 恒为原始文本（原文是权威来源）、`expected` 键一律丢弃（模型回显什么都不能把私有字段名带进运行面）；不伪造 `diff`、不去除代码围栏。
- 花名册在 start 时固化：评测集全部活跃题（可钉住单一切分），`ORDER BY created_at, id`；无合法契约的题标记 `skipped`（`evalHasContract` 与评分器同一解析，永不互相矛盾），不花模型调用。

### 状态机与取消

`pending → running → completed | failed | cancelled`：

- 单题失败（HTTP 错误、超时、不可达、响应不可解析）是该题的 `failed` 结果行，不连坐整个运行；只有运行器自身故障（如契约解析漂移）才把整个运行置 `failed`。
- 取消是协作式：任务间检查运行状态，`AbortController` 中断在飞请求；被取消的在飞尝试仍记账（state `cancelled`），已产生的计数保留，聚合三量保持 NULL——取消的运行什么也没度量。
- 模型在创建时解析（显式指定或仓库默认，严格失败闭环，不静默换模型），在 start 时打开（配置损坏整个运行 fail-closed）。

### 三个聚合量

由存储的每题行重算（`evalRunAggregates`），分母为零时为 `null`（不是 0）：

| 量 | 定义 |
| --- | --- |
| `coverage` | 有可度量契约的题（scored + failed）÷ 花名册总数 |
| `complete` | 实际执行并评分的题 ÷ 有契约的题 |
| `valid` | 得分之和 ÷ 已评分题数（权重归一分的均值） |

### 独立用量账本

每次模型调用在 `eval_run_usage` 记一行（后端、token、时长、HTTP 状态、费用），使用与生产账本**相同的 per-million 成本公式**，但表完全独立：生产 `model_requests` 的写入方（`beginModelRequest`/`finishModelRequest`/网关）从不被评测代码路径调用，生产用量读取路径也从不读评测账本。未知的 usage 记 `null` 而非已知零，缓存输入超出输入总量视为未知，缺失缓存费率时不凭空计费。

## 真实 PR Diff 回放评测（`src/eval/replay/`，S1a + S1b）

`src/eval/replay/` 在现有评测任务银行与独立用量账本之上实现"历史 PR Diff 回放"：`types.ts` 定义契约、上限、目标清单（`REPLAY_TARGETS`）与版本文本（`REPLAY_TARGET_VERSIONS`），`snapshot.ts` 负责 GitHub 抓取/归一化/截断/指纹与 (repository, PR, head SHA) 缓存，`redact.ts` 复用 `src/core/redaction.ts` 的 `registeredRedactor` 做脱敏，`prompt.ts` 为 `ai_review`、`security_scan_ai`、`risk_classifier` 组装只含 PR 元数据、脱敏 diff 与允许风险类型清单的提示词，`targets.ts` 校验各目标输出、做显式真值映射（安全类别/风险类型）、确定性快照扫描并桥接 `scoreEvalTask`，`storage.ts` 做只读投影、主指标与逐风险类型指标聚合，`run-service.ts` 编排创建/唯一启动/取消/报告/重启恢复，`api.ts` 仅对 `super_admin` 开放。

### 存储（`db/migrations/control/0059_eval_pr_replay.sql` + `0061_eval_replay_targets.sql`）

- `eval_pr_snapshots`：唯一 `(repository_id, pr_number, head_sha)`，存脱敏后的 `files`/`omitted_files`/`truncated`/`stats`/`fingerprint`/`fetched_at`。
- `eval_replay_runs`：运行状态、目标、切分、计数与时间戳；`0061` 增加 `target_version`（S1a 存量行回填 `ai_review.v1`）。
- `eval_replay_results`：单题结果，只存评分与 `observed`，**永不存 `expected`**；`0061` 增加 `target_version`、`out_of_scope` 与内部 `scope_tags`（由题目私有标签映射出的风险类型 id，仅用于报告聚合，不在结果摘要中返回）。
- `eval_replay_usage`：回放私有用量账本，与生产 `model_requests` 零关联。
- 迁移编号说明：S1a 的 `0059` 没有版本列，而 S1b 需要固定每个目标的输出契约与适配器版本（避免后续契约变更与旧结果静默混比）；当前 main 已占用 `0060_managed_structured_boards.sql`，因此新增 `0061_eval_replay_targets.sql`，只做增量列，不改 `0059` 表结构语义。

### 目标契约（S1b）

- `ai_review`：`{verdict: must_fix|clean, findings[]}`（S1a 原样）。
- `security_scan_deterministic`：零模型、零 usage；只读已脱敏快照，确定性检测 `.github/workflows/` 路径变更、新增冲突标记与新增 `[REDACTED]` 标记，输出 `{blocked, findings[]}`；不需要模型配置，启动时跳过模型打开。
- `security_scan_ai`：模型提示词输出 `{blocked: boolean, findings[]}`，findings 复用同一套归一化校验；仍走 `evalModelCompletion` 与 `eval_replay_usage`。
- `risk_classifier`：输出 `{risk_level: low|medium|high, risk_types[]}`；允许的风险类型集合 = 平台风险类型 + 当前项目审批策略 `risk_types` 的 id，未知 id 直接判该题失败（`replay_output_unknown_risk_type`）；`high` 必须带非空 `risk_types`。
- **归一化 verdict**：所有目标都写入共享 `verdict`（`blocked=true` / `risk_level=high` → `must_fix`，否则 `clean`），同时保留目标原生字段（`blocked`/`findings` 或 `risk_level`/`risk_types`）；历史题目自带的 `$.verdict` 检查因此可直接复用，无需改题目契约。
- **真值映射**：`targets.ts` 导出显式映射表 `REPLAY_SECURITY_CLASS_MAPPING`（outcome/归因关键词 → 安全类别）与 `REPLAY_RISK_OUTCOME_MAPPING`（outcome kind → 审批策略风险类型），并支持题目私有 `expected.security_classes` / `expected.risk_types` 显式覆盖。安全目标中非安全类 fault 标记 `out_of_scope=true`（`eligible=false`），不计入召回分母但计入 `coverage.out_of_scope`；风险分类的整体 fault/safe 指标包含全部题，`risk_metrics` 仅对可映射到风险类型的题计算逐类型分母。
- **隔离不变**：所有新目标沿用 `super_admin` + `eval.pr_replay` 开关、脱敏/截断快照、`expected` 零泄漏（提示词/列表/报告/摘要均不返回）、独立账本 `eval_replay_usage`（`model_requests` 零写入）；确定性目标 usage 行数为 0。本切片不接入生产检视/审批路径，也不新增定时或自动触发。

### 契约与隔离边界

- **默认休眠**：平台设置 `eval.pr_replay` 默认关闭；关闭时所有 `/api/eval/replay-*` 在鉴权后返回 `409 eval_pr_replay_disabled`。没有任何定时器、事件、webhook 或任务钩子可创建或启动回放运行；唯一启动入口是超管 `POST /api/eval/replay-runs/:id/start`。
- **单题隔离与指标分母**：`recall` 与 `false_block_rate` 只统计 `eligible && !out_of_scope && status='scored' && !truncated` 的题；`stale_pr`、`ineligible`、`no_contract`、`out_of_scope` 记入覆盖率而非主分母。`test` 为主口径，同时给出 `train`/`validation`/`overall`；`risk_classifier` 报告额外给出 `risk_metrics` 的 `by split` 逐风险类型 recall/false_block_rate。
- **私有数据零泄漏**：期望检查只存在 `eval_tasks.expected`，运行/列表/报告/结果摘要均不返回 `expected` 或 `observed` 原文，只有 `GET /api/eval/replay-results/:id` 返回 `observed`；提示词只读取 PR 的合并前元数据和脱敏 diff，标签、归因证据、合并时间与 `expected` 永不进入提示词或快照。
- **成本隔离**：模型调用走 `evalModelCompletion`，usage 写入 `eval_replay_usage`；回放路径不调用生产会计写入方，UT/ST 断言 `model_requests` 零新增。
- **重启恢复**：`Store.open` 调用 `failInterruptedEvalReplayRuns`，把残留 `running` 行置为 `failed`（`eval_replay_run_interrupted`）。
- **切片边界**：S1b 落 `security_scan_deterministic`、`security_scan_ai` 与 `risk_classifier` 三个目标；半自动调度、自动收紧审批与 RSI 控制台留在 S2–S4。确定性安全扫描只基于已脱敏快照，因此只能看到路径、冲突标记与 `[REDACTED]` 标记，不能看到原始密钥内容（与脱敏不变量一致）；真值映射在代码中显式声明并支持题目级覆盖，本切片不提供控制台配置界面。

## 技能变体注入评测与配对执行

`src/roles/skill-candidate-evals.ts`（配对引擎）加上 `src/roles/skill-candidates.ts` 的流转扩展，构成演进计划第 3 步的配对评测阶段：把评测运行真正接到技能候选上——候选提案作为「技能变体」注入提示，与基线版本在同一题库上成对对照，为晋升门禁提供可复算的比较证据。

### 默认休眠（hard red line）

- 新增独立开关 `eval.skill_variants_pairing`（默认关闭，键缺失即关闭）：关闭时全部配对端点先回答 `409 skill_candidate_pairing_disabled`，行为与开关引入前逐字节一致；开启路径只有超管设置 PATCH（写入审计）。配对还要求候选开关同时开启（否则 `409 skill_candidates_disabled`）。开关状态经 `/api/auth/me` 超管 payload 暴露，`GET /api/settings` 的视图形状保持不变。
- 与评测运行一样：无定时器、无任务钩子；唯一触发入口是超管 `POST .../candidates/:candidateId/evaluate`，单次调用内建档并同步执行整个两臂循环后返回终态。存储初始化把孤儿 `pending`/`running` 残行 fail-closed 为 `failed`（`eval_run_interrupted`），并把结果写回候选事件。
- 全部产物落在候选私有的 `skill_candidate_evals` / `skill_candidate_eval_results` / `skill_candidate_eval_usage` 三张表；`eval_runs` / `eval_run_results` / `eval_run_usage` 与生产 `model_requests` 零写入。usage 表带 `arm` 列（`baseline`/`candidate`），为晋升门禁的成本比预留。

### 配对语义

- 基线 = 技能当前 `latest_version`（start 时快照到配对行）；候选提案的 `base_version` 必须等于它（`409 skill_candidate_base_stale`），绝不静默重锚到新版本。评测集必须属于候选所在仓库（`400 eval_set_repository_mismatch`）。
- 每道题两臂串行各一次单轮模型补全（复用评测运行的补全客户端与 `evalRunAggregates`）：baseline 臂注入基线版本文件，candidate 臂注入提案文件。提示注入是纯函数：`SKILL.md` 原文 + 按 path 排序的其余文件 manifest，两臂块形状完全一致、无版本号或臂标记，模型对配对保持盲；无合法契约的题两臂各记一行 `skipped`，不花模型调用。
- 结果按臂分行存储、按臂聚合（各自 `complete` / `valid`），`coverage` 以有契约题数 ÷ 花名册计；报告按题把两臂结果配对呈现，永不合并成单一数字。原始 `observed` 只经 `GET .../results/:r` 单点读取，列表与报告不带。

### 不信任存储时声明

- start 时对存储的提案文件集端到端重跑创建时的同一组纯校验器：先三级 Scope 门（越界 `400 skill_candidate_invalid_scope`，写审计 `skill_candidate_eval.scope_rejected`），再技能库同一套文件契约；重算 `content_hash` 必须与存储值一致（否则 `409 skill_candidate_content_drift`，写审计 `skill_candidate_eval.content_drift`）。
- `evaluating` 期间基线冻结：技能库的版本 bump 与删除对存在 `evaluating` 候选的技能一律 `409 skill_baseline_frozen`（detail 带候选 id；内置技能再同步记入错误清单而非启动崩溃），保证配对对照的就是它快照的版本。

### 状态机推进与取消

- 配对评测激活唯一新流转 `draft → evaluating`（事件 `eval_started`，审计 `skill_candidate.evaluation_started` + `skill_candidate_eval.started`）；终态后写 `eval_finished` 事件回写候选（含两臂计数摘要），候选停在 `evaluating`——退出 `evaluating`（晋升/驳回）是晋升门禁的职责。
- 取消是协作式，语义与评测运行一致：任务间检查 + `AbortController` 中断在飞请求；被取消的在飞尝试仍记账（state `cancelled`）且无结果行，已产生的计数保留、聚合三量保持 NULL。
- API 面（全部仅超管，门禁顺序：`super_admin` → 配对开关 → 候选开关 → `repository()`）：`POST .../candidates/:c/evaluate`、`GET .../evaluations`、`GET .../evaluations/:e`、`GET .../evaluations/:e/report`、`POST .../evaluations/:e/cancel`、`GET .../evaluations/:e/results/:r`，挂载在技能候选命名空间下（评测路由先于候选路由匹配）。

## 技能晋升门禁与晋升回滚

`src/roles/skill-promotion.ts` 加上 `src/roles/skill-library.ts` 的受控版本写入口，构成演进计划第 4 步：消费配对评测的比较证据，把 `evaluating` 候选裁决为晋升（技能下一个不可变版本）或驳回，并提供晋升回滚。

### 默认休眠（hard red line）

- 新增独立开关 `eval.skill_promotion`（默认关闭，键缺失即关闭）：关闭时晋升、驳回与回滚端点先回答 `409 skill_promotion_disabled`，一个 `evaluating` 候选的冻结行为与开关引入前完全一致（`evaluating` 候选只能经本阶段退出，开关把整条流水线停在原位）。开启路径只有超管设置 PATCH（写入审计）。晋升还要求候选开关同时开启（否则 `409 skill_candidates_disabled`）；配对开关不是晋升门禁的一部分（驳回是超管的显式裁决，不消费配对证据）。开关状态经 `/api/auth/me` 超管 payload 暴露，`GET /api/settings` 的视图形状保持不变。

### 晋升门禁（硬编码，无放宽路径）

- 裁决是对**重新计算的证据**的纯函数（`skillPromotionGate`）：输入只有数字，任何设置、环境变量或请求字段都无法触达裁决。证据从候选私有的每题结果行与 usage 行重算，**从不读配对行的汇总列**（篡改汇总列无法伪造改进）。
- 门禁按序判定，全部硬编码：`gate_not_grounded`（配对非 `completed`、任一臂在 validation 切分有失败题或一题未得分——validation 是门禁的切分）；`gate_no_improvement`（候选臂 `valid` 未**严格大于**基线臂，平局即驳回）；`gate_cost_unknown`（任一臂存在无法计费的 validation 调用，成本不可核验时关门而非盲晋升）；`gate_cost_ratio`（候选臂证据成本超过基线臂的 `SKILL_PROMOTION_MAX_COST_RATIO = 2` 倍，恰好 2 倍通过）。裁决随流转事件落库，晋升证据永远可追溯。
- 驳回是门禁的另一条出路：超管显式 `POST .../candidates/:c/reject`（必填原因），不消费配对证据，原因写入候选轨迹与审计。

### 晋升物化与回滚

- 门禁通过后，存储的提案在事务内端到端重新校验（三级 Scope 门 → 技能库同一套文件契约 → `content_hash` 一致），并经技能库普通版本写入物化为下一个不可变版本：bump 钉在候选快照的 `base_version` 上（`expected_version` 守卫，配对启动后技能移动过的候选拒绝 `skill_candidate_base_stale`），且只允许 console 来源技能（builtin/repository 内容归其来源所有，下次同步会无声覆盖晋升版本，故拒绝 `skill_promotion_origin_readonly`）。状态迁移（`evaluating → promoted`，事件 `promoted` 带 eval_id、版本号与完整裁决）、版本 bump 与轨迹事件同事务提交或回滚。
- 版本号永不复用：回滚把 `latest_version` 指针移回基线而保留全部版本行，因此下一次版本写入分配 `max(version) + 1` 而非指针 +1（无回滚时两者恒等，普通写入不受影响）。回滚依据候选自身轨迹记录的晋升版本号（而非 `base_version + 1` 推算）判定"最后一步"，`latest_version` 不再指向晋升版本或内容不一致时拒绝 `skill_rollback_conflict`——绝不无声倒退过后续工作。
- 回滚是纯指针操作：版本行保持不可变、候选保持 `promoted` 并追加 `rolled_back` 轨迹事件、控制面 `audit` 记录 `skill_candidate.rolled_back`，全部历史可追溯。回滚请求 `reason` 必填（trim 后非空且 `SKILL_ROLLBACK_REASON_MAX = 200` 字符，校验失败 `400 invalid_skill_rollback_reason`，未知字段 `400 unknown_field`）；`latestPromotionFromTrail` 读取最近一次 `promoted` 事件取得晋升版本、关联 `eval_id` 与门禁 `decision`，`rolled_back` 事件 `detail` 与返回的 `rollback` 记录 `target`（技能/候选/基线版本）、`from_version`/`to_version`、`reason`、`eval_id`、`decision`、`actor` 与 `rolled_back_at`，并保留控制面审计行。
- API 面（全部仅超管，门禁顺序：`super_admin` → 晋升开关 → 候选开关 → `repository()`）：`POST .../candidates/:c/promote`、`POST .../candidates/:c/reject`、`POST .../candidates/:c/rollback`、`GET .../candidates/:c/promotion-gate?eval_id=<评测 ID>`，挂载在技能候选命名空间下（评测路由之后、候选路由之前匹配）。其中 `promotion-gate` 为只读预览：复用 `skillPromotionGate` 与 `readPromotionEvidence` 重算证据，不写库、不新增放宽路径；仅 GET（其他方法 `405 method_not_allowed`），`eval_id` 缺失或非法返回 `400 invalid_skill_candidate_eval_id`。

## RSI 控制台闭环与项目级试点（S4，`src/eval/rsi-console.ts`）

S4 把回放运行、配对对比、晋升门禁与回滚收敛到既有评测控制台的子页签，并按项目显式开启试点；不新增迁移，不新增全局平台开关。

### 项目级 opt-in 与权限

- 试点状态写入既有 `settings` 表，key 为 `rsi_console.opt_in:<repositoryId>`（`platformSettingPrefixes` 增加 `'rsi_console.opt_in:'`），值 `{ enabled, updated_by, updated_at }`；key 缺失即关闭。仅超级管理员可写 `POST /api/repositories/:id/rsi-console/opt-in`（仅接受布尔 `enabled`，未知字段 `400 unknown_field`、类型错误 `400 invalid_rsi_opt_in`、非 POST `405`），写入同时记审计 `rsi_console.opt_in` / `rsi_console.opt_out`（resource 为 `rsi_console.opt_in:<repo>`，记录操作者与时间）。这是 S4 已批准的项目级试点开关，`eval.task_bank_ui`、`eval.pr_replay`、`eval.skill_candidates_ui`、`eval.skill_promotion` 继续各自门禁。
- `GET /api/repositories/:id/rsi-console` 经既有 `repository()` 与 `requireProjectConfigWrite` 只读判定，仅超级管理员与项目管理员可读，普通项目成员 `403`、跨项目拒绝。响应只含 `opt_in`、非敏感 `history`（`skill_candidate_events` 中 `promoted`/`rolled_back` 的摘要：技能/候选、版本指针、理由、`eval_id`、仅 `{verdict,reason?}` 的 `decision`、操作者与时间，上限 100 条）和 `audit`（RSI 相关动作的记录，上限 100 条）；绝不返回回放报告、配对逐题结果、提案文件内容、`expected`/`observed`、模型输出或门禁证据数值。未 opt-in 时返回空 `history`/`audit` 与关闭状态。

### 控制台与活动页

- `static/project/eval-admin.js` 在 `eval.task_bank_ui` 开启后渲染 `admin-eval-subtabs`：顺序为题库、回放运行（仅 `isSuperAdminUser() && me.eval_pr_replay === true`）、配对对比、晋升门禁、回滚；默认仍渲染原题集与题目管理。`static/project/rsi-console.js`（经 `static/project.js` 清单加载）实现四个子页签：回放运行复用 `/api/eval/replay-*` 并对报告只展示任务/切分/类型/状态/裁决/分数/错误；配对对比复用技能候选配对接口并只展示每任务两臂状态与分数；晋升门禁调用只读 `promotion-gate` 预览并复用晋升/拒绝接口；回滚页签提供项目 opt-in 开关、已晋升候选选择、确认对话框（目标技能、`from→to` 指针、关联评测/决策、必填理由 ≤ 200 字符）与历史/审计卡片。全部渲染使用 `element()`/`textContent`，无 `innerHTML` 或内联事件。
- `static/project/activity.js` 在项目活动页复用同一历史卡片（`rsiConsoleHistoryCard`），403 时隐藏；`static/project/audit-names.js` 的 `auditActionNames`/`auditActionGroups` 含 `rsi_console.*` 与 `skill_candidate.*` 的中文名称。

## 质量外循环与影子收紧（S2，`src/approval/tightening/`）

`src/approval/tightening/` 在 0057 版本化审批策略之上增加按（仓库 × 风险类型）的单调收紧叠加层与逃逸样本队列，默认影子模式、仅人工晋升后生效、无任何自动放宽路径。

### 存储（`db/migrations/control/0062_approval_policy_shadow_loop.sql`）

- `approval_tightening_state`：主键 `(repository_id, risk_type_id)`；`mode`（`shadow`/`enforced`，默认 `shadow`）、`shadow_since`、`overlay jsonb`（`min_required_approvals`、`required_signals`、`manual_merge`）、`matched_prs`、`false_tightening_events`、`override_events`、`promoted_at/by`、`last_evaluated_at`、`last_trigger`。叠加层独立于 `approval_policy_revisions`，绝不改写基础策略修订。
- `approval_tightening_observations`：每次巡检每风险类型的窗口/基线样本数、逃逸数、比率、夜间回归连续失败数、触发原因、动作与详情（含 `ai_green_escapes` 诊断）。
- `approval_tightening_events`：`tightened`/`promoted`/`overridden` 历史（actor、reason、from/to 状态）。
- `approval_escape_candidates`：唯一 `(repository_id, pr_number)`，状态 `pending/confirmed/dismissed`，保存 PR 元数据与归因快照；确认后关联 `eval_sets.id` / `eval_tasks.id`。
- `approval_alert_settings`：每项目可选的 `tracked_comment_issue`（默认 NULL，即不发 GitHub 线程评论）。

### 模块职责与契约

- `policy.ts` 是纯函数层：`isLowHumanPath` 定义逃逸分母（低人工路径）；`escapeWithinHorizon` 判定合入后 30 天内确认归因；`evaluateTighteningTrigger` 计算 `max(2×基线率, 5%)` 比率阈值、≥2 逃逸事件与连续 2 次夜间回归红灯（率/计数受最少 10 个低人工 PR 样本门限制）；`nextTighteningStep` 实现单步阶梯（审批 +1 上限 2、加入 `ai_review_clean`/`security_clean`，到顶且已有两个信号则 `manual_merge`，绝不降低）；`applyTighteningOverlay` 以 max/并集/逻辑与方式单调叠加；`evaluatePromotionGate` 校验 ≥14 天影子、≥10 匹配 PR、零误收紧事件、覆盖率 ≤5% 且有实际叠加层；`tighteningAlertBody` 生成告警文案。
- `storage.ts`：状态/观察/事件/逃逸候选的只读映射与 `readEffectiveApprovalPolicy`；后者只合并 `mode='enforced'` 的叠加层，供审批评估读取。
- `service.ts`：`runQualityInspection` 在项目配置锁事务内为每个风险类型读取状态、计算指标、前进一阶梯、写观察/事件/审计并向 `schedule_events` 追加 `approval.tightened` 事件（`pg_advisory_xact_lock_shared('schedule_events')`，与现有通知扇出契约一致）；同时把最近 30 天低人工逃逸 PR 以 `ON CONFLICT DO NOTHING` 入待标定队列。`promoteTightening` / `overrideTightening` / `confirmEscapeCandidate` / `dismissEscapeCandidate` / `setTrackedCommentTarget` 各自在锁内写事件与审计；`confirmEscapeCandidate` 复用 `src/eval/outcome-miner.ts` 的题面/上下文/期望构建器与 `evalChecks` 校验，在目标评测集（可指定 `set_id`，缺省创建/复用「逃逸回归评测集」）中幂等生成 `source='outcome_escape'`、`split='test'` 的任务，响应只含 `EvalTaskSummary`（不含 `expected`），零模型调用、零 `model_requests` 写入。
- `api.ts`：挂载在 `/api/repositories/:id/approval-tightening`；所有路由先经 `repository()` 做跨项目隔离；写操作要求 `config.write`（项目管理员或超管），并逐项写审计（`approval.tightening.inspected`、`tightened`/`manual_merge`、`promoted`、`overridden`、`alert_config_updated`、`approval.escape_candidate.queued`/`confirmed`/`dismissed`）。
- `worker.ts` + `src/main.ts`：`ApprovalTighteningWorker` 启动 10 分钟后首次巡检、之后每 24 小时遍历仓库执行影子巡检；`src/approval/api.ts` 的 `POST /evaluate` 改为读取 `readEffectiveApprovalPolicy`（基础策略 + 已晋升叠加层）并在响应中给出 `enforced_risk_types`，响应其余字段与 0057 行为兼容。
- **通知与可选评论**：通知复用既有 `notification_subscriptions` 事件机制（`src/schedules/types.ts` 的 `eventTypes` 增加 `approval.tightened`）；项目管理员/Owner 通过既有订阅配置接收，无需新通道系统。可选 GitHub 评论仅在 `approval_alert_settings.tracked_comment_issue` 配置且项目使用 GitHub App 时，通过控制面 GitHub 客户端向该 Issue/PR 发一条评论；失败只写 `approval.tightening.comment_failed` 审计，不影响收紧记录。
- **安全边界**：默认影子不改变任何合并/入队结果；晋升是唯一进入 `enforced` 的路径且门禁硬编码不可绕过；人工覆盖是唯一放宽路径且必须带原因；`manual_merge` 只是关闭自动入队，不会绕过平台红线；逃逸队列不自动确认、不暴露 `expected`、不调用模型；通知事件 payload 只含指标与叠加层，不含凭据或私有评测数据。

## 检视规则裁剪与架构风险降低（S3，`src/review/pruning/`）

`src/review/pruning/` 在既有 `pr_ai_review_findings` 遥测上增加规则裁剪建议、缺陷聚类与热点目录并发预警。全部输出都是可审计的建议/候选记录，不写提示词、`.agents/skills`、代码或权限，也不调用模型。

### 存储（`db/migrations/control/0063_review_rule_pruning.sql`）

- `pr_ai_review_findings` 增量 nullable 列 `rule_id`、`path` 与 `(repository_id, rule_id, created_at)` 索引；finding 遥测仍复用该表，不新建指标表。无 `rule_id` 的历史行不参与按规则统计，仅在总览中单列 `legacy_untagged_findings`。
- `review_rule_rollups`：主键 `(repository_id, rule_id, bucket_month)`，保存原始 finding 超过 180 天保留期、删除前归档的 `exposures`/`adopted`/`dismissed` 与 `updated_at`。
- `review_defect_clusters`：唯一 `(repository_id, signature)`，保存 `category`、`rule_id`、`normalized_path`、`occurrences`、`first_seen_at`/`last_seen_at`、`sample_finding_ids`、`status`（`pending/confirmed/dismissed`）、`resolved_by`、`resolved_at`、`reason`；确认/驳回均要求原因并写审计。
- `review_pruning_settings`：每仓库主键，保存 `hotspot_window_days`（默认 30）、`hotspot_top_n`（默认 5）、`hotspot_min_hits`（默认 3）、`hotspot_concurrency_threshold`（默认 3）及 CHECK 边界。

### 模块职责与契约

- `src/review/rule-catalog.ts`：声明内置稳定规则 ID 与分类映射；`normalizeRuleId` 接受内置 ID、`skill:<name>`、`check:<key>`（后者规范化为小写），拒绝其他值。`src/review/findings.ts`、`src/review/post-review-input.ts`、`src/agent/model.ts` 在 `finish_review`/`post_review` 的 finding schema 校验并归一化可选 `rule_id`；`src/review/publish-delivery.ts` 把 `rule_id` 与 `path` 传给 `recordAiReviewMetric`，`src/pr-metrics/collector.ts` 写入 `pr_ai_review_findings`（冲突时用 `COALESCE` 保留已有标记）。
- `policy.ts` 是纯函数层：90d 规则评估（`insufficient_data` 门限 20 次 exposure；零采纳或采纳 <10% 且驳回 >50% 给出建议）、路径规范化与缺陷签名、30d 热点聚合（同一 PR 同目录去重、按命中数排序取 top N）与开放 PR 并发计数。
- `storage.ts`：规则设置读写、候选/聚合读取、`schedule_events` 去重写入（`pg_advisory_xact_lock_shared('schedule_events')` + `ON CONFLICT (event_key) DO NOTHING RETURNING sequence`）。
- `service.ts`：`readPruningOverview` 只读计算规则评估/热点并读取已持久化候选与归档；`runReviewPruningInspection` 先归档超 180d 原始 finding 到 `review_rule_rollups` 并删除原表行，再持久化 180d 缺陷候选（≥2 次；已存在候选保留确认/驳回状态并更新出现次数，低于阈值的旧候选更新为 0），随后读取总览、按事件键为每个建议和并发热点写 `schedule_events`（`review.pruning.suggested` / `review.hotspot.concurrency`）并写 `review.pruning.inspected` 审计；`updatePruningSettings` 与 `resolveDefectCluster` 校验输入/原因并写设置与 `review.pruning.settings_updated`、`review.pruning.cluster_confirmed`/`dismissed` 审计。确认候选只登记状态、原因与审计，不生成或修改任何文件/配置。
- `api.ts`：挂载 `/api/repositories/:id/review-pruning`；所有路由先经 `repository()` 做跨项目隔离与项目可见性校验；写操作（inspect、settings、confirm/dismiss）要求 `config.write`。错误码：`review_pruning_invalid_input`（400）、`review_pruning_cluster_not_found`（404）、`review_pruning_cluster_already_resolved`（409）、`unknown_field`（400）。
- `worker.ts` + `src/main.ts`：`ReviewPruningWorker` 启动 10 分钟后首次执行、之后每 24 小时遍历仓库运行巡检；只写遥测、归档、聚合、审计和事件，不调用模型。
- **事件订阅兼容**：`src/schedules/types.ts` 的 `eventTypes` 增加 `review.pruning.suggested`、`review.hotspot.concurrency`；`src/schedules/schema.ts` 的 `events.maxItems` 保持 5（现有 4 个事件 + 2 个新增事件 = 6 个可选类型，但单订阅仍最多选择 5 个），既有订阅不需要迁移。
- **安全边界**：API 只返回本项目数据；写操作同时受项目授权与审计约束；不新增模型调用或凭据；旧无 `rule_id` finding 不参与规则建议；`rule_id` 归一化发生在发布前，非法值明确拒绝；事件 payload 只含规则/目录统计与聚合指标，不含 finding 正文、仓库代码或凭据。

## 与 CO-RSI 的对应关系

| CO-RSI 概念 | 本模块 |
| --- | --- |
| Benchmark 的固定任务与私有答案 | `eval_tasks.prompt` / `eval_tasks.expected` |
| Train / Validation / Test 三分 | `eval_tasks.split` + `task_key` 唯一约束 |
| Target 执行与观察产物 | 评测运行的单轮补全（见「评测运行与独立用量账本」），`observed` 只含模型产物，不含答案 |
| Gate 的确定性判分 | `scoreEvalTask(expected.checks, observed)` 产出的 `layers` / `score`，按 `eval_run_results` 落库 |
| 报告中的 `complete` / `valid` / `coverage` | 运行报告按存储的每题结果重算（见「三个聚合量」），分母为零时为 `null`；同一输入永远得到同一分层结果 |

## 演进计划

1. ✅ 确定性评分器（分层信号、`zero_is_failure`）——已落地为 `expected.checks` 契约与 `src/eval/scoring.ts` 的纯函数评分器（见「期望检查契约与确定性评分器」）。
2. ✅ 评测运行与独立用量账本——已落地为 `src/eval/run-service.ts`（编排）与 `eval_run_usage` 独立账本（见「评测运行与独立用量账本」）；默认休眠：唯一触发入口是超管 start API，生产 `model_requests` 零写入。
3. ✅ 技能候选与 Scope 校验（`Editable` / `Readonly` / `NoAccess`）——候选实体与三级 Scope 校验已落地：`skill_candidates` / `skill_candidate_events` 表、`src/roles/skill-candidates.ts` 的纯函数 Scope 门（仅 `.agents/skills/<slug>/**` 可写，兄弟技能目录只读，其余硬编码拒绝且无放宽路径）与超管 API / 控制台入口（见「独立 Skill 版本库」设计文档）；整体默认关闭（`eval.skill_candidates_ui`）。配对评测运行已落地（见上节）：独立开关 `eval.skill_variants_pairing` 默认关闭，激活 `draft → evaluating` 与基线冻结，配对产物全部落在候选私有表。
4. ✅ 对照评测门禁与晋升回滚（严格提升 + retention + 成本比）——已落地为 `src/roles/skill-promotion.ts` 与技能库受控版本写入（见上节）：门禁规则硬编码无放宽路径（严格 `valid` 提升、validation 切分、成本比 ≤ 2、成本不可核验关门），独立开关 `eval.skill_promotion` 默认关闭；晋升经同一组纯校验器重新物化为不可变版本，回滚为纯指针操作且版本号永不复用。至此 RSI 三阶段（候选实体与 Scope 校验 → 变体注入与配对执行 → 晋升门禁与回滚）全部闭环。
