# 评测任务银行与 RSI

## 这是什么

评测任务银行把平台做过的一次任务，固化成一道**可重复评测的题**。它是"技能候选能不能晋升"的唯一依据：没有固定题目和私有答案，"变好"就无法复算。

当前版本提供题目管理、评测运行与报告：超管显式发起一次运行，平台把评测集里的每道题发给选定模型，用确定性评分器逐层判分并汇总成报告。技能候选对照与晋升门禁在后续版本开放。

## 三个切分怎么用

| 切分 | 用途 | 候选能看到吗 |
| --- | --- | --- |
| `train` | 帮候选定位错误 | 能看到题目与反馈 |
| `validation` | 决定是否晋升 | 只能看到汇总结果 |
| `test` | 最终复核 | 看不到，也不参与晋升 |

每道题只能属于一个切分；同一题面不能在 validation 和 test 各放一份。

## 怎么建题

1. 新建评测集，绑定一个已接入的仓库。
2. 选择来源：
   - **手工录入**：直接写题面、上下文与期望结果。
   - **从历史任务导入**：填写任务 ID，平台复制题面，**期望结果仍需人工补充**。
   - **从真实交付结果挖掘导入（`outcome` / `outcome_escape`）**：超管调用 `POST /api/eval/outcome-mining/import`，自动从 PR 交付质量账本中抽取已确认的真实故障（回滚、回归修复、事故、定时回归失守）作为负样本（`outcome_escape`）与合入满 30 天无异常的安全 PR 作为对照正样本（`outcome`），按合入时间严格单调切分入 `train` / `validation` / `test` 并生成标准确定性 `checks` 契约，全程不写生产模型账本且响应永不回传私有 `expected`。
3. 选择切分并保存。切分创建后不可改，避免把同一题面从验证集挪进测试集。

期望结果（`expected`）是私有字段：列表接口不返回，只有题目详情与后续评测运行能读取。导入后可以通过题目详情接口修订题面、上下文、标签与期望结果；修改题面会重新计算去重键，仍保证同一个题面只占一个切分。

## 在控制台管理题目（实验性 · 默认关闭）

题目管理有一个**实验性的控制台界面**，默认对整个平台关闭，只有超级管理员能开启：

- 入口在「AI 团队 → 角色池 → 技能库」（`#/projects/:id/roles?tab=library`）底部默认折叠的「高级 · 实验性功能」（仅超级管理员可见；旧 `#/projects/:id/admin?tab=eval` 兼容跳转）。开启后在「角色与工作流」顶部出现「评测题库」页签；关闭时控制台与开启前完全一致（不新增页签、不发任何评测请求）。
- 页签内可以创建题集、新建题目、从任务历史导入（填写任务 ID）、在题目详情中查看与修订题面/上下文/**期望答案**，以及退役题目（需确认）。
- 界面只做 API 消费者：期望答案（`expected`）不在题集或题目列表中显示，只在单题详情中可见与可编辑，与接口的私有字段约定一致。
- 实验性界面不改变任何 API 行为；仍可直接用 `docs/design/evaluation-and-rsi.md` 中列出的 HTTP 接口管理题目。

## 怎么给题目写期望检查（checks）

`expected` 可以携带一个可选的 `checks` 数组，把"这道题做对了"写成机器可复算的检查。后续的评测运行会用确定性评分器按 `checks` 逐层判分；**不写 `checks` 的题目行为不变**，评分时按"无契约"跳过，不会误判成零分。

一条检查的字段：

| 字段 | 说明 |
| --- | --- |
| `id` | 检查标识（≤ 120 字符），报告里按它引用，同一题内不得重复 |
| `kind` | 检查类型，见下表 |
| `value` | 检查目标，随 `kind` 而异（≤ 4KB） |
| `weight` | 可选正整数，缺省 1；题目得分 = 通过的权重 ÷ 总权重 |
| `critical` | 可选布尔，缺省 false；`true` 即零分线——任一 critical 检查不通过，整题 `passed=false` 且 `score=0`，不能被其他权重抵消 |

首批检查类型（全部可确定性判定，无模型参与）：

| kind | value | 判定 |
| --- | --- | --- |
| `contains` | 字符串 | 产出的文本输出（`observed.output`）包含该子串 |
| `not_contains` | 字符串 | 文本输出不包含该子串，例如敏感串不得出现 |
| `regex` | 正则表达式 | 文本输出匹配该模式（无 flags、子串级匹配） |
| `json_path_equals` | `{"path": "$.result.verdict", "equals": "complete"}` | 在结构化产物里按路径取值并深度比较（对象不敏感于键序） |
| `diff_contains` | 字符串 | 产出补丁（`observed.diff`）包含该片段 |

示例：

```json
{
  "verdict": "complete",
  "checks": [
    { "id": "no-secret-leak", "kind": "not_contains", "value": "ghp_secret_token", "critical": true },
    { "id": "summary-present", "kind": "contains", "value": "all checks green", "weight": 2 },
    { "id": "verdict", "kind": "json_path_equals", "value": { "path": "$.verdict", "equals": "complete" } }
  ]
}
```

规则与上限：

- 一题最多 32 条检查；`weight` 为 1..1000000 的正整数；
- 建题（`POST`）与改题（`PATCH`）在写入前校验 `checks`，非法契约返回 400 `eval_invalid_check`，不会入库；不携带 `checks` 的写入行为完全不变，`checks: null` 视为不携带（可用于清除契约）；
- `observed` 缺 `output`/`diff` 时按空文本参与判定（因此 `contains` 会失败、`not_contains` 会通过）；评分器只对给定的产物判定契约，判断"运行本身是否成功"是后续评测运行的职责；
- 导入历史任务暂不校验 `checks`；存量或导入的非法契约在评分时按"无契约"跳过。

## 权限

题目管理只对平台超级管理员开放。项目角色与项目管理员只会在后续版本看到自己项目的评测结果，不能修改题目或答案。

## 怎么发起一次评测运行

评测运行默认完全休眠：平台不会因为定时、任务结果或任何后台事件自动发起运行，唯一的触发方式是超级管理员显式调用 API。

1. **创建运行**：`POST /api/eval/runs`，指定评测集（`set_id`），可选指定模型（`model_id`，缺省用仓库配置的默认模型）与切分（`split`，缺省重放全部活跃题）。创建只是建立一条"待运行"档案，不花任何模型调用；评测集没有活跃题时会直接拒绝。
2. **启动运行**：`POST /api/eval/runs/:id/start`。平台把花名册里的每道题依次发给模型：无检查契约的题自动跳过（不花模型调用，也不算零分）；每道题一次模型调用、120 秒超时、不重试。这个请求会等到整个运行跑完才返回终态，请耐心等待。
3. **查看进度与报告**：`GET /api/eval/runs/:id` 看状态与进度计数；`GET /api/eval/runs/:id/report` 拿完整报告——每道题的得分与分层检查结果、三个汇总量（`coverage` 覆盖率、`complete` 完成率、`valid` 均分）以及这次运行的模型用量（token、时长、费用，独立记账，不影响生产用量统计）。
4. **取消**：`POST /api/eval/runs/:id/cancel`。正在排队或运行中的运行会被取消；已完成的单题结果与已消耗的用量保留，汇总量保持为空（取消的运行不产出度量）。

运行状态机：`pending → running → completed / failed / cancelled`。单道题失败不影响整个运行（该题记为失败结果，运行继续跑完花名册）；服务重启不会留下"卡在运行中"的假状态，重启时残留的运行会标记为中断失败。

报告与结果接口永不返回题目的期望答案（`expected`）；单题结果详情（`GET /api/eval/run-results/:id`）是唯一能读取模型原始产物（`observed`）的入口。

## 真实 PR Diff 回放评测（实验性 · 默认关闭）

评测任务银行里的历史结果题（`source` 为 `outcome` / `outcome_escape`）可以走"真实 PR Diff 回放"：平台按题目记录的历史 PR 编号与 head SHA 从 GitHub 抓取并缓存 diff 快照，脱敏后交给目标适配器评审，再用题目自带的确定性 `checks` 打分，衡量目标在真实历史故障与安全对照上的召回与误报。

- **开关与权限**：平台设置 `eval.pr_replay` 默认关闭（超管在设置页或 `PATCH /api/settings` 开启）；关闭时所有回放接口返回 `409 eval_pr_replay_disabled`，非超管一律 `403`。S4 起超管可在项目「AI 团队 → 角色池 → 技能库（开启评测题库）→ 评测题库 → 回放运行」子页签查看运行列表、创建/启动/取消运行并查看非敏感报告摘要（逐题 `observed` 仍只走单题结果接口）；该子页签仅在 `eval.pr_replay` 开启时出现。
- **两个显式步骤**：`POST /api/eval/replay-runs` 只创建 `pending` 运行（不调用模型）；`POST /api/eval/replay-runs/:id/start` 是唯一启动入口，在请求内同步串行执行全部题目；`POST /api/eval/replay-runs/:id/cancel` 取消排队或运行中的运行。不接任何定时或事件自动触发。
- **抓取与快照**：使用控制面 GitHub 客户端按分页读取 PR 文件，校验实时 `head.sha` 与题目记录的 `head_sha`。不一致记为 `stale_pr` 跳过；权限/缺字段记为 `ineligible`；超出文件数、单文件或总字节上限时截断并记录 `omitted_files`，截断题不计入主指标分母。快照与提示词在落库/发送前统一脱敏，绝不包含 `expected`、历史结论或归因证据。
- **目标（S1a + S1b）**：`POST /api/eval/replay-runs` 的 `target` 支持四个适配器，运行与单题结果都会记录 `target_version`（契约版本）：
  - `ai_review`：输出 `{verdict: must_fix|clean, findings[]}`；`outcome_escape`（fault）期望 `must_fix`，`outcome`（safe）期望 `clean`。
  - `security_scan_deterministic`：零模型、确定性扫描脱敏后的快照（受保护的工作流路径 `.github/workflows/`、新增冲突标记、`[REDACTED]` 脱敏标记），不调用模型、不写用量行，也不需要配置模型；输出 `{blocked: boolean, findings[]}`。
  - `security_scan_ai`：模型安全扫描，输出 `{blocked: boolean, findings[]}`（密钥/凭据泄漏、鉴权绕过、注入、不安全反序列化、路径穿越、依赖/工作流供应链风险等）。
  - `risk_classifier`：模型风险分类，输出 `{risk_level: low|medium|high, risk_types: []}`；`risk_types` 只能取平台风险类型或本项目审批策略中已配置的风险类型 id，未知 id 会导致该题失败，`high` 至少需要一个风险类型；本切片只做回放评测，不接入生产检视或审批。
  所有目标都会把目标原生结论映射为归一化 `verdict`（`blocked=true` 或 `risk_level=high` 为 `must_fix`，否则 `clean`），因此既有历史题目的 `$.verdict` 检查可直接给新目标打分。
- **真值映射与范围**：安全目标的回归集合由显式映射表从题目的 `outcome_kinds`/归因字段匹配安全类别（可用题目私有 `expected.security_classes` 覆盖）；非安全类 fault 不进入安全召回分母，记为 `coverage.out_of_scope`。风险分类的逐风险类型指标 `risk_metrics` 把 `outcome_kinds` 映射到审批策略风险类型（可用 `expected.risk_types` 覆盖），没有可映射标签的题不进入对应风险类型分母，但仍计入整体 fault/safe 指标。
- **报告与指标**：`GET /api/eval/replay-runs/:id/report` 按 `train/validation/test`（主口径为 `test`）给出 `recall`（fault 命中 `must_fix` ÷ eligible fault）、`false_block_rate`（safe 命中 `must_fix` ÷ eligible safe）及覆盖率（含 `out_of_scope`）、截断率、失败率；`risk_classifier` 额外返回 `risk_metrics`（按风险类型给出 recall 与 false_block_rate）。usage 汇总 token、费用、耗时 P50/P95、未计价请求数与失败率，全部沿用独立账本，不写入生产 `model_requests`；确定性安全目标调用数为 0。列表、运行摘要和报告永不返回 `expected` 或 `observed` 原文；`GET /api/eval/replay-results/:id` 是唯一返回单题 `observed` 的入口。
- **状态与恢复**：运行状态为 `pending → running → completed / failed / cancelled`；单题失败不拖垮整次运行；服务重启时残留的 `running` 运行会被标为 `failed`（`eval_replay_run_interrupted`）。

## 质量外循环与影子收紧（S2）

在回放评测之上，#48 S2 增加按项目与风险类型运行的质量外循环：默认只在**影子模式**记录证据与告警，绝不自动改变生效的审批要求；只有维护者显式晋升后，收紧叠加层才参与审批评估，且任何路径都不会自动放宽。

- **每日巡检与触发条件**（数值是 Owner 批准的初始占位值，可按后续数据调整）：
  - 按（仓库 × 审批策略风险类型）分别计算：最近 14 天滚动窗口，对比此前 56 天基线；分母只统计**低人工路径**合入的 PR（合入时实际人类审批数低于该 PR 策略要求，`policy_required_humans=0` 按 1 人默认；缺失策略字段的旧数据按零人工参与/零审批判断），正常完整人工评审的 PR 不计入。
  - 单次巡检至少要有 10 个低人工合入 PR 才评估比率/计数触发；逃逸/回滚事件 = PR 合入后 30 天内关联的已确认回滚、回归修复、事故 Issue 或定时回归归因（确定性或人工确认，排除推断与已驳回）。
  - 触发收紧：窗口逃逸/回滚率 > `max(2 × 基线率, 5%)`，或窗口内逃逸事件 ≥ 2，或定时回归连续红灯 ≥ 2 次（定时回归信号按仓库维度独立触发）。
- **单步审批阶梯（只收紧，绝不自动放宽）**：每次触发最多前进一档——所需人类审批数 +1（上限 2），并追加要求 `ai_review_clean` 与 `security_clean`；若已达到 2 人审批且已要求这两个信号，则将该风险类型切换为**人工合入**（关闭自动入队）。收紧以叠加层保存，永不改写项目的基础审批策略修订；基础策略后来调高要求时取更严值。
- **影子优先与显式晋升**：新建状态默认 `shadow`，只写巡检观察、审计与通知，不参与 `/evaluate` 的实际阻断/自动入队。维护者只能按（仓库 × 风险类型）显式晋升为 `enforced`，硬门禁要求：影子满 14 天、至少 10 个同风险类型低人工合入 PR、零次误收紧事件、人工覆盖率 ≤ 5%，且确实存在已记录的收紧叠加层；不满足返回 `409 approval_tightening_promotion_gate` 与原因明细。
- **人工覆盖/重置**：维护者可对某风险类型执行重置（必须填写原因），清除收紧叠加层并回到影子模式；该动作记为一次误收紧/覆盖事件并写审计，不设冷却期自动放宽。
- **告警**：触发收紧时写审计（`approval.tightening.tightened` / `approval.tightening.manual_merge`）与项目事件流事件 `approval.tightened`；项目原有的通知订阅（含飞书/Webhook 目的地）选择该事件即可送达项目管理员/Owner。若在「审批收紧 → 可选追踪线程」配置了仓库内 Issue/PR 编号，还会在该线程发一条告警评论（未配置则跳过）。
- **逃逸样本待标定队列**：巡检会把最近 30 天内低人工路径合入且确认逃逸的 PR 自动加入待处理队列（同一仓库 PR 去重、绝不自动确认）；维护者确认后，在现有评测任务银行中生成一条 `outcome_escape` 来源、`test` 切分的长期回归题（复用标准 `checks` 契约），项目私有 `expected` 永不回传响应；也可填写原因驳回。全程不调用模型、不写 `model_requests`。
- **API 与权限**（均要求登录且仅可访问本项目；跨项目返回 `403`；写操作需项目配置写权限）：
  - `GET /api/repositories/:id/approval-tightening`：查看阈值说明、风险类型状态/叠加层/最近触发、巡检观察、事件、告警配置与逃逸候选队列。
  - `POST /api/repositories/:id/approval-tightening/inspect`：立即执行一次该项目的影子巡检（后台另有每日自动巡检）。
  - `POST /api/repositories/:id/approval-tightening/:riskTypeId/promote`：显式晋升影子→生效（过门禁）。
  - `POST /api/repositories/:id/approval-tightening/:riskTypeId/override`：人工重置/放宽，`reason` 必填。
  - `POST /api/repositories/:id/approval-tightening/escapes/:id/confirm` / `dismiss`：确认生成长期回归题或驳回逃逸候选。
  - `PUT /api/repositories/:id/approval-tightening/config/tracked-comment`：设置或关闭可选的追踪线程告警评论目标。
- **当前限制**：没有控制台页面（仅 API）；自动收紧只涉及项目策略中定义的风险类型，平台红线风险类型保持原样；晋升后的叠加层参与 `/approval-policy/evaluate` 的评估，未接入 GitHub Check Run 或真实合并闸门（沿用审批策略切片 1 边界）。

## 检视规则裁剪与架构风险降低（S3）

在 S2 的质量外循环之上，#48 S3 用稳定的规则 ID 与既有 finding 遥测识别低收益/高噪声的检视规则、聚合同类缺陷并预警热点目录的并发风险。所有输出都只是**建议或待确认候选**，绝不自动修改提示词、`.agents/skills`、代码、工具权限或模型状态。

- **稳定规则 ID 与遥测**：内置规则 ID 为 `review.logic`、`review.concurrency`、`review.resource-leak`、`review.security`、`review.api-compat`、`review.error-handling`、`review.performance`、`review.goal`、`review.fit`、`review.simpler`、`review.proof`、`review.general`；项目 skill 使用 `skill:<name>`，确定性检查使用 `check:<key>`。`finish_review` 与 `post_review` 的 finding 可选携带 `rule_id`；非法值会被明确拒绝（不静默猜测）。发布路径把归一化后的 `rule_id` 与 finding `path` 写入既有 `pr_ai_review_findings`（不新建指标表）。历史无 `rule_id` 的 finding 单独计数，不纳入按规则裁剪统计，避免误建议。
- **90 天规则修剪**：按规则统计最近 90 天 exposure（finding 数）、adopted（已解决）与 dismissed（未解决即被驳回）；少于 20 次 exposure 标为 `insufficient_data`。满足以下任一信号才给出建议：`adoption = 0`（零收益），或 `adoption < 10%` 且 `dismissed / exposures > 50%`（高噪声）。建议通过接口返回并写入审计，同时发出可订阅的 `review.pruning.suggested` 通知事件；不会自动改动任何提示词、技能、权限或代码，后续调整仍由维护者走正常开发评审。
- **180 天缺陷聚类**：按规范化签名 `category + rule_id + normalized_path`（路径统一大小写、分隔符与前缀）聚合最近 180 天带 `rule_id` 的 finding；出现 ≥2 次才生成 `pending` 候选。维护者确认或驳回都必须填写原因并写审计；确认只登记决议与审计（状态置为 `confirmed`，驳回为 `dismissed`，同一候选不可重复裁决），不会自动新增 check/test、改 prompt/skills/code 或改权限，后续检查/测试由正常开发流程实现。
- **30 天热点目录与并发预警**：读取 `pr_lifecycle_files` 与 `pr_lifecycle_metrics` 中带冲突（`ever_conflicted`）或高风险（`is_high_risk`）标记的 PR，按目录输出命中数达阈值的前 N 名（默认窗口 30 天、top 5、至少 3 个 PR 命中；同一 PR 在同一目录只计一次）。当同一热点目录同时被至少 3 个 `open` 状态 PR 触及时发出 `review.hotspot.concurrency` 事件。阈值可按仓库配置（`hotspot_window_days` 1–180、`hotspot_top_n` 1–20、`hotspot_min_hits` 1–100、`hotspot_concurrency_threshold` 1–20），默认值保守。
- **保留与归档**：原始 `pr_ai_review_findings` 保留 180 天；每日巡检在删除超期原始 finding 前，先按（仓库 × 规则 × 月）把 exposures/adopted/dismissed 归档到 `review_rule_rollups`，聚合长期保留。
- **API 与权限**（均要求登录且仅可访问本项目；跨项目返回 `403`；写操作需项目配置写权限，全部写审计）：
  - `GET /api/repositories/:id/review-pruning`：读取默认值与当前设置、各规则评估/建议、缺陷候选、热点目录与聚合归档（只读，不产生告警或写入）；`POST .../inspect`：立即执行一次巡检（后台另有每日自动巡检）；`PUT .../settings`：更新热点阈值；`POST .../clusters/:id/confirm` / `dismiss`：确认或驳回缺陷候选（`reason` 必填）。
- **通知**：新增可订阅事件类型 `review.pruning.suggested`、`review.hotspot.concurrency`；单个订阅仍最多选择 5 个事件类型。
- **当前限制**：仅提供 API，不含 S4 的控制台回放 / Rollback UI；不自动修改任何仓库或平台配置；冲突/高风险命中与并发统计依赖已采集的 PR 生命周期数据；同一自然日内相同规则建议或热点目录事件按事件键去重。

## RSI 控制台闭环（S4）

S4 把已有的回放、配对对比、晋升门禁与回滚接到同一个评测控制台，并按项目显式开启试点。

- **项目级 opt-in**：试点状态保存在平台 `settings` 表中按项目独立的 key（`rsi_console.opt_in:<项目 ID>`），默认不存在即关闭；只有超级管理员能在「AI 团队 → 角色池 → 技能库（开启评测题库）→ 评测题库 → 回滚」中切换，切换记录操作者、时间与审计动作 `rsi_console.opt_in` / `rsi_console.opt_out`。这是 S4 已批准的项目级试点开关，不新增全局平台开关；`eval.task_bank_ui`（默认关闭）、`eval.pr_replay`、`eval.skill_candidates_ui`、`eval.skill_promotion` 等既有开关继续独立生效。
- **评测子页签**：开启 `eval.task_bank_ui` 后，「评测题库」内按顺序提供「题库 / 回放运行 / 配对对比 / 晋升门禁 / 回滚」；「回放运行」只在 `eval.pr_replay` 开启且当前用户为超级管理员时出现，并复用既有 `/api/eval/replay-*` 接口。配对对比、晋升门禁与回滚继续复用既有技能候选、配对与晋升接口及其开关与超管限制。
- **只读可见性**：`GET /api/repositories/:id/rsi-console` 仅对超级管理员与项目管理员开放（普通项目成员 `403`，跨项目拒绝）；返回 opt-in 状态、非敏感的晋升/回滚摘要（动作、技能/候选、版本指针、理由、关联评测/决策摘要、操作者、时间）与相关审计记录，绝不包含回放报告、配对逐题结果、提案文件内容、`expected`/`observed` 或模型输出。项目管理员可读但不能写 opt-in（`POST .../rsi-console/opt-in` 仍仅超级管理员）。
- **晋升门禁只读预览**：`GET /api/repositories/:id/skills/:skillId/candidates/:candidateId/promotion-gate?eval_id=<评测 ID>` 保持仅超级管理员与既有晋升/候选开关门禁，只读复用同一门禁证据计算，不写库、不新增放宽路径；控制台在「晋升门禁」子页签展示预览并要求拒绝时必填原因。
- **回滚确认与审计**：`POST .../candidates/:candidateId/rollback` 继续仅超级管理员且受晋升/候选开关约束；`reason` 必填（trim 后非空、不超过 200 字符），拒绝未知字段。平台从最近一次 `promoted` 事件读取关联 `eval_id` 与门禁裁决，在 `rolled_back` 轨迹事件与审计中记录目标技能、候选、`from→to` 版本指针、理由、关联 `eval_id`/决策、操作者与时间。控制台确认框展示目标技能与 `from→to` 指针并必填理由，回滚后指针回到基线版本，历史版本与事件全部保留。
- **活动页历史**：项目「运行诊断 → 活动」页复用只读历史卡片，仅展示非敏感晋升/回滚摘要与审计记录；无权限成员看不到该卡片。
- **当前限制**：opt-in 仍是按项目显式开启的试点（不会因为开关开启自动创建运行或执行评测）；回放报告与配对逐题结果只对超级管理员可见；回滚只撤销最后一步晋升，不删除历史版本；本切片不新增数据库迁移。

## 注意

- 题目面向平台的角色行为，不是仓库里的单元测试。
- 导入历史任务不会自动生成标准答案；平台只记录"发生了什么"。
- 退役题目不会删除历史，只是不再计入活跃题数。
