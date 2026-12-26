# 功能地图与项目活认知架构设计

本文说明 LaunchPad **功能地图与项目活认知（Feature Map & Living Project Cognition）** 的总体架构、四条硬边界、资产与数据模型、运行时读写闭环、两大核心机制（防过期与防把历史 Bug 固化成真功能）、多通道访问隔离及分阶段演进边界。

> **阶段边界声明（严格区分已落地与规划演进）**
> - **阶段 1（已落地 · 现网生效）**：零侵入复用控制面 `project-notes` 项目知识卷、4 份运行时薄底座提示词（`docs/prompts/`，均 ≤ 16 KiB）、4 个正交内置 Skill（`skills/` 与 `skills/bundles.json`）及默认角色绑定、管理助手知识接口与夜间记忆整理引擎，**零新增数据库表、零新增项目设置项、零新增独立状态机**。
> - **阶段 2（规划演进 · 跟踪 #198，当前尚未实现）**：节点级结构化元数据、面向无文档老仓的 15 分钟自动化冷启动建图与候选底线提取、主干 PR 合入后的 Commit 增量重算（≤ 60s）、5 类疑点信号自动抓取与待办「10 秒二选一（确认正常功能 vs 一键转修 Bug 单）」、线上报障/回滚一键降级与旧测试修订提示，以及功能级测试覆盖水位接入质量看板。下文所有阶段 2 内容均显式标注「规划演进（阶段 2，#198）」。

---

## 1. 定位与四条核心架构边界

AI 编码将写代码、建表和补测试的边际成本压低后，平台最大的质量风险转向三处：① 每次接单从零翻仓导致认知割裂、重复造平行机制并堆积认知税；② 平台拷贝仓内文档形成双份事实源、迅速过期腐化；③ AI 把存量代码里的历史 Bug 或妥协绕过误认为“既定设计”并固化进后续行为与测试。

**功能地图与项目活认知**是 LaunchPad 替接入仓持续沉淀、核验并演进产品与工程认知的一级底座能力，严格受以下四条不可违背的架构边界约束：

| 边界 | 核心约束 | 阶段 1（已落地）落点 | 阶段 2（规划演进，#198）强化 |
| --- | --- | --- | --- |
| **1. 零侵入客户仓** | 活认知资产始终存于 LaunchPad 控制面托管的独立项目知识卷 `project-notes`，**绝不往业务仓写 `.bot/` 元数据，也绝不提交进客户仓 Git 历史或 PR**。 | 物理知识卷挂载于项目电脑 `/workspace/project-notes/`（逻辑路径 `../notes/`），独立于代码 worktree；提示词与工具严禁将笔记纳入 Git 提交。 | 延续零侵入托管，标杆仓试点与跨仓 SOP 模板包全程不向客户仓写元数据目录。 |
| **2. 数据而非权限（`Data, not Authority`）** | 活认知笔记永远是**参考数据**，不能扩大角色工具、修改能力上限、覆盖审批/自动合并/工作流安全红线，也不能替代维护者授权；不可信外部 PR 检出不得污染主干认知。 | `taskCheckoutContext`（`src/roles/run.ts`）对外部 PR/未合入分支标 `trustedCheckout: false`，全后端禁用检出内 `.agents/skills/`、`AGENTS.md`/`CLAUDE.md` 与本地 hooks/MCP；只读 PR 检视保持工作区零改动，知识写入受角色 `project_memory` 权限、发起人 `knowledge.write` 授权及凭据/过程产物护栏约束。 | 主干功能地图增量写回严格绑定主干合入 Commit；控制面显式隔离未合入/外部 PR 检出对主干地图元数据的写回，仅允许在主干只读视图上叠加 PR Diff 上下文。 |
| **3. 动态单源（`ref:` vs `managed:`）** | 消除“平台抄一份 + 仓库写一份”的双源漂移：仓内已有权威文档只写 `ref:` 指针；仓内缺失才由平台维护 `managed:`；仓内补齐后自动退让收缩；能力下线或改名立即清旧。 | `skills/project-cognition/SKILL.md`、`docs/prompts/{issue-review,issue-development,pr-review,memory-consolidation}.md` 与 `skills/scenario-acceptance-and-refactor/SKILL.md` 全链路强制 `ref:`/`managed:` 退让与清旧契约。 | 主干 Commit 增量更新自动检测新增/删除/重命名的仓内文档路径与路由锚点，驱动 `managed: → ref:` 退让和断链清理。 |
| **4. 能力级粒度（20–60 节点）** | 功能地图描述**用户可感知的产品能力**，控制在 **20–60 个能力级节点**，绝不退化成函数清单、类目录或文件树。 | `project-cognition` 明确限定 20–60 个能力节点，每节点只保留能力价值、典型场景、入口锚点、核心不变量与真值状态。 | 增量重算以能力级节点为最小更新单元，普通内部重构不触碰地图主体，单次主干同步控制在 ≤ 60s。 |

---

## 2. 活认知资产与数据模型

### 2.1 阶段 1（已落地）：四份 Markdown 活认知资产与薄底座 Skill 体系

阶段 1 完全复用控制面物理知识卷 `project-notes` 与既有 Skill 版本库，**不新建数据库表或独立状态机**。活认知由四份位于项目知识根目录的 Markdown 文件组成（按需创建，**禁止创建空占位文件**）：

| 文件 | 定位与体量边界 | 关键字段 / 内容契约 | 典型维护者与更新时机 |
| --- | --- | --- | --- |
| `INDEX.md` | 项目知识根索引（控制在 ~100 行以内） | 每条活跃认知文件及其他长期笔记的一行范围说明与路径链接，作为任务与助手进入知识库的首读入口。 | 开发/检视任务、管理助手、夜间记忆整理（增删改文件时同步对齐）。 |
| `product-profile.md` | 项目定位与产品原则罗盘 | ① 项目是什么（2–3 句核心定位）；② 目标用户与日常工作流；③ **明确不做清单（Non-Goals）**；④ 产品与认知税原则（概念最小化、穿透字面解法、顺应自然工作流、弹性协作优先、垂直端到端闭环切片）。 | 维护者经控制台或管理助手定稿；Issue 检视与开发读取作为范围和认知税标尺。 |
| `feature-map.md` | 能力级功能地图（**20–60 个节点**） | 每节点紧凑包含：① 节点名与来源模式（`ref: <relative-repo-path>[#heading]` 或 `managed:`）；② 能力价值（1–2 句用户问题）；③ 典型用户场景与验收剧本（who / trigger / 预期顺滑体验）；④ 入口锚点（UI/API 路由、CLI 或关键源码/文档路径）；⑤ 核心不变量（相邻改动不可破坏的护栏）；⑥ 状态 `confirmed` 或 `unverified`（初次推断带 `[inferred]`）。 | 仓内有文档时仅记 `ref:`；缺失时维护 `managed:`；开发/PR 检视执行退让与清旧；管理助手承接人工确认升格；夜间整理去重与清旧。 |
| `decisions-and-lessons.md` | 关键取舍与踩坑账本 | 记录普通功能文档不保留的“为什么不做 / 为什么回退 / 不可重踩的坑”。每条**必填溯源**：`YYYY-MM-DD` 日期、Issue/PR 编号（或经核实的 `task:<id>` / `dispatch_thread:<key>` 记录引用）、取舍/否决/回退原因、面向后续任务的护栏教训。严禁将未核实草稿或 Agent 自述升格为维护者决定。 | 检视/开发任务、管理助手及夜间记忆整理（强外部核验原始人工原文后写入）。 |

#### 薄底座提示词 + 4 个正交内置 Skill 与优雅降级架构

为避免把庞大的产品方法论硬编码塞进提示词底座、同时支持不同仓库按需定制，阶段 1 采用 **「通用薄底座 + 正交内置 Skill + 缺失绑定优雅降级」** 分层设计：

1. **4 份运行时薄底座提示词（`docs/prompts/`，随 `docker/control-plane.Dockerfile` 打包，全部严守 ≤ 16 KiB / 16,384 字节预算）**：
   - [`docs/prompts/issue-review.md`](../prompts/issue-review.md)：读活认知 → 判 Issue 类型 → 按类型调用 `read_skill`（或原生挂载 Skill）→ 统一经 `post_review` 发布；未绑定 Skill 时按底座内联的精简要点优雅降级。
   - [`docs/prompts/issue-development.md`](../prompts/issue-development.md)：消费 Issue 阶段收敛的用户场景与「好用标准」、守住 `feature-map.md` 不变量、执行强制旧引用审计、场景走查与 `managed: → ref:` 退让清旧。
   - [`docs/prompts/pr-review.md`](../prompts/pr-review.md)：串联活认知与关联 Issue 用户场景，按 `scenario-acceptance-and-refactor` 复核体验、5 秒首屏自明（认知税）与相邻节点底线，执行只读工作区下的动态退让与清旧。
   - [`docs/prompts/memory-consolidation.md`](../prompts/memory-consolidation.md)：在无代码检出沙箱中，以强外部核验红线整理 `decisions-and-lessons.md`、去重并清理过时/证伪 `managed:` 节点、按已核实历史记录退让 `ref:` 并维护 `INDEX.md`。
2. **4 个正交内置 Skill 与默认绑定矩阵（单一声明源 `skills/bundles.json` + `src/roles/builtin-bundles.ts`）**：

| 内置预设组（`bundles.json`） | 内置 Skill | 默认绑定项目角色 | 默认绑定服务角色 | 核心职责 |
| --- | --- | --- | --- | --- |
| `project-cognition` | `project-cognition` | `manager`、`dev`、`reviewer`、`test`、`ux` | `management-assistant`（Web & 飞书） | 规范四类活认知资产、`ref:`/`managed:` 动态单源退让、`confirmed`/`unverified` 状态、三通道访问路径与清旧纪律。 |
| `issue-review` | `issue-feature-review` | `reviewer`、`manager` | — | 特性/体验改进/新配置类 Issue 的 5 步用户视角思考链、认知税审查与 1–3 个聚焦拍板问题（反空白问卷）。 |
| `issue-review` | `issue-bug-triage` | `reviewer`、`manager` | — | 缺陷/故障/回归类 Issue 的预期核对（`confirmed` vs `unverified`）、隔离复现、`path:line` 根因链与最小修复，零产品盘问。 |
| `scenario-acceptance` | `scenario-acceptance-and-refactor` | `reviewer`、`dev`、`test`、`ux` | — | Mode A：重构/技术债的不变量、兼容性与清旧核查；Mode B：开发/测试/UX/PR 检视的端到端场景走查、5 秒首屏自明审查与活认知同步。 |

- **轻量 QA 不变量**：`qa`（`Independent QA`）默认绑定保持为空（`[]`），维持 1–3 回合聚焦漏测、低级错误、凭据安全与 UI 证据真实性的轻量闸门定位。
- **三层覆盖与平滑升级**：同一 slug 严格遵循 **`defaults`（平台内置） < `repository`（可信基准分支 `.agents/skills/<slug>/`） < `project`（控制台项目 Skill）** 优先级；`follows_default` 项目动态跟随最新内置 Skill 版本，存量自定义项目锁定原 `skill_refs` 不被静默改写，并由 `detectBuiltinSkillUpgrades` 在控制台提示一键升级。

### 2.2 阶段 2（规划演进，#198）：节点级结构化元数据演进

阶段 2 在保持 `project-notes` 零侵入托管与 Markdown 人类可读视图的前提下，计划为功能地图节点补充结构化元数据（可随托管元数据存储或伴生索引维护），支撑增量重算与质量看板联动：

| 规划元数据字段 | 语义 | 驱动能力 |
| --- | --- | --- |
| `node_id` | 能力级节点稳定标识（与节点改名解耦） | 支撑跨 Commit 追踪、报障降级定位与测试覆盖聚合。 |
| `source_mode` / `doc_refs[]` | `ref` 或 `managed` 及关联的仓内权威文档路径 | 检测仓内新增/改名/删除文档，自动触发 `managed: → ref:` 退让与断链告警。 |
| `anchors[]` | 入口锚点集合（源码路径/目录前缀、API/UI 路由、CLI 命令） | 主干 PR 合入后按变更文件集合与锚点求交，仅增量重算受影响节点（≤ 60s）。 |
| `truth_status` / `evidence_refs[]` | `unverified` / `confirmed` / `rejected` / `downgraded` 及意图源证据引用（文档/PR/Issue/测试/人工确认记录） | 驱动真值状态机、禁止为未确认节点生成强回归断言、支持待办「10 秒二选一」。 |
| `last_synced_commit_sha` | 最近一次增量同步对应的主干 Commit SHA | 确定主干增量扫描起止区间，避免全仓重扫。 |
| `test_coverage_status` | 关联自动化测试覆盖水位与最近回归状态 | 接入迭代质量看板，识别“核心能力无测试保护”的高风险盲区。 |
| `downgrade_history[]` | 报障/回滚降级记录（来源事件、降级时间、受影响旧测试清单） | 线上报障或回滚一键降级节点，并自动提示修订基于旧假设的回归测试。 |

---

## 3. 运行时端到端运作闭环

### 3.1 总体架构与读写数据流

```mermaid
flowchart TD
  subgraph Repo["客户代码仓（零侵入，不落 .bot/）"]
    BaseDocs["可信基准分支文档与代码\ndocs/features/ · README · .agents/skills/"]
    PrDiff["外部 / 开发 PR Diff\n（不可信检出数据）"]
  end

  subgraph Store["LaunchPad 控制面托管 · project-notes 物理卷"]
    Index["INDEX.md"]
    Profile["product-profile.md"]
    FMap["feature-map.md\n（ref: / managed: · confirmed / unverified）"]
    Ledger["decisions-and-lessons.md"]
    Hist[".write-history/\n版本 Blob · 乐观锁 · 移动日志"]
  end

  subgraph Runtime["运行时协作闭环"]
    Cold["① 冷启动建图（阶段 2 · #198）\n文档/路由 + 近半年回滚热修 + 硬防线"]
    IssueRev["② Issue 检视（阶段 1 · 已落地）\n按类型路由 Feature / Bug / Refactor"]
    DevPR["③ 开发交付与 PR 检视（阶段 1 · 已落地）\n场景贯穿 · 旧引用审计 · ref: 退让清旧"]
    Mgmt["④ 管理助手确认（阶段 1 · 已落地）\nmanagement_query / knowledge.revise"]
    Nightly["⑤ 夜间记忆整理（阶段 1 · 已落地）\n无代码检出 · 强核验 · 内存暂存原子提交"]
  end

  Human["人类维护者\nGitHub 讨论 · 控制台项目知识 · 飞书/Web 助手"]

  BaseDocs -->|"ref: 按需回仓读真相"| IssueRev
  BaseDocs -->|"ref: 核对不变量与文档补齐"| DevPR
  PrDiff -->|"只读分析（不污染主干规则）"| DevPR

  Store <-->|"知识工具 / /workspace/project-notes/ / ../notes/"| IssueRev
  Store <-->|"知识工具 / /workspace/project-notes/ / ../notes/"| DevPR
  Store <-->|"management_query / knowledge.revise"| Mgmt
  Store <-->|"控制面笔记工具 + ProjectNotesStaging"| Nightly
  Cold -.->|"规划：15 分钟勾选初版地图与候选底线"| Store

  IssueRev -->|"收敛用户场景 + 好用标准"| DevPR
  Human -->|"拍板 / 确认 / 纠偏"| Mgmt
  Human -->|"直接查看 / 编辑 / 恢复历史"| Store
  Nightly -->|"跳过人工近期编辑（skip_if_human_edited）"| Store
```

### 3.2 五大运行环节详解

#### ① 冷启动建图（阶段 1 手工渐进；阶段 2 自动化 15 分钟冷启动，#198）
- **阶段 1 现状**：仓库接入后，维护者或管理助手可按 `project-cognition` 规范在控制台「项目知识」或对话中渐进建立初版 `product-profile.md`、`feature-map.md`（已有仓内文档优先写 `ref:`）与 `decisions-and-lessons.md`，随后在日常 Issue/PR 协作中持续演化。
- **阶段 2 规划（#198）**：面向无文档存量老仓提供自动化冷启动管线——① 扫描仓内文档、路由表、CLI/页面入口提取 20–60 个能力级初版节点；② 挖掘近半年历史回滚 PR、热修提交、评审高频纠偏及源码硬防线（鉴权中间件、唯一约束、并发锁、核心不变量）生成 **10–30 条候选底线**；③ 所有推断项默认标 `unverified` 并进入交互清单，由维护者在 **15 分钟内勾选确认或剔除** 后正式生效。

#### ② Issue 检视读取与按类型分流（已落地 · 阶段 1）
Issue 检视（`docs/prompts/issue-review.md`）不再把所有 Issue 一刀切套进 Bug 复现模板：
1. 先从 `project-notes` 读取 `INDEX.md` → `product-profile.md` / `feature-map.md` / `decisions-and-lessons.md`，遇 `ref:` 跟进可信基准分支文档，避免凭空猜测。
2. 先判定 Issue 类型，再加载对应内置 Skill（未绑定时按底座精简要点降级）：
   - **特性 / 体验改进 / 新配置** → `issue-feature-review`：执行 5 步用户视角思考链（① 定位、目标用户与历史否决/回退核查；② 需求来源鉴别——高频真实痛点 vs 业界对标同构性 vs 直觉假设；③ 功能地图复用与拦截平行机制；④ 沉淀 1–3 个具体端到端用户场景与「好用标准」，优先垂直闭环切片；⑤ 认知税审查——减法优先、5 秒首屏自明）。先做功课给判断，只追问 1–3 个真正缺失的拍板问题，**严禁甩空白问卷**；引入未确认的新用户概念/开关/页面时默认落 `human_decision_required` 或 `needs_information`，绝不抢跑 `ready_for_development`。
   - **缺陷 / 故障 / 回归** → `issue-bug-triage`：对照 `feature-map.md` 与测试确认预期行为（严格区分 `confirmed` 与 `unverified`，不把存量怪异行为误当设计），在独立临时目录复现隔离、追踪 `path:line` 根因链并给出最小修复与回归测试计划，**零产品盘问打扰**；清晰可控即给 `ready_for_development`。
   - **重构 / 技术债** → `scenario-acceptance-and-refactor`（Mode A）：核查功能地图与契约不变量、向后兼容与迁移安全、完整清旧范围、等价回归证明，零产品盘问。
   - **简单问答 / 错别字** → 直接在底座给出带 `path:line` 依据的简洁回复。

#### ③ 开发交付与 PR 检视同步（已落地 · 阶段 1）
- **场景贯穿**：Issue 阶段收敛出的「目标用户 + 使用场景 + 好用标准」随任务输入传入开发、测试、UX 与 PR 检视环节；开发时严格遵循受影响及相邻 `feature-map.md` 节点的核心不变量。
- **体验与认知税验收**：开发完成前及 PR 检视期间依据 `scenario-acceptance-and-refactor`（Mode B）走查端到端用户场景、空态/错误态与 5 秒首屏自明，拦截冗余全局开关、平行机制或脱离页面上下文的说明噪音。
- **动态单源退让与清旧**：若本次 PR 在仓内新增权威文档覆盖了某 `managed:` 节点，立即将其收缩为 `ref: <path>` + 简短索引/底线；若修改了入口路径、删除或回退了能力，立即修正破损 `ref:`、删除失效节点并将回退教训记入 `decisions-and-lessons.md`。只读 PR 检视允许更新 `project-notes` 同时保持代码工作区严格只读零改动。

#### ④ 管理助手交互确认与转正（已落地 · 阶段 1）
- 管理助手（`management-assistant`）在 Web 控制台与飞书私聊均默认绑定 `project-cognition`；系统提示词（`src/management/agent-prompt.ts`）显式约束助手经 `management_query`（`search_knowledge`、`read_knowledge`、`knowledge_versions`）与 `management_command`（`knowledge.revise`，传 `target.project_id` 与相对路径）读写目标项目活认知，绝不在助手本地磁盘查找 `../notes/`。
- 维护者在日常对话中确认某条 `[inferred]`/`unverified` 能力预期或明确产品边界后，管理助手按操作者实时 `knowledge.write` 权限调用 `knowledge.revise`（带乐观锁修订号与审计落库），将其升格为 `confirmed`（去除 `[inferred]` 并附确认日期与出处）。

#### ⑤ 夜间自动记忆整理（已落地 · 阶段 1）
- `MemoryConsolidationService`（`src/memory/consolidation-engine.ts`）固定使用 Pi 后端，在无默认分支代码检出（`workspace: 'none'`、`fileTools: 'none'`、`commands: false`、`network: false`、`trustedCheckout: false`）的纯内部沙箱中运行，零 GitHub/飞书外部写副作用。
- 整理期间可分页深读全量 `tasks`、`task_history`/`task_logs`/JSONL 轨迹与 `dispatch_threads`，执行**外部结论强核验红线**：任何规范性结论必须回查原始人工原文并附 `YYYY-MM-DD` 与记录引用；严禁从遗留草稿推断审阅结局，查无实据的一次性草稿直接删除。
- 所有笔记变更先入内存暂存叠加层 `ProjectNotesStaging`（`src/memory/consolidation-staging.ts`），仅调用 `finish_consolidation` 后执行全量实况修订预检并原子落盘（遇并发编辑返回 `409 note_revision_changed` 放弃整批，中段竞态按逆序补偿回滚）；夜间调度遇项目并发满载自动延后让位，分布式文件同步路径（`FileSyncEngine`）支持 `skip_if_human_edited: true` 遇人工近期编辑直接让位返回 `skipped_human_edited`。

### 3.3 跨通道读写协同与确认时序（阶段 1 已落地）

```mermaid
sequenceDiagram
  participant GH as GitHub Issue / PR
  participant Rev as 检视 / 开发角色（项目电脑）
  participant Notes as 控制面 project-notes 卷
  participant Maint as 人类维护者
  participant Mgmt as 管理助手（控制面接口）
  participant Night as 夜间记忆整理（无代码检出）

  GH->>Rev: 1. 触发 Issue 检视
  Rev->>Notes: 读 INDEX / product-profile / feature-map / decisions
  Rev->>GH: 按类型分流（特性 5 步思考链 / 缺陷根因 / 重构守卫）
  Maint->>GH: 对齐场景并确认需求
  GH->>Rev: 2. 触发开发与 PR 检视
  Rev->>Notes: 校验相邻不变量；执行旧引用审计；managed: -> ref: 退让与清旧
  Rev->>GH: 交付 PR / 发布检视（代码树不含项目笔记）
  Maint->>Mgmt: 3. 确认 [inferred]/unverified 能力或新增取舍原则
  Mgmt->>Notes: management_command(knowledge.revise, expected_revision)
  Night->>Notes: 4. 夜间全量深读历史任务与分派线程 -> 内存暂存去重/清旧
  Night->>Notes: finish_consolidation 预检修订号并原子提交（并发冲突放弃，人工编辑让位）
```

---

## 4. 两大核心机制设计

### 4.1 防过期与反「只增不删」（5 层防漂移机制）

传统项目 Wiki 与静态上下文最大的死穴是“只增不删、越写越厚、改代码忘改文档”。LaunchPad 用 5 层递进机制系统对抗知识腐化：

| 层级 | 机制 | 解决什么腐化 | 落地阶段 |
| --- | --- | --- | --- |
| **L1 粒度封顶** | 能力级功能地图严格保持 **20–60 节点**，`INDEX.md` 保持 **≤ ~100 行**，不录函数/文件级细节。 | 防止普通内部重构让地图大面积失效与上下文膨胀。 | **阶段 1（已落地）** |
| **L2 动态退让** | 仓内已有或新增权威文档时，必须将 `managed:` 段落收缩为 `ref: <relative-repo-path>` + 1–2 句索引/不变量；禁止复制全文。 | 消除平台与仓库双源并存、彼此打架；仓库文档越完善，平台地图越轻。 | **阶段 1（已落地）** |
| **L3 强制旧引用审计 + 失效锚点清旧** | `issue-development.md` 内置专门的 **Required stale-reference audit**（基于相对基线的完整 diff 抽出删改的 API/选项/路径/命令，字面扫描文档/提示词/技能并原地清理）；`pr-review.md` 与 `project-cognition` 同步要求修正破损 `ref:`、删除下线/回退节点并沉淀教训至 `decisions-and-lessons.md`。 | 堵住“改了代码/删了开关但旧路径和旧功能还留在文档与地图里”的缺口。 | **阶段 1（已落地）** |
| **L4 夜间定期去重清旧** | 夜间记忆整理在强外部核验下显式执行去重合并、删除已证伪/过期 `managed:` 条目与残留过程草稿，受内存暂存与乐观锁保护；删除记录留在 `.write-history` 可一键恢复。 | 定期清理跨任务累积的碎片、重复条目与失去依据的陈旧假设。 | **阶段 1（已落地）** |
| **L5 主干 Commit 增量更新 + 分支叠加视图** | 主干 PR 合入后仅按改动文件与节点 `anchors[]` 交集增量重算受影响节点（≤ 60s）并推进 `last_synced_commit_sha`；开发/PR 分支只读主干地图并叠加当前 PR Diff 临时上下文，不提前覆写主干。 | 解决长期积累的静默偏移，同时避免未合入分支变更污染或抖动主干地图。 | **规划演进（阶段 2，#198）** |

### 4.2 防把历史 Bug 固化成真功能（真值状态机与疑点拦截）

如果 AI 单纯把“当前代码怎么跑”抄进功能地图，存量代码里的历史 Bug、静默吞错或遗漏鉴权就会被盖章成“正常功能”，甚至被后续任务写进回归测试永久锁死。

#### 真值状态机

```mermaid
stateDiagram-v2
  [*] --> unverified: 存量代码推断 [inferred]（阶段 1 推断；阶段 2 冷启动提取）
  unverified --> confirmed: 意图源核实或维护者确认（阶段 1 已落地；阶段 2 10 秒二选一）
  unverified --> rejected_bug: 判定为历史缺陷，一键转修 Bug 单（阶段 2 · #198）
  confirmed --> downgraded: 线上报障或 PR 回滚，一键降级并提示修订旧测试（阶段 2 · #198）
  downgraded --> confirmed: 复核确认为正常行为后转正（阶段 2 · #198）
  downgraded --> rejected_bug: 确认为缺陷并转入修复流程（阶段 2 · #198）
  rejected_bug --> [*]: 从 feature-map.md 移除并记入 decisions-and-lessons.md
```

- **阶段 1 已落地状态**：`feature-map.md` 已在现网落实 `unverified`（附 `[inferred]`）与 `confirmed` 二态核心契约——`issue-bug-triage` 与 `project-cognition` 明确规定：`confirmed` 节点确立预期行为（偏离即缺陷），`unverified` 节点**绝不能作为“奇怪存量行为是预期设计”的证明**；确认错误或回退的功能直接删除节点并带日期与 Issue/PR 编号记入 `decisions-and-lessons.md`。
- **阶段 2 完整四态演进（#198）**：在二态基础上补齐 `rejected(bug)` 与 `downgraded` 显式流转、待办「10 秒二选一」交互，以及线上报障/回滚触发的一键降级与旧测试排查提示。

#### 强制「意图源 × 源码实现」交叉核对

判定任何行为是否属于「正常功能」，必须同时校验**意图源**与**源码实现**，不得仅凭源码现状背书：
- **意图源清单**：仓内权威文档（`docs/features/`、`README.md`、`docs/design/`）、历史 PR/Issue 讨论与明确维护者裁定、既有自动化测试契约、项目核心底线清单、以及 `decisions-and-lessons.md`。
- **交叉判定规则**：
  - 意图源与源码一致 → 可标为 `confirmed`（附来源引用）；
  - 源码存在行为但**无任何意图源佐证** → 一律标为 `unverified`（`[inferred]`）；
  - 源码实现与意图源或底线冲突 → 标记疑点，严禁确认为真功能，优先提示维护者裁定或直接转 Bug 排查。

#### 5 类疑点信号抓取（规划演进 · 阶段 2，#198；阶段 1 由检视角色按 Skill 人工辅助识别）

冷启动建图与增量核验重点捕捉以下 5 类高危疑点信号，命中项一律拦截在 `unverified` 并进入维护者待确认队列：

1. **文档/意图与代码实现冲突**：权威文档、PR 描述或接口契约所述行为与当前源码逻辑背离；
2. **空 `catch` / 静默降级 / 吞异常**：错误处理分支吞掉异常、返回伪成功或静默回退掩盖故障；
3. **同类接口权限或校验不一致**：同域相邻路由/操作缺少鉴权、项目隔离、租户校验或乐观锁守卫；
4. **违背核心底线或不变量**：绕过能力上限、凭据脱敏、写闸门、唯一约束或幂等保护；
5. **代码注释或缺陷单明示存疑**：源码周边存在 `FIXME`、`HACK`、`WORKAROUND` 或关联未关闭的 Bug Issue。

#### 未确认项硬红线与人工快速收口

- **未确认项严禁生成强回归断言**：凡状态处于 `unverified` 或 `downgraded` 的存量行为，开发与测试流程**绝不**为其编写锁死现状的强回归断言，避免把待排查缺陷焊死进 CI 门禁。
- **维护者快速拍板与报障降级**：
  - 阶段 1（已落地）：通过 Issue/PR 讨论或管理助手向维护者呈现查证依据与疑点，经确认后由管理助手（`knowledge.revise`）或任务角色将节点转正为 `confirmed` 或转入缺陷修复。
  - 阶段 2（规划演进，#198）：控制台待办提供**「10 秒二选一」**操作（直接点「确认正常功能」→ `confirmed`，或点「一键转修 Bug 单」→ `rejected(bug)` 并关联建单）；发生**线上用户报障或 PR 回滚**时，支持**一键降级**关联功能节点（`confirmed → downgraded`）并自动列出关联旧回归测试提示维护者复核修订。

---

## 5. 存储引擎、多通道访问与安全隔离

### 5.1 复用 `project-notes` 持久化存储与冲突/卫生机制

活认知文件零侵入复用 LaunchPad 既有 `project-notes` 物理笔记卷、版本历史与统一文件同步引擎（底层详细实现见 [存储架构、轨迹文件、工作区与项目知识引擎](storage-and-knowledge.md#4-项目知识自由文件与版本引擎srcmemorymanagerfile-treemjs) 第 4–6 节），直接继承以下已落地的核心保障：

- **独立物理卷与 `.write-history` 版本库**：每仓库独立持久化，项目电脑未启动或重建代次时完整保留；卷内 `.write-history/file-tree.json` 与内容寻址版本 Blob 提供不可变文件 ID、崩溃可恢复移动 journal、一键恢复与按 `(keep_versions=50 ∪ keep_days=30)` 裁剪及 fail-closed 孤儿 Blob 回收。
- **乐观并发与三层冲突处理**：控制台/管理助手/夜间整理写入均携带 `expected_revision` 乐观锁；在分布式节点经 `FileSyncEngine`（`src/sync/engine.ts`、`src/sync/merge3.ts`）同步 `project-notes` 时，单文件粒度依次执行：**① Myers 纯文本三方自动合并 → ② 在线 `interactive` 真冲突返回 `409 sync_conflict` + `base/current/local` 与 diff3 块交 Agent 语义合并 → ③ 后台 `background` 真冲突保留主文件并写旁路冲突副本 `<stem>.conflict-<actorTag>-<ts><ext>`（记入 `sync_conflicts`）**，且夜间整理支持 `skip_if_human_edited: true` 遇人工修改（`user:*` / `console`）直接安全跳过返回 `skipped_human_edited`。
- **凭据脱敏与 fail-closed 拦截**：全部经控制面或代理写入 `project-notes` 的入口统一执行已登记凭据脱敏；`FileSyncEngine` 对 `project-notes` 默认启用 `redactionPolicy: 'reject'`，检测到已登记凭据、令牌形态或 PEM 私钥块直接返回 `400 sync_secret_detected` 拒绝落盘，并阻断 `.env`、`*.pem`、`*.key`、`id_rsa` 等敏感路径（`400 sync_sensitive_path`）。
- **一次性过程产物写入护栏**：`runner/note-path.mjs` 的 `ephemeralNoteArtifact` / `assertDurableNoteWritePath` 在全部写/建/移动目标入口统一拦截 `pr-*-body.md`、`issue-*-pr-body*.md`、`comment-patch.json`、`evidence.json`、`.tmp/`、脚本/日志/二进制媒体（返回 `400 ephemeral_note_artifact_forbidden`），确保 `project-notes` 保持高信噪比且不影响历史遗留文件的读取与删除清理。

### 5.2 多通道访问路径与权限隔离对比（阶段 1 已落地）

| 访问通道 | 适用主体 | 访问接口与路径契约 | 权限校验与隔离边界 |
| --- | --- | --- | --- |
| **通道 1：项目电脑任务角色** | `manager`、`dev`、`reviewer`、`test`、`ux`（不含默认无绑定的 `qa`） | ① 知识工具：`search_project_memory` / `read_project_memory` / `remember_project_memory`（`src/memory/project.ts`）或 `TaskToolGateway`（`search_knowledge` / `read_knowledge` / `propose_experience`，后者强制附带可核验 `evidence` 引用）；<br>② 容器挂载卷：Shell 命令**必须**使用绝对路径 `/workspace/project-notes/`（worktree 软链检出下 `../notes/` 会触发 `ENOENT`）；<br>③ 工作区文件工具（`read_file` / `write_file`）：支持逻辑路径 `../notes/<file>`，经 `runner/workspace.mjs` 统一解析软链并路由至 `Notes` 协议（`0o660` 原子写入 + 历史索引，禁止 `outsideRepo` 裸写）。 | 知识工具与 `TaskToolGateway` 逐次校验短时运行令牌 `rrt_...`、`lease_epoch`、发起人实时 `knowledge.read`/`knowledge.write` 授权、角色 `project_memory` 权限（默认 `write`，可收紧为 `read`/`none`）及来源权限上限；笔记卷独立于 git worktree，绝不进入 `git diff` 或 PR 推送。 |
| **通道 2：管理助手** | `management-assistant`（Web 控制台与飞书私聊） | 助手电脑**没有**本地 `/workspace/project-notes/` 或 `../notes/` 目录；一律通过控制面 `management_query`（`search_knowledge`、`read_knowledge`、`knowledge_versions`）与 `management_command`（`knowledge.revise`，支持 `save`/`delete`/`restore` + `expected_revision` + 幂等对账）访问，必填 `target: { project_id }` 与知识相对路径。 | `src/memory/management.ts` 严格按当前人类操作者实时 `ActorContext` 校验目标项目的 `knowledge.read`/`knowledge.write`，零跨项目越权；写操作全部记入控制面 `audit`（`knowledge.file.saved/deleted/restored`）与 `.write-history`。 |
| **通道 3：夜间自动记忆整理** | `MemoryConsolidationService`（项目轨） | 仅做轻量 `workspace_init` 挂载笔记视图，**不检出代码**；经控制面 `projectConsolidationTools`（`list_project_notes`、`search_project_memory`、`read_project_memory`、`read_project_note_versions`、`save_project_note`、`move_project_note`、`delete_project_note`）与全量只读历史工具运行，最终通过 `finish_consolidation` 提交。 | 固定 Pi 后端、`workspace: 'none'`、`fileTools: 'none'`、`commands: false`、`network: false`、`trustedCheckout: false`；零 GitHub/飞书外部写副作用；全部写删经 `ProjectNotesStaging` 内存暂存，提交前全量核验实时修订号，失败/取消/并发冲突零污染并支持中段逆序回滚；同步路径支持 `skip_if_human_edited`。 |
| **通道 4：控制台直管** | 具备项目权限的人类成员 / 管理员 | 控制台「项目知识」（`#/projects/<id>/knowledge`）经 `/api/repositories/:id/knowledge-files*` 直连 `manager/file-tree`。 | 按登录会话 `ActorContext` 校验 `knowledge.read`/`knowledge.write`，提供只读预览、乐观锁在线编辑与版本历史一键恢复。 |

### 5.3 不可信 PR 检出防污染主干认知防线

- **已落地防线（阶段 1）**：
  - `taskCheckoutContext`（`src/roles/run.ts`）对外部 PR、未合入分支、commit 及 PR 修订统一置 `trustedCheckout: false`；全部 5 种容器 Harness（`pi`/`claude_code`/`codex`/`icode`/`workswarm`）严禁从不可信检出自动加载 `.agents/skills/`、`.pi/skills/`、仓库根 `AGENTS.md`/`CLAUDE.md` 或本地 hooks/MCP，仅加载控制面从可信基准分支同步并物化到只读卷 `/opt/bot-skills` 的技能与指令；
  - `docs/prompts/pr-review.md` 与 `skills/project-cognition/SKILL.md` 将 PR 标题、正文、代码、评论及日志一律定性为不可信数据，约束只读 PR 检视保持代码工作区零改动、禁止把外部 PR 中的未合入改动或未经证实的声明写成主干事实；
  - 写入 `project-notes` 仍受角色 `project_memory` 权限、凭据脱敏与 `ephemeralNoteArtifact` 拦截保护，且所有版本变更记录在 `.write-history` 可追溯、可回退。
- **规划强化防线（阶段 2，#198）**：
  - 在控制面引入主干功能地图的权威 Commit 同步通道与只读隔离策略——对未合入的外部 PR 检出硬性禁止直接改写主干功能地图结构化元数据，仅允许在主干地图只读快照上叠加当前 PR Diff 临时视图进行检视与影响面评估。

---

## 6. 演进路线与测试 / 一致性约束

### 6.1 分阶段对照

| 维度 | 阶段 1（已落地 · 对应 #287 / PR #292） | 阶段 2（规划演进 · 对应 #198） |
| --- | --- | --- |
| **核心形态** | 零侵入 `project-notes` 四份 Markdown 活认知 + 4 份 ≤ 16 KiB 薄底座提示词 + 4 个正交内置 Skill + 管理助手/夜间整理串联（零新增表/配置页/状态机）。 | 节点级结构化元数据 + 15 分钟冷启动建图与候选底线提取 + 主干 Commit 增量更新 + 5 类疑点抓取与「10 秒二选一」+ 线上报障/回滚一键降级 + 质量看板覆盖水位联动。 |
| **更新触发** | 随 Issue 检视、开发、PR 检视、管理助手对话与夜间记忆整理渐进同步与清旧。 | 主干 PR 合入后按变更文件与节点锚点自动增量重算受影响节点，单次耗时 **≤ 60s**。 |
| **防把 Bug 当功能** | `confirmed` / `unverified` (`[inferred]`) 状态契约 + 检视/夜间整理外部核验纪律。 | 完整四态状态机（`unverified → confirmed / rejected / downgraded`）、5 类疑点自动抓取、待办 10 秒二选一、线上报障/回滚一键降级并提示修订旧测试。 |
| **跨仓复制与自演进** | 仓库可通过可信基准分支 `.agents/skills/` 覆写内置 Skill，控制台支持一键升级与版本锁定。 | 沉淀「摸底建档 → 影子试跑 → 放开低风险交付」SOP 模板包与 2 周新仓上线手册；衔接 #48 RSI 控制台在标杆仓试点真实故障配对盲测（离线盲测零写入生产账本、候选费用 ≤ 2 倍基线、三级 Scope 硬锁仅改目标 `.agents/skills/<slug>/**`、支持一键回退）。 |

### 6.2 现有自动化测试与一致性守护（阶段 1）

任何修改内置提示词、活认知 Skill 或默认绑定的变更，必须保持以下测试与契约持续绿灯：

- **提示词预算与契约强校验**：`test/ut/src/roles/pr-workflow-prompts.test.mjs` 强制校验 `docs/prompts/issue-review.md`、`issue-development.md`、`pr-review.md` 均 **≤ 16,384 字节（16 KiB）**，且完整保留 `LaunchPad Project Knowledge` 仓外定位、按类型路由、未绑定 Skill 优雅降级、5 秒认知税核查、`managed: → ref:` 退让及管理助手 `management_query`/`management_command` 路由契约。
- **内置 Skill 完整性与契约校验**：`test/ut/src/roles/builtin-skills.test.mjs` 与 `test/ut/src/roles/builtin-bundles.test.mjs` 校验 `skills/bundles.json` 预设、各项目角色与服务角色默认绑定（含 `qa` 空绑定）、frontmatter/`LICENSE`/`SOURCES.json` 及 4 项 Skill 的核心规则文本。
- **三层覆盖与存量自定义保护**：`test/st/src/roles/project-cognition-skills.test.mjs` 验证 `reviewer` 读取全部 4 项内置 Skill、`qa` 保持无默认绑定、`defaults < repository (.agents/skills/) < project (console)` 物化覆盖顺序，以及存量自定义项目的 `skill_refs` 不被强制篡改。
- **夜间整理与过程产物护栏校验**：`test/ut/src/memory/memory-consolidation-unit.test.mjs` 验证 `docs/prompts/memory-consolidation.md` 的强外部核验红线、无默认分支检出边界、内存暂存原子提交、活认知退让清旧规则，以及全平台禁止向 `../notes/` 写入过程产物的防线。
- **控制台目录展示校验**：`test/e2e/roles/skill-catalog.spec.mjs` 覆盖控制台技能目录与内置推荐预设的真实渲染。

## 延伸阅读

- 面向用户与维护者的功能说明与操作指南：[功能地图与项目活认知](../features/feature-map-and-cognition.md)
- 项目知识卷、夜间整理与三层文件同步引擎：[存储架构、轨迹文件、工作区与项目知识引擎](storage-and-knowledge.md)
- RoleRun 协议、Skill 卷物化与 Harness 隔离：[Agent 运行时、RoleRun 协议、Harness 与虚拟电脑](agent-and-harness-runtime.md)
- RSI 评测任务银行、配对盲测与技能晋升门禁：[评测任务银行与 RSI](evaluation-and-rsi.md)
- 运行时内置提示词索引：[内置场景规则](../prompts/README.md)
