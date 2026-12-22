# 登录、系统初始化与仓库接入

本文说明如何登录 launchpad 控制台、完成新部署的系统初始化、把代码仓库接入平台，以及如何管理成员权限。底层身份与授权设计见 [身份登录、安装档案与统一授权](../design/identity-and-installations.md)。

## 1. 首次初始化与控制台登录

- **首位管理员初始化**：全新部署访问统一入口（如 `http://127.0.0.1:8791/`）时，页面提示「创建第一名管理员」（用户名 + 12–256 位密码）。初始化仅允许成功一次，之后首页固定呈现登录入口。
- **双登录入口**：
  - **GitHub 登录（推荐）**：超级管理员在初始化第 3 步或「系统设置 → GitHub 接入 → GitHub 登录」启用，支持「使用现有工作 GitHub App」（复用平台共享工作 GitHub App）与「自定义独立 OAuth App」两种认证方式并可随时互切。独立 OAuth App 模式只请求空 `scope` 核实公开 GitHub 身份，不申请 `repo` 或组织写权限；两种模式下新登录的 GitHub 账号均默认无平台权限，只按仓库真实协作者/管理员角色获得对应项目权限，不会自动合并同名本地账号。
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
3. **GitHub 用户登录**：支持两种认证方式并在运行时随时互切。本步与「系统设置 → GitHub 接入 → GitHub 登录」卡片是同一份表单、同一份配置，完成初始化后日常在设置页修改即可；「系统设置 → 公网与外部接入」只读展示当前生效的登录配置并链接到该卡片。两种方式选 App 的方式相同：下拉框列出该类已登记的 App，旁边的「添加 OAuth App」或「添加 GitHub App」按钮展开新建这类 App 的引导，选中的 App 下方显示它的详情。只有超级管理员能看到和修改：
   - **使用现有工作 GitHub App**：从已登记的**平台共享**工作 GitHub App 中选择（组织专属 GitHub App 不可用于全平台登录）。通过 Manifest 创建的 App 已自动保存 OAuth Client ID 与 Client Secret，选中即可启用，Client Secret 只在需要轮换时展开填写；手工登记的 App 在选中后补充 Client ID 与 Client Secret，并需在它的 GitHub 设置页 `Callback URL` 中添加 `<统一入口>/auth/github/callback`（不覆盖原有 Setup URL 或 Webhook URL）。「添加 GitHub App」与第 2 步一样生成 Manifest（固定权限、事件、Webhook 与登录回调），管理员在 GitHub 新标签页确认创建；新 App 作为平台共享 App 登记，不替换第 2 步的仓库默认 App，GitHub 确认后回到发起的页面（设置页或本步）并在下拉框中选中它，勾选启用并保存后登录才改用它。需要先验证公网 HTTPS 地址。已在 GitHub 建好的 App 可在「机器人与组织仓库」用「新增账号」登记。正在用于登录的工作 GitHub App 删除前需先切换或停用登录；若撤销其账号凭据，控制面会同步停用登录并清理 GitHub 会话。
   - **自定义独立 OAuth App**：控制台记住登记过的所有登录专用 OAuth App，管理员从下拉框选择其一并保存即可启用（空 `scope`，与仓库连接完全解耦）。GitHub 没有创建 OAuth App 的接口，「添加 OAuth App」展开两步引导：先在 GitHub 新建 OAuth App（Homepage URL 填统一入口，Authorization callback URL 填 `<统一入口>/auth/github/callback`），再在引导里填名称、Client ID 与新生成的 Client Secret 登记。已登记的 App 可以改名、更换 Client Secret 或删除；Client ID 在列表中唯一，不能是 GitHub App 的 Client ID（`Iv...` 或已登记工作 GitHub App 记录的 ID）。切换认证方式或改用另一个 OAuth App 不会丢失任何已登记 App 的凭据，之后可直接选回，不必重新粘贴 Client Secret。正在用于登录的 OAuth App 不能删除，需先切换或停用登录；更换它的 Client Secret 后登录随即改用新值，已有 GitHub 会话保留。Client Secret 只加密保存，接口与页面都不回显。升级前已保存的 OAuth App 登录配置会自动出现在列表中并保持选中，登录不中断；部署环境变量 `BOT_GITHUB_OAUTH_CLIENT_ID` 提供的 OAuth App 不写入列表：表单默认保持当前登录使用的这个 App，不选列表中的 App 直接保存时登录仍使用它（可借此启用或停用登录），管理员在下拉框显式选择已登记的 App 并保存后才切换，之后以控制台配置为准。
   - 切换认证方式、更换 GitHub App 或改用另一个 OAuth App 后，现有 GitHub 登录会话将失效，重新登录后按不可变 GitHub 数字 ID 保留原有账号绑定，本地管理员会话与仓库 App 连接均不受影响；重新保存当前正在使用的同一个 App 不影响已有会话。勾选「清除登录 Client secret，并停用 GitHub 登录」会立即停用登录，并清除所选 OAuth App 已保存的 Client Secret。
4. **安装到 GitHub 账号**：可点击「在 GitHub 选择账号」（点击时自动签发 `state`）或输入组织名、个人账号名、仓库链接解析目标账号并跳转定向安装页选择仓库范围，返回后点击「重新检查安装」。若直接在 GitHub 页面完成安装并跳回 Setup URL，控制台会友好跳转并提示由 Webhook 自动同步，不会展示裸 JSON 错误。
5. **配置模型**：添加部署共享模型（可设置供应商名称和接口协议，名称留空时取地址主机名、重名自动加序号；支持「获取模型列表」与「测试模型」），保存为一个独立的供应商。
6. **查看内置规则**：了解内置默认规则和角色配置入口。
7. **同步并启用首批仓库**：同步安装列表，为需要的仓库启动检视（自动开发默认关闭）。

![系统初始化（桌面）](../images/onboarding-desktop.png)

![指定 GitHub 安装账号（桌面）](../images/account-install-desktop.png)

![指定 GitHub 安装账号（390px）](../images/account-install-mobile.png)

## 3. 把一个代码仓接入 launchpad

面向仓库维护者（仓库 Admin / 组织 Owner）与超级管理员，接入分两步：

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

### 日常身份操作

- **个人身份与权限页（`#/identity`）**：顶部「我的 GitHub 连接」显示连接状态、已启动仓库与待接入仓库；下方并排「GitHub 身份与绑定」与「飞书身份与绑定」两张卡片，可直接绑定 GitHub 账号、通过「重新验证 GitHub 权限」立即复核权限或解除 GitHub 绑定。解除 GitHub 绑定会彻底断开两个账号的关联：立即撤销该账号的 `github_derived` 权限与关联的个人 GitHub 代理授权、终止对应 GitHub 登录会话（本地密码会话保留），且解绑后的旧记录不再停留在绑定列表中；再次使用该 GitHub 账号登录时将作为独立普通账号（`project_admin`，仅按 GitHub 实际仓库权限派生）进入，不会复活绑回原账号（含超管），也支持改绑至其他账号或重新显式绑回原账号。无本地密码的纯 GitHub 账号解绑时会明确提示将立即退出当前会话且下次登录视为新账号。诊断信息、当前组织范围切换和授权记录收在「高级／诊断」折叠区。
- **个人 GitHub 代理授权与渠道无关的个人源头权限表（`/api/me/github-delegations*`、`/api/me/github-permissions`）**：
  - **直接复用各仓库已安装的工作 GitHub App**：无需新建第二个 GitHub App。仓库归哪个工作 App 由该仓库当前绑定的接入账号决定，「个人代理与授权」页（`#/me/delegates`）按工作 App 分组列出你有原生权限的仓库，每个 App 一份个人授权，并按状态给出唯一的下一步：已授权可撤销；控制台登录用的 App 可点「开启复用登录 App」直接复用登录授权；其他工作 App 点「前往该工作 App 授权」经 `/auth/github/delegate/start` 与统一回调 `/auth/github/callback` 完成授权（强校验 GitHub 数字 `user.id` 与本人身份一致）；该 App 缺 OAuth 凭据或回调地址时提示需登记的回调地址并链接到 GitHub App 设置页；令牌账号接入的仓库标明不支持。新建工作 App Manifest 默认写入 `callback_urls`。单独撤销个人代理授权绝不影响控制台正常登录；反向解除 GitHub 身份绑定时会同步撤销依赖该身份的个人代理授权。
  - **渠道无关的源头权限表**：在个人身份源头管理五项能力（`pr.review.comment`、`pr.review.approve`、`pr.review.request_changes`、`pr.label.write` 含用户自定义标签白名单、`pr.merge`），每项三档：关闭（`disabled`，不能以你的身份执行）、本人确认（`interactive`，只有你本人当场确认时可用）、自动代理（`autonomous`，个人代理也可以自动执行，并包含本人确认）。目前本人确认只用于飞书私聊或群聊里的合入确认卡（`pr.merge`）；Review 评论、Approve、Request Changes 与增删标签只由个人代理以自动方式执行，需设为自动代理才会生效；控制台没有按这张表代你写 GitHub 的入口。`pr.merge` 硬禁止设为 `autonomous`，不受项目给 Bot 设定的 `capability_ceiling` 限制，由 GitHub 按本人原生角色（`admin`/`maintain`/`write`/`triage`/`read`）与分支保护规则实时裁决。
  - **继承式配置**：页面上每个工作 App 一块，顶部是该 App 的通用策略（所有仓库的默认值），下方缩进列出单仓覆盖，只能为该 App 下的仓库添加。单仓覆盖里的每项能力可选「继承」并显示继承来的值，也可选显式档位；生效顺序为单仓覆盖 > App 通用策略 > 默认关闭。每块底部的「最终生效」表列出每个仓库每项能力的生效档位及来源（单仓覆盖 / App 通用策略 / 默认关闭），按页面上未保存的修改实时计算。保存时只提交有变化的项，选回「继承」或删除单仓覆盖会删除对应记录，不会写成显式关闭；只能改本人的记录，每次修改与恢复继承都写审计日志。
- **停用与删除项目**：
  - **停用**：停止接收新事件、中止运行中任务并停止项目电脑，保留全部数据，后续可重新启用。超级管理员可从「工作区 → 项目」列表行内、项目总览 header 的「项目状态」徽章旁、项目设置 → 基本设置「项目概况」的「项目状态」行，以及项目设置 → 管理页执行停用或启用。
  - **删除**（仅超管）：仅在仓库已从 GitHub 删除、移出安装或暂停安装导致完全无法访问时允许；当场向 GitHub 核对后清理项目记录、容器、网络与笔记卷（工作卷与审计保留）。权限不足的仓库不能删除，列表会显示「权限不足」「事件未订阅」等具体缺项提示。
- **人工把关清单**：接入后建议始终为默认分支开启 **分支保护（或规则集）与必需检查**，亲自检视并合并修改 CI 的 PR，并确认私有仓是否需要开启公开看板。
