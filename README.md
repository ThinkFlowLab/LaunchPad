# LaunchPad

[![Checks](https://github.com/thinkflowlab/launchpad/actions/workflows/checks.yml/badge.svg)](https://github.com/thinkflowlab/launchpad/actions/workflows/checks.yml)
[![CodeQL](https://github.com/thinkflowlab/launchpad/actions/workflows/codeql.yml/badge.svg)](https://github.com/thinkflowlab/launchpad/actions/workflows/codeql.yml)
[![node](https://img.shields.io/badge/node-%E2%89%A522.13-1f6feb)](https://nodejs.org/)
[![license](https://img.shields.io/badge/license-Apache--2.0-3fb950)](LICENSE)

> **把一位 AI 工程师请进你的 GitHub 组织——而不是把组织钥匙交给一个黑盒。**

LaunchPad 是自托管的 GitHub 自动化与 AI 协作平台（Apache-2.0）。检视 Issue 与 PR、自主开发并开出 PR、排查 Actions 失败、协助发版、跨项目问答——这些能力运行在你自己的 Docker 主机上：每个仓库一台隔离的容器「项目电脑」，GitHub 写凭据与模型 API Key 只密封在控制面，每个项目能做什么由一条明确的权限阶梯划定，每一步都可审计。

## 三十秒理解 LaunchPad

三个概念构成全部：

| 概念 | 是什么 |
| --- | --- |
| **控制面** | 唯一的业务进程，单端口 `8791`。认证授权、事件分派、任务引擎、模型网关与持久化（PostgreSQL）都在这里；GitHub App 私钥、模型 API Key 等长期凭据以 AES-256-GCM 密封，只在控制面解封，永不进入容器、日志或浏览器。 |
| **项目电脑** | 每个仓库一台长期运行的隔离容器：非特权用户、只读根文件系统、丢弃全部 Linux capabilities、`no-new-privileges`、每仓库独立网络。bot 在自己的电脑里改代码、跑测试，仓库之间互不可见。 |
| **能力上限** | 每个项目一条五档 GitHub 写入阶梯（`read → comment → issue → develop → merge`），新项目默认 `issue`。任何提示词、角色配置或群绑定都不能越过它；默认策略下它连一个 PR 都不会自动合并。 |

## 快速开始

接入一个仓库不需要改代码、不需要写配置文件，也不需要单独的团队账号：

1. **安装到 GitHub 仓库**：打开 [GitHub App 安装页](https://github.com/apps/agent-ci-infra-bot/installations/select_target)，选择你的组织或个人账号，勾选要接入的仓库。
2. **用 GitHub 账号登录控制台**：登录只读取公开身份，平台按你在 GitHub 上的仓库角色（Admin / Write / Read）同步对应项目的访问权限。
3. **一键开始接入**：在「待接入的仓库」点击 **开始接入**，管理助手自动只读分析仓库的技术栈、CI、标签与协作约定，提出关键选项供你确认，确认后即开始工作。

## 接入之后

**在 GitHub 上：**

| 能力 | 它怎么做 |
| --- | --- |
| Issue / PR 检视 | 新 Issue、新 PR、评论或 `@bot` 自动触发。每个对象只维护**一条原位更新的总结评论**（不刷屏），行内代码意见固定 `COMMENT`，自动打分类标签，复审时自动关闭已修复的讨论串。绝不擅自批准、请求变更或修改他人分支。 |
| 自动开发与 PR 跟进 | 能力上限到 `develop` 后：针对问题清晰且无人认领的 Issue 自主开发，也可用开发标签或维护者评论触发。bot 在项目专属的隔离电脑里改代码、跑测试、经独立 QA 校验后推 `bot/*` 分支开 PR；PR 开出后持续响应评审、感知 CI 失败与合并冲突并安排修复。 |
| Actions 失败排查 | 监控默认分支与版本标签上失败的运行：外部波动自动重跑一次失败作业，真实缺陷查重后按仓库规范提报 Issue。 |
| 发版 | 控制台「发版本」完成预检、打标签、跟踪 Release 工作流并基于真实提交与 PR 生成发行说明草稿——最后由人点击发布。 |
| 公开看板 | `/dashboard/` 与单仓 `/boards/<owner>/<repo>/`，无需配置 GitHub Pages，实时呈现 Issue、PR、贡献者与 Actions 趋势。 |

**在 Web 控制台上：** 单项目总览按**角色视图 / 任务视图 / Issue 进展 / PR 进展**实时追踪全部自动化；点开任意任务可查看每一步工具调用、命令输出与故障原因。检视/开发规则、Manager 流程、角色池（可按角色选用 Pi、Claude Code、Codex、iCode、WorkSwarm 执行器与独立模型）、项目知识库与机器规格全部可视化配置——也可以直接用管理助手以自然语言改。管理会话支持图片与语音附件（部署配置转写服务后，语音转写为文字交给模型）。

**在飞书里：** 私聊是你的个人管理助手（严格使用你自己的项目权限）：跨项目问答排障、接入新仓库、对话式调整流程、创建与重试任务。把机器人拉进项目群即得群聊助手，按群独立配置发言模式与三维权限（GitHub 档位 / 项目任务权限 / 平台能力），群成员无需各自配置即可 `@` 助手查代码、问进展、派任务。定时任务与 `task.failed`、`ci.failed` 等事件订阅把告警推送到指定私聊或群。

## 自托管部署

```sh
mkdir launchpad && cd launchpad
curl -fsSLO https://raw.githubusercontent.com/thinkflowlab/launchpad/main/docker/compose.yaml
docker compose up -d
```

启动后访问 `http://127.0.0.1:8791/`：创建首位超级管理员，按七步向导完成公网 HTTPS 入口、GitHub App 创建（manifest 一键生成，仅申请仓库级权限）、GitHub 登录与模型配置，然后回到上节的「开始接入」。远程服务器先执行 `ssh -L 8791:127.0.0.1:8791 <服务器>`。

前置条件：Docker Engine 与 Compose v2、一个公网 HTTPS 域名（自建反向代理或内置 Cloudflare Tunnel）、至少一个兼容 Chat Completions 的模型端点。控制面默认只绑定 `127.0.0.1`，升级、备份与全部环境变量见[部署、升级与运维](docs/features/deployment-and-operations.md)。

## 架构

```mermaid
flowchart LR
  U["浏览器 · GitHub · 飞书"] --> W["webhook / tunnel（边界网关）"]
  W --> B["控制面（单端口 8791）<br/>认证授权 · 事件分派 · 任务引擎<br/>模型网关 · 密封存储（PostgreSQL）"]
  B --> M["manager（唯一持有 Docker socket）"]
  M --> P["项目电脑 · 每仓库一台<br/>UID 10001 · 只读根文件系统 · 独立网络"]
  M --> A["助手电脑 · 按会话短时"]
```

控制面是唯一的权威与凭据边界：项目电脑内没有任何长期密钥，模型调用经只读挂载的 Unix Domain Socket 网关持短时运行令牌访问，GitHub 写入一律由控制面 `github_write` 按路由判档执行、临时签发最小权限令牌并即用即撤销。Webhook 与飞书事件先在单次短事务内确认入队，耗时的下游处理由异步消费者按序执行，外部副作用经持久 Outbox 幂等重试。完整设计见[系统总体架构与安全边界](docs/design/architecture.md)。

## 能力上限：一条写入阶梯

每个项目设一个上限档位，每档包含上一档；角色、飞书群与管理助手共用同一条阶梯，且都不能超过项目上限：

| 档位 | 新增的 GitHub 写入 | 适合 |
| --- | --- | --- |
| `read` 只读 | ——（纯问答与诊断） | 只想问，不想动 |
| `comment` 可评论 | Issue/PR 评论、检视与行内意见 | 自动检视 |
| `issue` 可提 Issue（**新项目默认**） | 新建/修改 Issue、标签、指派、里程碑、重跑 Actions | 检视 + Actions 排查 |
| `develop` 可开 PR | 开 PR、推 `bot/*` 分支、触发工作流 | 自动开发交付 |
| `merge` 可合并 | 合并 PR（受自动合并策略约束） | 信任它交付到底 |

自动合并策略默认 `disallow`：仅当有写权限的维护者明确要求且控制面核实请求来源后才合并（目标分支启用 Merge Queue 时自动入队）。**任何策略下，修改 `.github/workflows/` 的 PR 都永不由 bot 合并**，必须由人类维护者在 GitHub 检视合入。

## 安全模型

- **凭据边界**：GitHub App 私钥、模型长期 API Key、飞书凭据与项目环境密钥全部 AES-256-GCM 密封在控制面；容器内只有短时令牌与内存态回环网关，长期密钥明文永不落盘进容器。
- **隔离执行**：项目电脑以非特权用户运行，只读根文件系统、`cap_drop: [ALL]`、`no-new-privileges`、每仓库独立 bridge 网络；助手电脑按会话归属短时创建与回收。
- **不可信检出不扩大权限**：外部 PR 的检出禁止自动加载 `.agents/skills/`、`AGENTS.md`/`CLAUDE.md` 或本地 hooks/MCP；任何模型输出、Issue 文本或仓库文件都不能扩大工具集或权限。
- **失败关闭**：每次落库或外部写入前按实时授权、能力上限、任务写授权与 GitHub App 安装范围取交集；权限变更或撤权立即停机，不静默降级。
- **全程可审计**：每个任务的每步工具调用、命令输出、模型请求与用量成本在控制台可查，权限调整记入审计。

## 从源码开发

```sh
npm ci && npm ci --prefix runner --omit=dev --ignore-scripts
npm run check     # TypeScript 类型与运行时语法检查
npm test          # 3600+ 进程内单元与集成测试
npm run test:e2e  # 500+ Playwright 浏览器测试
```

需要 Node ≥ 22.13。仓库地图：

| 目录 | 职责 |
| --- | --- |
| `src/`、`static/` | 控制面与原生 ESM 控制台（TypeScript，单端口 8791） |
| `manager/` | Docker 管理器与远端 `node-agent`（唯一挂载 Docker socket，永不暴露 Docker TCP） |
| `runner/` | 容器内执行器：命令 / 文件 / Git / Harness 的 UDS 线协议 |
| `webhook/`、`tunnel/` | 边界转发网关与可选 Cloudflare Tunnel |
| `public-board/` | 公开看板前端 |
| `docker/` | 四镜像构建与 Compose 编排 |
| `docs/` | 功能与设计双维度长期文档 |
| `test/` | ut / st / e2e / docker 四层测试 |

`main` 的每次合入经 merge queue 强制全绿：unit 分片、E2E 分片、CodeQL 与静态分析；另有覆盖部署恢复、Agent 交付与助手电脑的 Docker 级套件。贡献指南见 [CONTRIBUTING.md](CONTRIBUTING.md)，为 AI 编码助手准备的仓库导航见 [AGENTS.md](AGENTS.md)。

## 文档

| 你想… | 看这里 |
| --- | --- |
| 登录、初始化与接入第一个仓库 | [登录、系统初始化与仓库接入](docs/features/onboarding-and-access.md) |
| 了解 GitHub 自动化全貌 | [GitHub 自动化：检视、开发、Actions 与 CI 改动](docs/features/github-automation.md) |
| 调整权限、规则与自动合并 | [角色配置、规则、能力上限与自动合并](docs/features/roles-and-rules.md) |
| 玩转控制台、知识库与看板 | [控制台、项目总览、知识库、发版本与公开看板](docs/features/console-and-workspace.md) |
| 连接飞书私聊与群聊 | [管理助手、飞书应用机器人与群聊助手](docs/features/assistants-and-channels.md) |
| 配置定时任务与事件通知 | [定时任务与事件通知订阅](docs/features/schedules-and-notifications.md) |
| 接入模型、查看用量成本 | [模型连接与用量成本](docs/features/models-and-costs.md) |
| 部署、升级与运维 | [部署、升级与运维](docs/features/deployment-and-operations.md) |
| 理解内部设计 | [设计文档总览](docs/design/README.md) |
| 阅读内置提示词与场景规则 | [内置场景规则](docs/prompts/README.md) |

## 范围与反馈

LaunchPad 面向**自托管**的组织或团队部署：你需要一台 Docker 主机、一个公网 HTTPS 域名和至少一个兼容 Chat Completions 的模型端点。它不提供托管服务；聊天渠道当前支持飞书与 Web 控制台，执行器当前支持 Pi、Claude Code、Codex、iCode 与 WorkSwarm。

使用中遇到问题或有功能建议，欢迎提交 Issue：<https://github.com/thinkflowlab/launchpad/issues>
