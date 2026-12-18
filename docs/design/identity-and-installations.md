# 身份登录、安装档案与统一授权

本文说明 launchpad 如何解耦「用户身份登录」「GitHub App 安装事实档案」与「统一服务端授权（`ActorContext`）」。面向用户的接入与权限说明见 [登录、系统初始化与仓库接入](../features/onboarding-and-access.md)。

## 1. 核心数据与身份模型

- **不可变数字主键**：一个租户对应 GitHub 数字 `owner_id`，一个项目对应数字 `repository_id`，一个外部用户绑定 `provider + host + numeric_user_id`；登录名和仓库名仅作为展示快照，改名不会合并或破坏身份。
- **登录认证双模式与仓库 App 边界（`src/identity/github-login.ts`、`src/identity/github.ts`）**：
  - **自定义独立 OAuth App 模式（`application_type: 'oauth_app'`）**：仅用于控制台用户登录（`/auth/github/start`、`/auth/github/callback`），固定请求**空 `scope`**，采用浏览器绑定 `state`（10 分钟单次事务消费）+ `S256 PKCE`，只读取 `/user` 核实身份；若上游返回额外 scope 则直接拒绝（`403 github_oauth_excessive_scope`），并拦截误填 `Iv...` 或已登记 GitHub App 的 `oauth_client_id`。
  - **复用现有工作 GitHub App 模式（`application_type: 'github_app'`）**：允许超级管理员关联一台已登记的**平台共享**工作 GitHub App（`type = 'github_app' AND scope_owner_id IS NULL`，严格拒绝组织专属 App `409 org_scoped_app_not_allowed` 与凭据已撤销 App `409 github_credentials_missing`）作为登录认证来源；支持自动复用 Manifest 创建或 `/app` 读取时保存的 `oauth_client_id`/`oauth_client_secret`，也允许手工补充或轮换。登录凭据独立加密密封在 `settings['identity.github_login']`，切回独立 OAuth App 或清除登录凭据绝不修改 `accounts.credentials`（不影响私钥、安装令牌缓存与仓库连接）。支持 GitHub App 短期过期用户令牌（`ghu_...` + `ghr_...` 自动刷新）与非过期令牌。
  - **切换、删除与撤销保护**：切换认证模式/应用、更换 Client ID 或停用登录时，在事务内清空 `github_oauth_states`、清除旧外部身份凭据、终止 GitHub 登录会话（保留本地管理员会话）并使派生授权待复核，下次登录按不可变数字 `userId` 无损延续绑定。正在用于登录的工作 GitHub App 禁止直接删除（`409 account_used_for_github_login`）；撤销其账号凭据时在同事务内 fail-closed 停用登录并清理会话。
  - **仓库 GitHub App**：负责仓库连接、安装同步、成员权限核验与自动化执行；全局初始化与受信任组织专属 App 的 manifest 均统一以 `src/app/access.ts` 的 `allPermissions`（含 `workflows: 'write'`）与 `allEvents`（含 `check_run`、`check_suite`、`status`、`workflow_run`、`push`、`release`）为单一声明源，仅申请仓库级权限、不申请组织级 `Members` 权限，使新建 App 即满足 `appGaps() === []` 且仓库管理员无需组织 Owner 审批即可自助安装；运行时安装令牌仍严格遵循最小权限（`workflows: 'write'` 仅在 bot PR 推送涉及 `.github/workflows/` 的分支前按需申请）。更换全局默认仓库 App 不会自动改写登录配置。

## 2. GitHub App 安装档案与持久化同步（`src/installations/`）

安装档案独立于项目启停与控制台角色，用 `(github_host, app_id, installation_id)` 唯一标识，即使零仓库、暂停或已卸载也完整留痕。

`src/installations/sync.ts` 负责后台安装同步和已验签 Webhook 的仓库投影。控制台安装路由在 `src/app/installations.ts`，由路由处理器按请求授权调用同步器或读取本地档案。

- **事务内事件归档**：已验签的 `installation`、`installation_repositories`、`installation_target` 事件在同一个 PostgreSQL 事务中写入永久加密事件（`installation_events`）、投影变更并把账号排入同步队列（`account_syncs`），该事务先于投递记录提交；Webhook 响应链路绝不同步调用 GitHub API。
- **读取路径（W11c）**：账号、安装档案、受信组织与待启动仓库的读取直接查 PostgreSQL，项目登记与归属读 `IdentityDirectory` 快照。决定写入的读取在写事务里完成：安装事件在 `lockAccount` 锁住账号后核对 `scope_owner_id`，不符则不归档；`selfStart` 对受信组织行加 `FOR SHARE`，组织在启动提交前被移除时启动失败；切换账号在迁移事务里重读在装记录与执行拒绝。
- **租约式全量同步**：每个账号在 `account_syncs` 中一行，入队时 `generation` 加一并 `NOTIFY account_sync`，Worker 收到通知立即认领，另以 30 秒轮询兜底丢失的通知，并在最早的重试到期时唤醒。认领是一条条件 `UPDATE`，多个进程同时认领只有一个拿到 60 秒租约（读取 GitHub 期间自动续期）；提交快照时按 `ref` 顺序锁定该 App 的 `github_installations` 行，再锁队列行，核对起始修订号、`generation` 与租约，任一变化即以 `github_installation_sync_superseded` 放弃并重新排队，并每 10 分钟全量对账；仅当所有分页完整性校验通过后才原子提交快照，任何局部失败（403/429/网络/分页不一致）保留上一份有效快照并标记 `completeness = error`，绝不误判为卸载或零仓库。
- **即时撤权与自动恢复**：
  - 卸载、暂停、移出仓库或 `all → selected` 范围收缩在 Webhook 事务内立即阻断受影响任务（进入 `waiting_permission` / `github_installation_access_revoked`）。
  - 范围重算确认仓库重新合法后，引擎自动将等待中的任务放回队列，无需人工点击重试。
- **三类独立回调**：App 注册回调（`/onboarding/github/callback`）、安装 Setup 回调（`/onboarding/github/setup`）与用户 OAuth 回调相互独立；`InstallationSetup.callback()` 严格要求有效未过期 `state`、合法 `setup_action`/`installation_id` 并经 OAuth 会话与安装归属复核，防止伪造 `installation_id`。控制台内各安装入口（身份页、初始化向导第 4 步、组织专属 App 安装链接）均统一通过 `InstallationSetup.begin()` 签发 `state`，且仅在当前主体持有有效活跃 GitHub 身份凭据时绑定 `identity_session`（避免无 GitHub 绑定的本地超管会话触发 `installation_forbidden`）；浏览器直接从 GitHub 安装跳回 `/onboarding/github/setup` 且缺少 `state`（`install`/`update`/`request`），或 `InstallationSetup.callback()` 拒绝校验时，HTTP 路由保持 `Cache-Control: no-store` 与 `Referrer-Policy: no-referrer`，在不绑定身份、不触发同步、不泄露安装详情的前提下 `303` 重定向回控制台（`/?github_setup=untracked#/identity`、`/?github_setup=untracked_request#/identity` 或 `/?setup_error=<code>#/identity`），由控制台展示本地化说明。
- **尽早持久化账号身份（`github_actors`）**：除首次写任务 `GitHub.connect(..., identifyActor=true)` 外，Onboarding 的 App manifest 回调（`callback`）、选择既有 App（`useApp`）、刷新 App 元数据（`refreshApp`）以及安装同步/权限检查（`InstallationSync.permissions`、`userToken`）均通过 `recordAccountActor()`（`src/github/mentions.ts`）尽早写入 `github_actors`（不以空 `actor_id` 覆盖已有数字 `actor_id`），使新接入 App 在首次发布评论前即可用于自适应 `@` 提及解析与身份展示。
- **账号归属隔离与受信任组织专属 GitHub App（`accounts.scope_owner_id`、`src/app/account-scope.ts`、`src/app/org-github-apps.ts`）**：
  - `accounts` 表通过 `scope_owner_id`（`NULL` 表示平台共享账号，非空数字 `owner_id` 表示受信任组织专属账号）与 `created_by` 实现账号级硬隔离。所有安装归档/投影/同步/安装引导/Webhook 隐私收敛/候选列表与启动切换链路均强制校验 `scope_owner_id IS NULL OR scope_owner_id = owner_id`；组织专属账号绝不写入、投影、枚举或操作其他组织的安装与仓库。
  - 受信任组织下具备组织/仓库管理权限的管理员（`requireTrustedOrgAppAccess` + `principalHasOrgAdminAuthority`，校验 `trusted_organizations` 与有效管理授权且不受跨租户约束）可通过 `/api/org-github-apps*` 自助创建与管理本组织专属 GitHub App（单组织上限 5 个）：
    - **Manifest 创建（推荐）**：`POST /api/org-github-apps/manifest` 在 `app_manifest_states` 记录 `mode='org_app'`、`scope_owner_id` 与 `return_path`（默认 `public: false`，`default_permissions`/`default_events` 与全局向导一致采用 `allPermissions` + `allEvents`，按 `Organization`/`User` 构造目标创建页）；`/onboarding/github/callback` 复验发起人仍活跃、组织仍受信任、具备管理权限、未超限额，且 GitHub 返回的 `owner.id === scope_owner_id`（不匹配拒绝 `403 manifest_owner_mismatch`），落库时写入 `scope_owner_id`、`created_by` 与 `github_actors`，**不覆写全局 `onboarding.app`**，随后重定向至 `#/settings/github/org-apps/:id?created=1`（旧 `#/identity/github-apps/:id` 兼容跳转）。`POST /api/onboarding/use-app` 亦拒绝将组织专属 App 设为全局默认 App（`409 org_scoped_app_not_allowed`）。
    - **手工登记**：`POST /api/org-github-apps` 签发 App JWT 实时调用 `GET /app` 校验 `owner.id === scope_owner_id`（不匹配拒绝 `403 app_owner_mismatch`）。
    - **日常治理**：支持脱敏详情、定向安装链接、单账号安装同步、权限核对、改名/私钥轮换撤销/Webhook 密钥轮换、本组织内可管理项目的原子批量迁移（`POST /api/org-github-apps/organizations/:ownerId/migrate-projects` / `POST /api/org-github-apps/:id/migrate-projects`），以及迁空后自助删除；接口永不回传私钥或 Webhook 密钥明文。
- **多 App 候选就绪与项目无损切换 / 批量迁移（`src/app/account-switch.ts`）**：
  - `GET /api/installations`、受信任待启动仓（`pending_repositories` 在 `self_start=true` 时附带）与具备 `config.write` 或 `super_admin` 视角的 `GET /api/repositories/:id` 为每个仓库聚合全部满足 `scope_owner_id IS NULL OR scope_owner_id = owner_id` 且 `installed=1` 的覆盖账号作为 `available_accounts`（逐项校验密封凭据存在与执行未被拒绝并标明 `ready` 与 `not_ready_reason`；候选列表固定三次 PostgreSQL 查询：安装列表、`executionDenials` 的批量拒绝判定与所有者名称，不随仓库或账号数量增长）；新仓库启动（`POST /api/installations/:id/activate`，含超管全量启动与受信任组织 `selfStart` 及管理助手 `start_repository`）均支持显式传入 `account_id`（`selfStart` 仍严格拒绝 `model_id`/`capability_ceiling`/`development_enabled`/`trust_organization`）。
  - 单项目热切换（`PATCH /api/repositories/:id/account`）对 `super_admin` 与具备该项目 `config.write` 的项目管理员开放（普通成员/读者及无权项目仍返回 `403`）；超管跨组织按旧账号批量迁移（`POST /api/accounts/:id/migrate-projects`）保持仅限 `super_admin`，受信任组织管理员按本组织批量迁移经 `/api/org-github-apps/.../migrate-projects` 逐仓校验 `owner_id`、`scope_owner_id` 与 `config.write`。所有切换/迁移均在单一写事务内复核目标归属、目标凭据、目标 `installed_repositories(installed=1)`、非 `installationExecutionDenied` 及无并发运行任务/认领/在途 Webhook/看板采集（批次校验失败整批原子回滚），随后更新 `repositories.account_id`、无冲突迁移 `public_board_consents` 与 `public_board_jobs`（`publishedRepositories` 优先采用项目当前绑定的 `repositories.account_id`）、标记仓库成员缓存待刷新并写审计日志（`repository.account_switched` / `account.projects_migrated` / `org_github_app.projects_migrated`）；不触动项目电脑、工作卷/笔记、策略/角色/密钥、历史任务与 `bot_pull_requests`。旧账号下无剩余项目后即可删除（超管 `DELETE /api/accounts/:id`，组织管理员 `DELETE /api/org-github-apps/:id`）。

## 3. 本地成员缓存与派生授权（`src/identity/`）

为了避免用户登录或日常操作被跨安装串行 GitHub API 阻塞，平台按安装与仓库维护持久化本地成员缓存：

```mermaid
flowchart LR
  Webhook["member / organization / installation Webhook"] --> Sync["Single-Flight Member Cache Sync (ETag 304)"]
  Install["Installation Sync (changed only)"] --> Sync
  Timer["8-hour Fallback Full Sync"] --> Sync
  Sync --> Cache["Local Repo Collaborator & Org Owner Cache"]
  Cache --> Grants["github_derived scoped_grants"]
  Manual["Admin Explicit / Project Delegation"] --> Grants
  Grants --> Actor["resolveActor -> ActorContext"]
```

- **纯仓库权限下的成员发现**：在默认无组织 `Members` 权限时，同步器使用只读安装令牌，以 `/repos/{owner}/{repo}/assignees`（真实仓库成员，排除 Public 仓外部陌生人）合并 `/collaborators`，再按已绑定账号查询 `/collaborators/{username}/permission` 定档五级角色（`admin`/`maintain`/`write`/`triage`/`read`），全程利用 `ETag` / `304 Not Modified` 节省配额，并回读 `repository_id` 防止改名/转移串库。
- **刷新节奏（#1411）**：Webhook、登录和 `scheduleRepositoryMemberSync` 按事件刷新相关安装；每次定时安装同步之后只刷新成员缓存需要刷新的安装（冷、脏、失败到期，或 revision/target/selection 变化），无变化时不发 GitHub 请求；`GitHubRefresh` 启动时和此后每 8 小时做一轮全量 `checkAll` 兜底。因此没有 Webhook 或登录触发时，GitHub 上被移除的协作者最长 8 小时后才失去派生授权。
- **缓存读取**：是否需要同步、缓存是否已就绪（登录、飞书续期、`githubProof`）都先在一个 `REPEATABLE READ READ ONLY` 事务里从 PostgreSQL 读出安装、成员缓存、在装仓库，以及相关绑定账号的属主行和协作者行，再用纯函数判断；派生授权的对账在它自己的写事务里读这些行，所以判断依据就是本事务看到的数据。
- **只读令牌复用（#1411）**：只读安装令牌按账号、安装和权限集缓存在控制面内存（`src/identity/read-tokens.ts`），跨轮复用到剩余不足 15 分钟；GitHub 的 ETag 与令牌绑定，令牌存活期内的条件请求才能得到 `304`。换新令牌或账号凭据变化时吊销旧令牌（仍有同步轮持有时等其释放后吊销；取令牌时一次查询核对全部缓存账号的凭据），GitHub 返回 401 时丢弃，控制面关闭时全部吊销；提交缓存的事务对账号行加 `FOR SHARE` 再核对凭据，正在进行的轮换先提交、之后的轮换等本轮提交，凭据变化则整轮作废。
- **并发同步**：登录用的实例和兜底刷新（或多个进程）可能同时同步同一安装。提交缓存的 PostgreSQL 事务先按安装取咨询锁（`pg_advisory_xact_lock`），两次提交串行；每个缓存行的 `dirty` 计数在同步开始时记下，提交时只有没变才清零，所以同步期间 Webhook 新标记的变化会留到下一轮再查。
- **登录配置围栏**：保存 GitHub 登录配置时独占一把咨询锁，登录回调、令牌刷新与核验在各自事务里共享这把锁并重读配置；配置在它们开始后变了就以 `github_login_configuration_changed` 失败，保存配置时读到的外部身份也就包含了刚提交的登录。
- **秒级登录与容错**：OAuth 登录命中就绪缓存时直接派生授权并生效；冷启动尚未完成首次同步时登录不阻塞，后台单飞同步并通过 `/api/auth/me` 报告进度。遇到 429/5xx/网络故障时保留上一份已证实缓存并退避，不误撤有效权限。非超级管理员若持有独立显式委派（非 `project_delegation`），豁免 GitHub 校验并清理 `github_derived` 授权；已绑定 GitHub 身份的超级管理员在平台级控制台写操作与全平台入口继续免于阻塞式 OAuth 核验，但仍从本地成员缓存正常派生自身在各组织/仓库的真实 `github_derived` 授权，供组织专属飞书应用经 `confineActor` 剥离平台权限后按实际组织权限降级生效。
- **Webhook 联动撤权**：`github_app_authorization.revoked`（严格按当前生效的登录配置隔离，仅对当前作为登录认证源的平台共享 GitHub App 撤销登录会话；同时对任意工作 App 均在同事务内即时撤销该工作 App 下对应用户的 `personal_github_delegations` 个人代理授权）、`member.removed`、`organization.member_removed` 立即挂起/撤销对应身份与派生授权并触发缓存刷新；`team` / `membership` 事件同步清理对应组织/团队的 `github_team_members` 缓存。成员移除时，派生授权的到期时间和权限变更判断都取控制面的时钟，保证数据库时钟偏快时也能在同一事务递增授权版本。时间戳 `0` 用于请求立即重新核验，成员移除时使用实际撤权时间，避免下一次写请求直接触发续期。
- **统一个人身份、`CODEOWNERS` 解析与渠道无关源头权限表（`0073_personal_skills.sql`、`0074_personal_delegates.sql`、`src/identity/codeowners.ts`、`src/identity/personal-identity.ts`、`src/personal-delegates/`）**：
  - **原样透传 GitHub 原生角色与双向身份反查**：`resolvePersonalIdentityByPrincipal` / `ByGitHub` / `ByFeishu` 实现 GitHub 数字 ID、登录名、飞书 `open_id` 与平台 `principal_id` 双向解析；`resolveGitHubNativeRepoRole` / `listGitHubNativeRepoAccesses` 直接从本地成员缓存原样返回 GitHub 原生 `admin`/`maintain`/`write`/`triage`/`read`/`none` 与 `is_org_owner`（不做平台自定义权限转换）。`src/identity/codeowners.ts` 解析可信基准分支 `CODEOWNERS`（末条匹配生效，支持 glob、目录、转义空格与显式无主规则）并借助 `github_team_members` 展开 `@org/team`，结合身份与工作 App 授权状态输出每个命中人员的可触达信息。
  - **复用工作 GitHub App 授权与硬隔离写客户端**：`src/onboarding/service.ts` 在全局与组织工作 App Manifest 中默认写入 `callback_urls: [origin + '/auth/github/callback']`；`github_oauth_states` 新增 `account_id`/`return_to` 支持 `mode = 'delegate'` 复用统一 `/auth/github/callback` 路由，回调强校验 `/user` 不可变数字 ID 等于当前主体已绑定的 GitHub ID；`personal_github_delegations` 唯一约束 `(principal_id, account_id)`，运行时按目标仓库当前 `repositories.account_id` 动态匹配令牌并单飞自动刷新，撤销个人授权不触动 `external_identities`。`personal_github_permissions` 作为渠道无关的单一源头权限表（数据库级约束 `CHECK (NOT (capability = 'pr.merge' AND grant_mode = 'autonomous'))` 锁死自动合入禁区），`PersonalDelegateGitHubClient` 不暴露通用写接口，每次 Review / 自定义标签 / 交互合入前统一经 `evaluatePersonalGitHubPermission` 校验能力、触发模式与用户自定义 `label_allowlist`，个人 Token 仅驻留控制面内存。
  - **个人私有 Skill 库（`0073_personal_skills.sql`、`src/roles/skill-library.ts`、`src/roles/skill-store.ts`）**：`skills` 表扩展 `owner_principal_id` 与 `scope_kind = 'personal'`（`origin = 'personal'`），由 `/api/me/skills*` 提供仅本人可访问的 CRUD 与版本历史，隔离落盘至 `personal/<principal_id>/sets/<hash>`，项目列表与跨用户访问均强隔离。

## 4. 统一授权与授权版本（`ActorContext`）

- **`ActorContext` 契约**：`resolveActor` 仅在可信服务端构造，包含 `principal_id`、`tenant_id`、`project_id?`、`channel`、`capabilities`（`tasks.read/write/manage_own`、`roles.edit`、`knowledge.read/write/review`、`schedules.manage`、`config.write`、`release.manage`、`grants.manage`）与 `authorization_revision`。客户端 JSON、IM 文本或模型参数不可伪造 Actor。
- **两类委派与防固化**：
  - 超级管理员显式委派（`policy: independent`）独立持久；
  - 项目管理员项目内委派（`policy: project_delegation`）动态依赖授予人自身有效权限，检测授予链防循环互授，授予人失权时受授权限自动暂停。
- **授权读模型（`src/identity/directory.ts`）**：授权判定读进程内的身份快照 `IdentityDirectory`（用户、会话、主体、授权、外部身份状态、租户、项目归属、安装状态与在装仓库），同步读取、不访问数据库；判定规则写成对「身份视图」的纯函数。写这些表的事务同事务 `NOTIFY identity`，提交后、`transaction()` 返回前刷新本进程快照；其他进程收到通知刷新对应部分，监听连接重建时全量刷新。显示名、项目所属租户、绑定列表、授权列表等业务读取同样读这份快照；快照不含凭据，登录口令校验、外部身份令牌和写前需要加锁的读取直接查 PostgreSQL。
- **`authorization_revision` 语义**：仅在账号**失去**原有有效权限时递增（增权或不变不递增）。改授权的写事务在开始时和写完后各加载一次目标主体的局部视图（读本事务未提交的数据），比较有效权限，失权就在同一事务里递增（`changeAuthority`）；安装档案修订也在修订它的事务里让依赖旧修订、此前仍可用的派生授权失效并判定（`invalidateStaleGrants`）。
  - 控制台 Web 写请求在落库与调 GitHub 前按实时授权重验，不因版本数字变化误拒正常写操作。守卫下开启的 PostgreSQL 写事务先对请求主体的 `principals` 行加 `FOR SHARE` 锁并比较版本，快照落后（别的进程刚撤权、通知未到）时先刷新快照再执行检查；撤权的更新要等这个事务结束；
  - 后台长链路（管理助手对话历史分段、待发渠道消息、定时投递、个人助手电脑围栏）绑定授权版本，一旦降权立即隔离旧上下文并阻断后续敏感投递。
- **外部身份绑定（`ExternalBindings` / `ChannelBindings`）**：控制台侧为已认证会话按指定连接器签发 5 分钟一次性 8 位去混淆 Base32 短码（同主体同连接器重签自动作废旧码），在渠道私聊收到该短码后按发送者限频保护并经事务原子消费，校验连接器归属、连接启停与原登录会话活性后将 `(provider, connector, external_tenant, external_actor)` 绑定到平台 `principal_id`；无自填外部 ID 接口，解绑后原归属不可被他人接管。签发、消费、解绑或解析主体时均须核验渠道来源有效，连接器已停用时拒绝操作。

## 5. 用户画像存储与边界

新增 `user_profiles`（`user_id` 为主键，AAD 为 `user-profile:<user_id>` 的 AES-256-GCM 密封 JSON、`schema_version=1`、单调 `revision`、tombstone 保留、`privacy_epoch`）与独立的无内容 `profile_audit`（仅动作、操作者、revision 与变更字段名，不写值）。停用用户在同一事务清空密封值、递增 revision 与 privacy_epoch 并写 `profile.disabled` 审计；删除用户级联删除画像。超级管理员通过 `GET /api/users/:id/profile-meta` 与 `GET /api/users` 的批量 `profile_meta` 仅见 `has_profile/updated_at`，从不读取或返回画像正文。

## 6. 项目职责与路由模型（`src/projects/responsibilities.ts`、`db/migrations/control/0052_project_responsibilities.sql`）

职责只决定「一条待办归谁处理、为什么」，**永远不授予任何能力**：权限仍然只来自 `scoped_grants` 与 `ActorContext`，GitHub 的 assignee 也不会被导入。

- **三张表**：`project_responsibility_sets`（每项目一行，`revision bigint`，写入时锁这一行以串行化）；`project_components`（名称、说明、`github_labels`、`path_prefixes`，归档只写 `archived_at`）；`project_responsibilities`（`role ∈ {project_owner, architect, component_se}`，结束只写 `revoked_at`，`assigned_by` 记录是谁指定的）。有效行由部分唯一索引保证：每项目一个 Owner、每人一个架构师行、每人每组件一个 SE 行；`project_components` 的 `UNIQUE (id, repository_id)` 与 `project_responsibilities` 的复合外键使一条职责不可能指向别的项目的组件。
- **规则是纯函数**（`src/projects/responsibility-rules.ts`）：名称做 NFC 与首尾空白后折叠大小写作为唯一键（1–60 字），说明 ≤300 字；标签与路径前缀各 ≤30 条、每条 ≤200 字并去重；路径前缀必须是仓库内相对 POSIX 路径，按路径段边界匹配，拒绝绝对路径、`..`、空段与通配符/正则字符。路由顺序固定为：显式负责人 → 唯一所属组件的 SE（架构类决策不走这一层）→ 架构师 → Owner 兜底 → 无人可处理；第一层出现可路由的人就由该层所有人共同处理，解释只给原因码、组件显示名、指定人与时间。
- **可路由性**：持有人现在必须是活跃的自然人、在本项目持有 `tasks.read`（Owner 另需 `release.manage`）。判定复用 `src/identity/authorization.ts` 的 `principalHolds(view, …)`：读取用目录快照，写事务内用 `loadIdentityView(sql, …)` 读本事务看到的身份。失去条件的人保留记录、只是不再被路由，接口返回 `eligible: false` 与原因；新指定一个不可路由的人会被拒绝。
- **授权**：读取 `tasks.read`；组件与角色配置 `config.write`；Owner 首次指定仅限不受限的平台管理员（`platform.manage`），之后仅限平台管理员或仍在任的 Owner，项目管理员不能把自己指定为 Owner。全部在服务端、事务内复核。
- **并发**：每个写接口先 `INSERT … ON CONFLICT DO NOTHING` 再 `SELECT … FOR UPDATE` 锁住项目的版本行，版本不匹配即 `409`；一次写入只产生一个新版本，审计记录操作者、项目与版本号。

## 6. 决策投影与授权边界（`src/decisions/`、`db/migrations/control/0068_decision_items.sql`）

事项（item）是「一个来源此刻在等谁决定什么」的持久投影。路由仍然只解释归属：权限只来自 `scoped_grants` 与 `ActorContext`，职责与指派都不进 `IdentityDirectory` 快照，读取时直接查 PostgreSQL、不跨请求缓存。

- **五张表**：`decision_items`（`source_key` 是稳定来源 ID `issue:<repository_id>:<number>` / `pr:<repository_id>:<number>` / `task:<task_id>`；`(repository_id, source_key, generation)` 唯一，部分唯一索引保证每个来源至多一个非终态事项；`status ∈ {active, overdue, resolved, superseded, closed, expired}`，后四者终态不复活，同源新问题开下一代；`overdue` 每次读取由 `due_at <= now()` 推导，没有写状态行的定时任务）；`decision_item_components`（复合外键保证组件与事项同项目）；`decision_assignments`（`reason_code ∈ {explicit_assignee, component_se, architect, owner_fallback}`，改派只写 `ended_at`，活跃 `(item_id, principal_id)` 唯一，`unassigned` 就是没有行）；`decision_events`（`seq` 递增主键，只记枚举原因、组件/人员 ID、版本与时间，不复制决策正文）；`decision_sync_jobs`（每项目一行的脏信号、租约与下次可尝试时间）。时间一律 `timestamptz`，revision 为 `bigint`、接口上以十进制字符串传输；删除项目按 `ON DELETE CASCADE` 清理，主体失效保留历史。
- **来源与代次**：`collectDecisionSources(repositoryIds, sql)`（`src/decisions/sources.ts`）是工作台与投影共用的唯一来源集合（不再有 `LIMIT 200`；对象卡优先于独立任务卡，去重规则不变）。它对传入的项目做**一次**读取：对象与任务查询用 `IN (…)` 一次取全、上下文映射本来就按「项目 + 编号」为键、任务富化与记录修订按 500 个 ID 一条语句分块，结果按传入顺序逐项目返回；同步 worker 传单元素列表，协作看板与读模型对作用域内全部项目各调一次。`source_fingerprint` 是规范化 JSON 的 SHA-256，只含问题、选项（`id`/`title`/`recommended`）、缺失项、任务 ID 与该任务记录的 `revision`；摘要、等待状态、时间与展示措辞都不参与，所以纯元数据刷新既不换代次也不重置 `due_at`。独立任务卡转为对象卡时按同一任务迁移（保留指派与截止时间），指纹不同则旧代次 `superseded`。
- **同步**：`syncProjectDecisions` 先在短事务里取 `decision_sync_jobs` 行租约，再在写事务里取项目级 `pg_advisory_xact_lock`、读完整来源快照、`FOR UPDATE` 锁住本项目活跃事项，upsert 非终态、迁移、关闭缺失来源并重算指派（复用 `routeResponsibility` 与切片 1 的可路由性）。加锁顺序是确定的：快照与 `resolveDecisionItemsForTask` 都按 `id` 升序锁事项，标脏与全量入队都按 `id` 升序写 `decision_sync_jobs`，所以两笔事务不会把同样的两行倒着锁。租约、间隔与快照时间一律取数据库时钟（`clock_timestamp()`）：标脏用数据库的 `now()` 写 `next_attempt`，控制面时钟比数据库慢几毫秒时也不会把刚标脏的项目当成「尚未到点」而跳过。只有完整成功的快照才会关闭缺失来源；失败整批回滚、事项不动，只记 `last_error` 并退避。`DecisionSync` 在 `src/main.ts` 启动与关闭：每 5 秒处理脏项目、每 5 分钟把所有项目重新入队补偿，首次部署即全量入队。投影只读控制库已持久化的事实、**不调用 GitHub**：组件匹配只用 `tasks.input.object.labels`（Issue 标签）与任务上下文的 `files.json` 及内联 `behavior_changes`/`workflow_files`（PR 变更路径），PR 对象本身不带标签因而只按路径匹配，读不回的载荷等于没有事实，不猜测。写事务以 `repeatable read` 运行：来源、事实、路由与关闭原因出自同一快照，读取期间提交的来源变更不在其中，它随后对同一行的写入与该变更提交的标脏相撞（`40001`）并由 `Database.transaction` 整笔重试，所以一张卡不会用这一刻的指纹配上另一刻的路由或关闭原因。
- **标脏**：来源关键变更在同一个事务里标脏（`decision_mark_dirty` 标一个项目；`decision_mark_scope_dirty` 按授权范围标项目、租户或全部项目），触发器一律是 `DEFERRABLE INITIALLY DEFERRED` 约束触发器，在提交时才取 `decision_sync_jobs` 行锁，避免与任务、对象、授权的加锁顺序互锁：`tasks`（插入、状态变化、删除）、`task_records`（插入/删除与 `revision`/`acceptance` 变化）、`board_objects`（插入与 `github_state` 变化）、`project_components` 与 `project_responsibilities`（含归档与撤销）、`scoped_grants`（创建/删除，以及撤销、过期、能力、主体、范围、安装修订变化）、`principals`/`users` 的活跃与删除、`external_identities` 状态、`github_installations` 状态与修订、`tenants`（后五类是全平台身份事实，标脏覆盖全部项目）、`installation_repositories.present` 与项目归属租户变化；两个改派接口在锁住事项后显式标脏。`respond-decision` 不需要显式标脏：它在同一事务里结束事项，任务状态变化同时触发延迟触发器。延迟触发器留下的待处理事件会让 `ALTER TABLE` 失败（55006），所以一次性 SQLite 导入在每个步骤自己的语句前先 `SET CONSTRAINTS ALL IMMEDIATE` 再 `ALL DEFERRED`（`settleDeferred`，`src/db/import/engine.ts`）：触发器仍在改动它的那笔事务里运行，只是提前到步骤边界，导入切换因此仍能在写完任务行后开关触发器。
- **授权**：`GET /api/decisions/mine` 按 `effectiveRepositories(context)` 收窄（没有可读项目即空列表，不 403）；项目路径与事项路径用 `repository(store, user, id)` 复核（无权 403，隐藏与不存在的事项同为 404）。列表与计数用同一有效性谓词——来源仍在当前快照里且调用者此刻有读权限——所以撤权、对象关闭、任务不再等待都不必等投影追上；`total` 与 `counts` 独立于分页并按事项去重。`can_respond` = 卡片本身可在线回复 && 调用者此刻持有该项目 `tasks.write`。两个写接口在各自事务里复核 `config.write`、锁住事项并比对 `revision`（冲突 `409 decision_revision_conflict`、终态 `409 decision_settled`、载荷不合法 `400 decision_invalid`），审计 `decision.*`，目标人须通过与职责相同的可路由性判定。`status=history` 是「离开本人队列」的事项：已结束的事项，以及仍活跃但本人指派已结束的事项（改派、重新路由、不再可路由）；按一个时间键倒序（已结束取 `resolved_at`，仍活跃取本人最近一次指派的 `ended_at`）并用 `(at,id)` 游标翻页，每行附 `history{item_ended, reason, assignment}`；仍活跃的事项同样要通过有效性谓词，项目待决定页的历史仍只列已结束的事项。
- **与工作台的计数**：`GET /api/workbench` 保留 `counts.decisions`（它实际列出的卡片数），新增 `counts.my_decisions` 与 `counts.all_decisions`（投影里按事项去重的个人数与全量数，全局视图的 `repositories[]` 另带每项目 `all_decisions`）；项目协作看板的「待我决定」状态条用 `my_decisions`。全局 `GET /api/workbench` 的每张决策卡另带 `projected`（投影是否已物化该来源）：尚未物化的来源还没有路由到任何人，`#/inbox` 把它们列在「尚未分发」分组里，而不是在下一次同步之前把它们藏起来；`counts.unrouted_decisions` 是范围内这类来源的总数，不是本页行数。
