# 登录、系统初始化与仓库接入

本文说明如何登录 launchpad 控制台、完成新部署的系统初始化、把代码仓库接入平台，以及如何管理成员权限。底层身份与授权设计见 [身份登录、安装档案与统一授权](../design/identity-and-installations.md)。

## 1. 首次初始化与控制台登录

- **首位管理员初始化**：全新部署访问统一入口（如 `http://127.0.0.1:8791/`）时，页面提示「创建第一名管理员」（用户名 + 12–256 位密码）。初始化仅允许成功一次，之后首页固定呈现登录入口。
- **双登录入口**：
  - **GitHub 登录（推荐）**：超级管理员在初始化第 3 步启用，支持「使用现有工作 GitHub App」（复用平台共享工作 GitHub App）与「自定义独立 OAuth App」两种认证方式并可随时互切。独立 OAuth App 模式只请求空 `scope` 核实公开 GitHub 身份，不申请 `repo` 或组织写权限；两种模式下新登录的 GitHub 账号均默认无平台权限，只按仓库真实协作者/管理员角色获得对应项目权限，不会自动合并同名本地账号。
  - **本地恢复账号**：保留用户名/密码登录，作为首位管理员与离线恢复入口；本地账号登录后可在「个人设置 → 身份与权限」绑定 GitHub 身份。

![桌面首次初始化](../images/console-setup-desktop.png)

![手机首次初始化](../images/console-setup-mobile.png)

![桌面登录](../images/console-login-desktop.png)

![手机登录](../images/console-login-mobile.png)

![手机回调错误](../images/console-login-error-mobile.png)

## 2. 系统初始化（仅超级管理员）

首次登录后（未登记任何账号时自动进入），或在「系统设置 → 公网与外部接入」点击「重新运行初始化向导」（`#/settings/onboarding`），超级管理员按七步完成整套部署接入：

1. **公网 HTTPS 入口**：准备唯一 HTTPS 域名（控制台、登录、GitHub 回调与 Webhook 共用业务端口 `8791`）。可选自建 HTTPS 反向代理或内置 Cloudflare Tunnel（粘贴 token 或完整 `cloudflared` 命令，路由指向 `http://webhook:8791`），点击「检查并使用」校验本实例归属后生效。
2. **仓库 GitHub App**：选用已登记 App 或通过 manifest 创建新 App（默认仅申请完整仓库级权限 `contents`、`issues`、`pull_requests`、`statuses`、`actions`、`checks`、`workflows` 写及 `metadata` 读，不申请组织级权限；订阅 `issues`、`pull_request`、`issue_comment`、`pull_request_review`、`pull_request_review_comment`、`check_run`、`check_suite`、`status`、`workflow_run`、`push`、`release`，新建后无权限或事件缺口；运行时令牌仍按需最小授权，仅 bot PR 推送涉及 `.github/workflows/` 的分支前按需申请 `workflows: write`）。已有 App 可随时使用「检查权限和事件订阅」核对基线与扩展功能缺项。权限检查结果、全局「GitHub 连接」展开区和项目缺口对话框使用同一套指引：先说清实际影响，再由 App 所有者在 `Permissions & events` 修改并保存；提高或新增权限时，各安装的组织或个人管理员还需点 `Review request` → `Accept new permissions`，只补事件则保存后即生效；最后回控制台重新检查或同步。能确认地址时提供 App 与安装配置页直达链接，否则显示 GitHub 页面路径。
3. **GitHub 用户登录**：支持两种认证方式并在运行时随时互切（状态可在「系统设置 → 公网与外部接入」的只读卡片查看）：
   - **使用现有工作 GitHub App**：从已登记的**平台共享**工作 GitHub App 中选择（组织专属 GitHub App 不可用于全平台登录）。通过 Manifest 创建的 App 已自动保存 OAuth Client ID 与 Client Secret 可直接复用，手工登记的 App 可在本步补充或更新；需在所选 GitHub App 设置页的 `Callback URL` 中添加 `<统一入口>/auth/github/callback`（不覆盖原有 Setup URL 或 Webhook URL）。正在用于登录的工作 GitHub App 删除前需先切换或停用登录；若撤销其账号凭据，控制面会同步停用登录并清理 GitHub 会话。
   - **自定义独立 OAuth App**：单独创建仅用于登录的 OAuth App，填写 Homepage URL 与 `<统一入口>/auth/github/callback`，填入 Client ID 与 Client Secret 后启用（空 `scope`，与仓库连接完全解耦）。
   - 切换认证方式、更换 GitHub App 或更换 Client ID 后，现有 GitHub 登录会话将失效，重新登录后按不可变 GitHub 数字 ID 保留原有账号绑定，本地管理员会话与仓库 App 连接均不受影响。
4. **安装到 GitHub 账号**：可点击「在 GitHub 选择账号」（点击时自动签发 `state`）或输入组织名、个人账号名、仓库链接解析目标账号并跳转定向安装页选择仓库范围，返回后点击「重新检查安装」。若直接在 GitHub 页面完成安装并跳回 Setup URL，控制台会友好跳转并提示由 Webhook 自动同步，不会展示裸 JSON 错误。
5. **配置模型**：添加部署共享模型（可设置供应商名称和接口协议，名称留空时取地址主机名、重名自动加序号；支持「获取模型列表」与「测试模型」），保存为一个独立的供应商。
6. **查看内置规则**：了解内置默认规则和角色配置入口。
7. **同步并启用首批仓库**：同步安装列表，为需要的仓库启动检视（自动开发默认关闭）。

![系统初始化（桌面）](../images/onboarding-desktop.png)

![指定 GitHub 安装账号（桌面）](../images/account-install-desktop.png)

![指定 GitHub 安装账号（390px）](../images/account-install-mobile.png)

## 3. 把一个代码仓接入 launchpad

面向仓库维护者（仓库 Admin / 组织 Owner）与超级管理员，接入分两步：

### 可选准备：按建仓规范初始化新仓

Agent 根据项目和仓库归属选模板、补上真实行为并验收。脚手架按确定的输入生成本地基础文件。维护者或具备权限的连接负责发布首个提交，并确认远端 CI 和分支规则。完整的文件基线、阶段门禁和验收记录见[建仓规范](../../skills/repository-bootstrap/references/repository-standard.md)。

[建仓蓝图](../../skills/repository-bootstrap/references/bootstrap-workflow.md)参考 Open Factory Spec，把新仓和已有仓的入口、验收失败后的回退、远端发布前的授权核对，以及发布后的提交与 CI 核验写成明确阶段。管理助手和 Manager 按阶段读取指引，由 LaunchPad 的现有权限控制发布。

在 LaunchPad 源码目录运行以下命令。Node.js 要求 22.13 或更新版本，目标目录须尚未创建。

```sh
node skills/repository-bootstrap/scripts/scaffold.mjs --name example-app --to ../example-app
cd ../example-app
npm ci
npm run check
npm test
npm run test:integration
npm start -- Ada
```

生成的仓库含 `AGENTS.md`、开发和设计文档、按功能组织的验证说明、行为测试和 GitHub Actions。根 `AGENTS.md` 先给出通用规则，再按任务链接到开发、修复、验证、评审、文档和 CI 流程。每个流程按需指向相关子系统或功能的细节。用 `--dry-run` 可先查看将生成的位置。维护者将初始提交推送到 GitHub 后再安装 App。对于已有仓库，可以让管理助手先盘点缺项，确认后按现有开发流程提交补齐 PR。

Node.js 模板参考 ScienceDiscovery 的累积分层、统一测试发现和稳定合入检查。PR 跑 L1 静态检查和 L2 构建、单测，合并队列和主干推送跑 L3 集成验证，L4 夜间扩展 Node.js 版本，L5 版本发布验证压缩包。合并队列需要在 GitHub 上启用，实际运行状态以各阶段的检查结果为准。[ScienceDiscovery CI 说明](https://github.com/ScienceDiscovery/sciencediscovery/blob/278773060d699c3756570f7fa56c4f6a9804ab/.ci/README.md)

模板的 `CONTRIBUTING.md` 从定位受影响的行为写到 PR 交付。子系统设计页链接到实现入口、行为契约和相关测试。功能验证页列出实际入口、前置条件、可复现步骤、预期结果和易误判的现象。PR 模板保留测试的提交 SHA、命令及实际结果，修复时可并列记录旧实现失败与修复后通过的证据。[Magpie 子系统文档](https://github.com/yetone/magpie/blob/383bc23acffbcff7e540a68641cc018d624a5c97/docs/subsystems/README.md) · [Magpie 开发规范](https://github.com/yetone/magpie/blob/383bc23acffbcff7e540a68641cc018d624a5c97/docs/code-standards.md) · [poteto 功能验证示例](https://github.com/poteto/verification-skill-example/blob/d5abe70d0d8c671672b6cef4069363f26c488feb/.cursor/skills/verify-atlas/references/features/sign-in.md)

### 第一步：安装 GitHub App 并同步

1. 打开 App 安装页（如 `https://github.com/apps/agent-ci-infra-bot/installations/select_target`），勾选目标仓库（支持公开或私有仓库，要求至少有一个提交，不限开发语言）。安装完成后若浏览器经 Setup URL 返回控制台，即使本次安装未从控制台发起，页面也会友好提示等待 Webhook 自动同步而非报错。
2. 在控制台项目列表点击「同步安装列表」，仓库将出现在「待接入的仓库」中。

### 第二步：在管理助手中完成分析与启动

仓库接入直接在常规 **管理助手**（`#/management` 或已绑定飞书私聊）中完成：

1. 在「待接入的仓库」点击 **开始接入**，页面自动进入管理助手并预填接入提示词（已启动项目可在其管理助手「推荐列表」点 **运行仓库接入助手** 核对配置）。
2. **只读分析与仓库画像**：确认前助手只读分析仓库的 README、`AGENTS.md`/`CONTRIBUTING.md`、目录结构、构建测试脚本、`.github/workflows/`、`.agents/skills/`、分支保护和标签用法，输出仓库画像并提出最多 5 个关键选项。
3. **确认启动与落盘配置**：你在对话中确认后，助手调用 `start_repository` 与标准管理命令完成启动与配置：
   - **超级管理员或受信任组织的仓库管理员**：直接启动仓库并应用能力上限、监听事件、本仓库约定（追加到 Manager 与启用角色提示词）、缺失标签与定时检查。
   - **未受信任组织的仓库管理员**：提交启动申请，超级管理员在「待处理」顶部卡片（或飞书私聊通知）同意并选择模型/能力上限（可顺带信任该组织）或拒绝。
   - **CI 改动建议**：若涉及修改 `.github/workflows/`，你在对话中确认方案后，助手直接通过 `task.create` 创建普通 bot PR 开发任务（推送分支时按需申请 GitHub App 的 `workflows: write` 权限），最终由人工检视并合并 PR。

> 超级管理员也可不经管理助手，在项目列表直接点击「启动」选择模型与能力上限（当目标仓库同时被多个已安装账号覆盖时，弹窗提供处理账号下拉选择）；并在「系统设置 → 组织与用户 → 受信任的组织」（`#/settings/organizations`）中信任指定组织，允许其仓库管理员按组织默认模型与能力上限自助启动新仓库（可在项目列表点击「直接启动」并在多账号覆盖时选择平台共享账号或本组织专属账号，亦可通过管理助手 `start_repository` 指定 `account_id`）。
>
> **受信任组织自助创建专属 GitHub App 与账号无损切换 / 批量迁移**：
> - **组织专属 GitHub App（`#/settings/github` / `#/settings/github?tab=org-apps`，旧 `#/identity/github-apps` 兼容跳转）**：受信任组织下具备管理权限的仓库/项目管理员与超级管理员均可在「系统设置 → GitHub 接入」（及身份页对应入口）自助通过 GitHub App Manifest（默认私有 App，与全局向导共享完整仓库级权限与事件清单 `workflows` 写、`push`/`release` 等且不申请组织级权限，回调严格校验返回 `owner.id` 归属当前受信任组织，不改写全局初始化默认 App）或手工登记（实时校验 `/app` 归属）创建本组织专属 GitHub App（每组织上限 5 个）；支持定向安装链接、单账号同步安装、权限与事件核对（完整展示基线与扩展功能缺项及 GitHub 设置直达链接）、名称/私钥/Webhook 密钥轮换与撤销，以及在解绑全部项目后自助删除。组织专属账号在安装同步、Webhook、候选列表与启动切换中严格隔离到对应 `owner_id`，不可操作其他组织仓库；超管在「系统设置 → GitHub 接入 → 机器人与安装」以「机器人 → 组织 → 仓库」表格清晰展示「平台共享 / 组织专属」归属及各 App 挂载的组织与仓库数量。
> - **单项目热切换与公开看板自助开关（项目管理员与超级管理员）**：具备项目配置权限（`config.write`）的项目管理员与超级管理员均可在「项目设置 → 接入与对外 → GitHub 处理账号」（`#/projects/<id>/integrations`）查看已安装就绪的候选账号（仅含平台共享与本组织专属账号）并一键无损切换，并可在「项目设置 → 接入与对外 → 公开看板」（`#/projects/<id>/integrations?tab=board`）通过二次确认自助开关本项目公开看板（独立看板域名配置与全局安装级开关仍严格仅限超级管理员）；项目启停删除、容器资源/外网覆写、计算节点绑定、SSH 主机维护等功能已分别原位融合在「基本与自动化」「运行环境」对应区域中（非超管原位只读展示，超管原位编辑）。
> - **按账号/本组织批量迁移**：受信任组织管理员可在「系统设置 → GitHub 接入 → 组织专属 App」或组织专属 App 详情页按本组织维度对本人可管理项目在「平台共享 ↔ 组织专属」账号间原子批量迁移；超级管理员仍可在「系统设置 → GitHub 接入 → 账号详情」跨组织按旧账号批量迁移。
> - 切换与迁移仅变更项目绑定的处理账号并同步迁移公开看板任务与同意记录，完整无损保留历史任务、轨迹、策略、角色、技能、密钥、项目笔记、`bot_pull_requests` 归属与项目电脑；项目有运行中任务时会安全拒绝切换。

## 4. 权限体系与成员管理

### 权限来源

| 来源 | 说明 | 对应项目权限 |
| --- | --- | --- |
| 平台超级管理员 | 本地初始化或由其他超管授予 | 系统设置、全部项目、用户与账号管理 |
| GitHub 继承权限 | 由仓库 GitHub App 本地成员缓存自动派生，登录即生效；Webhook、登录和安装同步发现的变化随即刷新，后台每 8 小时全量兜底核对一次（没有 Webhook 告知时，GitHub 上被移除的协作者最长 8 小时后才失去继承权限） | 个人安装本人 / 组织 Owner / 仓库 Admin → 项目管理员；Write / Maintain → 项目成员（提问、创建与管理本人任务）；Triage / Read → 项目读者（只读查看） |
| 超级管理员手工分配 | 在「系统设置 → 组织与用户 → 用户与授权」按单个仓库或整个组织分配 | 分配范围内的项目管理员 |
| 项目内委派 | 项目管理员在项目「成员」页按 GitHub 用户名授予只读、成员或项目管理员 | 不能超出授予人自身权限；授予人失权时该委派自动暂停，不支持循环互授 |

### 项目职责与路由（#55）

职责回答「一条待办归谁处理、为什么」，**不授予任何权限**；权限仍然只来自上面的授权来源，GitHub 的 assignee 也不会被导入。

- **谁可以被指定**：必须是活跃的自然人，并且在本项目持有 `tasks.read`；项目 Owner 还需要 `release.manage`。不满足的人不会被新指定；已经持有职责的人失去条件后保留记录、只是不再被路由，控制台会标明原因。
- **谁可以配置**：查看需要本项目 `tasks.read`；维护组件、架构师与组件 SE 需要 `config.write`。首个项目 Owner 只能由平台管理员指定，之后由现任 Owner 或平台管理员移交，不能清空，项目管理员也不能把自己指定为 Owner。
- **组件**：按 GitHub 标签或仓库内相对路径前缀（按路径段匹配，不支持通配符）决定一条待办属于哪个组件；归档一个组件会同时结束它的组件 SE，历史记录保留。

### 日常身份操作

- **个人身份与权限页（`#/identity`）**：顶部「我的 GitHub 连接」显示连接状态、已启动仓库与待接入仓库；下方并排「GitHub 身份与绑定」与「飞书身份与绑定」两张卡片，可直接绑定 GitHub 账号、通过「重新验证 GitHub 权限」立即复核权限或解除 GitHub 绑定。诊断信息、当前组织范围切换和授权记录收在「高级／诊断」折叠区。
- **停用与删除项目**：
  - **停用**：停止接收新事件、中止运行中任务并停止项目电脑，保留全部数据，后续可重新启用。超级管理员可从「工作区 → 项目」列表行内、项目总览 header 的「项目状态」徽章旁、项目设置 → 基本设置「项目概况」的「项目状态」行，以及项目设置 → 管理页执行停用或启用。
  - **删除**（仅超管）：仅在仓库已从 GitHub 删除、移出安装或暂停安装导致完全无法访问时允许；当场向 GitHub 核对后清理项目记录、容器、网络与笔记卷（工作卷与审计保留）。权限不足的仓库不能删除，列表会显示「权限不足」「事件未订阅」等具体缺项提示。
- **人工把关清单**：接入后建议始终为默认分支开启 **分支保护（或规则集）与必需检查**，亲自检视并合并修改 CI 的 PR，并确认私有仓是否需要开启公开看板。
