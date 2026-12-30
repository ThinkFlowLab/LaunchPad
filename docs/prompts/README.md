# 内置场景规则

本目录的 Markdown 是 Bot 的**运行时内置提示词资产**（路径固定，由 `src/` 启动时直接读取并随 `docker/control-plane.Dockerfile` 打包进控制面镜像）：

- `src/rules/service.ts` 读取 `labels.md`、`issue-review.md`、`pr-review.md`、`issue-development.md`、`release-observe.md` 作为内置默认规则；
- `src/dispatch/settings.ts` 读取 `manager-dispatch.md`（未自定义项目默认的兜底 AI 分派策略提示词）与 `manager-flows.md`（管理助手讲解/修改流程指引，不可覆盖）；
- `src/management/onboarding.ts` 读取 `onboarding.md`（管理助手仓库接入指引，不可覆盖）；
- `src/memory/consolidation-engine.ts` 读取 `memory-consolidation.md`（全平台夜间自动记忆整理内置提示词，固定由 Pi 后端执行，不可覆盖）；
- `src/actions/analysis.ts` 与 `src/actions/late-schedules.ts` 分别读取 `actions-failures.md` 与 `late-schedules.md`（不可覆盖）；
- `src/caretaking/adapter.ts` 读取 `caretaking-evaluate.md`（仓库概览与日常看护只读评估内置提示词）。

## 文件对应

| 文件 | 作用 |
| --- | --- |
| [`labels.md`](labels.md) | 分类标签选择规则（只选仓库已有标签、不建新标签、分类不等于授权；仅通过 `labels` 字段交控制面直接应用，不在检视正文末尾追加 `Labels: ...` 行） |
| [`issue-review.md`](issue-review.md) | Issue 检视薄底座：读取 LaunchPad 项目知识库（独立于代码仓，经知识工具、项目电脑 shell 绝对路径 `/workspace/project-notes/` 或工作区文件工具逻辑路径 `../notes/` 访问）中的项目活认知（遇 `ref:` 读仓内文档）、先判 Issue 类型（特性/缺陷/重构/简单问答）再按需加载内置 Skill（`issue-feature-review`、`issue-bug-triage`、`scenario-acceptance-and-refactor`、`project-cognition`，未绑定时按底座精简要点优雅降级）、高信噪比精简要点与单层折叠依据、认领判断与 `post_review`/`finish_review` 结论 |
| [`pr-review.md`](pr-review.md) | PR 检视流程：开发者助手视角、首轮对照完整 diff/关联 Issue/可信规则与全部已提交证据（测试反例、UI 截图安全区与重叠、权限边界、契约兼容）全量一次性列清 `must-fix` 与待补证据（不做生硬填空模板、不挤牙膏；若 PR 混入无关功能或范围过大不适合单 PR 检视验收，在第 1 轮即主动建议拆分并说清边界），后续轮次优先核验关闭前轮阻塞项且不反复翻新未改动老代码（仅针对新提交或新证据提新阻塞，确有首轮遗漏高危缺陷时致歉并一次说明；若新提交仅为合入基准分支或纯冲突解决，聚焦冲突文件、被重放改动交互面与受影响调用点，不重扫未受影响旧文件、不全量重跑未改动模块测试）；善用官方 CI 门禁覆盖范围：只要标准测试套件已由仓库官方 CI 门禁覆盖（无论当前 head 的 CI 正在运行中还是已经通过），不盲目在本地重跑整套门禁套件，本地执行聚焦本轮具体改动、存疑缺陷复现、遗漏反例或 CI 未覆盖/失败的有关联定向测试（不削弱申辩核验与 UI 截图真实性红线），并在只读探索与核验阶段将相互独立的读文件、搜索与 GitHub 只读查询尽量在单轮并行发出以减少串行往返；坚守独立技术检视边界（仅就代码质量、真实逻辑/并发/安全/兼容缺陷与核心验证证据下阻塞结论，绝不把仓库自有门禁/流程负责的人工/Code Owner/架构/隐私会签、审批计数、ADR 流程状态或跨 PR 合入顺序标为 `actionable: true` 锁死 `launchpad/code-review`，必要时仅在 `summary` 中性提醒）、不重复抄写他人评审行内评论与明确来源归属（行内评论仅用于 LaunchPad 独立新发现缺陷；对方已发 `REQUEST_CHANGES` 或仅提中/低危建议时仅在 `summary` 中性提及不重复阻断；仅对他人 `COMMENTED` 中经代码核实未修复、未豁免的 `high` 级硬伤以 `verdict: "veto"` 或最多 1 条合并 `discussion` 守底线并在 `summary` 标明来源与原评审链接）并赋予 AI 自主分级判断——真实缺陷/安全/契约破坏/缺失核心实证或需人工拍板的阻塞项标 `actionable: true`（`high`/`medium`），少量确有帮助的文档措辞微调/罕见边缘提醒/局部可读性建议标非阻塞 `actionable: false`（`low`/`medium`，不发 `REQUEST_CHANGES`、不标红 Check Run，避免把可选建议拔高为阻塞项，同时仍杜绝刷屏式低价值 nit）；每条 finding 附简洁 `title` 与适用 `rule_id`，复检优先核对 `bot_inline_comments` / `review_comments.json` 对未解决既有行内意见传入 `comment_id` 复用原线程不重发、已解决列入 `resolved_comments`；每轮自包含白话表达与语言一致（去审计噪音、不复读控制面已渲染区域、无强制英文前缀）、合理拆分独立卡点与收敛遗留项标题；串联 LaunchPad 项目知识库活认知与关联 Issue 用户场景、按 `scenario-acceptance-and-refactor` 核查端到端体验/5 秒首屏自明（认知税）/相邻底线、2–4 句简洁正文、UI 截图防伪与视觉缺陷复核、动态 `ref:` 退让清旧、作者申辩核验事实（Verify, don't trust）与同提交关线程、依据控制面 `trusted_participants.json` 服从可信维护者/Code Owner 终审拍板（禁止私自锁定单一同事，权衡分歧项可克制提示维护者直接用 GitHub 原生 `Dismiss review` 终审放行）、复审收敛与 `COMMENT` 输出边界 |
| [`issue-development.md`](issue-development.md) | Issue 开发资格、范围、里程碑回报、串联项目活认知与 Issue 用户场景（`scenario-acceptance-and-refactor` / `project-cognition` 动态退让清旧）、UI 视觉证据真实性红线与 PR 说明规范 |
| [`release-observe.md`](release-observe.md) | 发版本 CI 观察提示词 |
| [`manager-dispatch.md`](manager-dispatch.md) | 默认兜底 AI 分派策略提示词（确定性规则与脚本未命中后的 AI 分派唯一信源，按六大场景分章，每章含 Mermaid 流程图与边界准则，涵盖同 `head_sha` 阻塞下像队友读讨论一样克制复检、跳过人类间 `@他人` 核对/无关局部表态/他人新增或编辑的 `COMMENTED` 评审与行内评论（无新提交、无 `@bot` 且未回应或豁免 `pending_blockers` 时等待作者新提交）及缺外部实测证据时无新增对应证据的空转复检、以及跳过仅封装/轮询 LaunchPad 评审结果的自反门禁检查失败，与任务内编排角色 Manager 解耦，见[角色配置与规则](../features/roles-and-rules.md#3-自动化规则与-ai-分派策略)） |
| [`manager-flows.md`](manager-flows.md) | 管理助手讲解与修改协作流程指引（先展示修改前后对比流程图，确认后再通过 `manager.update` 写回） |
| [`actions-failures.md`](actions-failures.md) | Actions 失败运行排查、查重与提报指引 |
| [`late-schedules.md`](late-schedules.md) | 定时 workflow 长期延迟时的优化推荐及 `workflow_dispatch` 改造示例，以及周期性 workflow 的并发建议（按分支分组、`cancel-in-progress: false`、不加 `queue: max`；见[定时任务](../features/schedules-and-notifications.md#2-项目定时任务)） |
| [`onboarding.md`](onboarding.md) | 管理助手仓库接入指引（只读分析 → 仓库画像与提问 → 启动/申请启动 → 应用配置） |
| [`memory-consolidation.md`](memory-consolidation.md) | 全平台夜间自动记忆整理提示词（自由深读全量历史、无默认分支 git checkout 边界、多分支并存不误删、沉淀 `decisions-and-lessons.md` 与清理过时 `managed:` 节点、去重纠偏与允许删除、维护 `INDEX.md`、零外部副作用） |
| [`caretaking-evaluate.md`](caretaking-evaluate.md) | 仓库概览与日常看护只读评估提示词（6 维 L1–L5 健康评分、强证据不足项与稳定指纹、活跃目标进度与关联 Issue/PR 归集、严格只读可信基准分支） |

## 覆盖与边界

- 项目调整行为统一在控制台「项目设置 → 自动化规则」（`#/projects/<id>/automation`，配置离线建议、确定性规则与脚本、Actions 兜底及兜底 AI 分派策略提示词）与「AI 团队 → 角色池」（`#/projects/<id>/ai/roles`，配置任务内编排与执行角色）中修改，只影响后续新建任务（完整规则见[角色配置、规则、能力上限与自动合并](../features/roles-and-rules.md)）。
- 检视/开发/开发中/需人工标签名称在「项目设置 → 基本设置 → 标签」配置，不由本目录提示词写死。
- 提示词仅指导工作流程，不能扩大权限或绕过控制面的能力上限、写入授权、自动合并策略及独立 QA 门禁（架构边界见[事件分派、通用任务引擎与交付验收](../design/dispatch-and-tasks.md)）。
- 凡涉及需要人类参与、确认或决策的场景（检视待裁定、开发停止、任务求助、流程修改、仓库接入等），内置提示词均要求先讲清背景与阻塞点；存在多种可行方案时给出含明确推荐项的备选方案及各自优缺点，单一路径阻塞则直接说明所需动作而不编造备选（`late-schedules.md` 按设计仅推荐一套配套的两步改造方案，不列备选）。
