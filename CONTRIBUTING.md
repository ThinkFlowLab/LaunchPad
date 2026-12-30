# Contributing to launchpad

欢迎参与 `agent-CI-Infra/bot`（launchpad）的开发与维护。本文档说明本地开发方式、代码组织、检查与测试分层、CI 合入规范及文档维护要求。

## 前置要求

- **Node.js 22.13+** 与 `npm`（项目使用 Node 内置 `node:test`；`node:sqlite` 只在 `src/db/import/` 一次性导入旧 SQLite 库时使用）
- **Docker Engine** 与 **Docker Compose v2**（运行容器集成验收或本地源码部署时需要）
- **Playwright Chromium**（运行浏览器 E2E 测试时需要：`npx playwright install chromium --only-shell`）

## 代码结构速览

| 目录 | 职责 |
| --- | --- |
| `src/` | TypeScript 控制面核心：`main.ts` / `server.ts` 入口，`app/`、`identity/`、`installations/`、`dispatch/`、`tasks/`、`agent/`、`roles/`、`harness/`、`github/`、`review/`、`actions/`、`releases/`、`management/`、`channels/`、`schedules/`、`memory/`、`projects/`、`storage/`、`public-board/` 等模块。 |
| `manager/` | 受管 Docker 资源管理器（纯 Node ESM），唯一挂载 Docker socket 的组件，负责项目电脑、助手电脑与笔记卷操作。 |
| `runner/` | 容器内一次性固定执行入口与协议（命令执行、文件读写、Git/worktree、Pi/Codex/Claude Code 启动与工具邮箱）。 |
| `static/` | 控制台单页前端（原生 ESM + CSS，无外部打包框架）。 |
| `public-board/` | 公共 Dashboard（React/Vite workspace）与单仓公开看板采集器/静态页。 |
| `webhook/`、`tunnel/` | 入口网关与可选 Cloudflare Tunnel 容器入口。 |
| `docker/` | 四个镜像的 Dockerfile、容器包装脚本与 Compose 编排文件。 |
| `docs/` | 长期文档库，分为 [`docs/features/`](docs/features/README.md)（功能地图）与 [`docs/design/`](docs/design/README.md)（架构设计）；另含运行时固定路径资产 `docs/prompts/` 与 `docs/agent-api.md`。 |
| `skills/` | 随平台发布的内置工作 Skill（如 `roadmap-decomposition`、`layered-ci-gates`）。 |
| `test/` | 按测试分层组织的全部自动化测试与夹具。 |

## 独立工作区开发

每项改动请在独立的分支与 `git worktree` 中进行，避免修改共享 `main` 工作树：

```sh
git fetch origin main
git worktree add -b feat/<topic> .worktrees/<topic> origin/main
cd .worktrees/<topic>
npm ci
npm ci --prefix runner --omit=dev --ignore-scripts
```

> 说明：完整运行单元测试前需要安装 `runner/` 依赖（`npm ci --prefix runner --omit=dev --ignore-scripts`），否则依赖真实 Pi SDK 的测试集（如 `role-conversation`、`integration-engine`、`integration-merge-intent`）会失败。CI 会设置 `BOT_REQUIRE_PI=1` 强制校验。

## 检查与测试

### 常用检查命令

```sh
# 1. TypeScript 类型检查 + 运行时 JS 语法、Pi 版本一致性与迁移文件名、版本号检查
npm run check

# 2. 构建并运行全部单元与进程内集成测试
npm test

# 3. 校验 Docker Compose 配置
docker compose -f docker/compose.yaml config --quiet
docker compose -f docker/compose.yaml -f docker/compose.build.yaml config --quiet

# 4. 浏览器端到端测试（首次需先安装 Playwright Chromium）
npx playwright install chromium --only-shell
npm run test:e2e
```

常用定向运行方式：

- 运行单个测试文件：`npm test -- test/st/src/channels/channel-setup.test.mjs`
- 调整并行度：`npm test -- --jobs 4` 或 `BOT_TEST_JOBS=4`（默认上限为 `min(CPU 核数, 12)`；E2E 默认上限为 `min(CPU 核数, 4)`，可用 `BOT_E2E_WORKERS` 或 `--workers` 调整）；需要排查纯单测独立进程边界时可传 `BOT_TEST_NO_UT_BATCH=1` 关闭 `test/ut/` 合批。
- 回环测试默认注入 `BOT_GITHUB_PACING_DISABLED=1` 关闭 GitHub 写限速的 1.2s 真实睡眠；需要验证真实 `runner.mjs --stdin` 单次子进程冷启动路径时可传 `BOT_LOCAL_RUNNER_ONESHOT=1`。
- 单个测试集默认最多运行 1800 秒，到点先 `SIGTERM`、10 秒后 `SIGKILL`（连同它拉起及逃逸的进程；Windows 上无进程组，用 `taskkill /T /F` 结束整棵进程树），该集记为失败，其余集照常运行；机器很忙或调试挂住的集时用 `BOT_TEST_SET_TIMEOUT=<秒>` 调整。本机默认仍是 1800 秒；CI 的 `npm test` 把它设为 900 秒，让开跑后 590 秒内启动的集挂住时，能在外层 1500 秒的 `timeout --signal=KILL` 之前被点名。
- 仅运行单个 E2E spec：`npm run test:e2e -- test/e2e/console/console-shell.spec.mjs`（E2E 临时文件自动隔离在 `.tmp/e2e-tmp/` 并在结束后清理）
- 复现 CI 的一片单测可用 `BOT_TEST_SHARD=1/3 npm test`（对应自有 arm64 runner 的 3 片）或 `BOT_TEST_SHARD=1/4 npm test`（对应 fork PR / `CI_ARM64=off` 的 4 片），并把 `BOT_TEST_JOBS` 设为该作业的并行度。片数、并行度与路径分级由 `checks.yml` 的 `plan` 作业调用 `scripts/ci-plan.mjs` 决定。省略 `BOT_TEST_SHARD` 时跑全量。
- 复现 fork PR 的一片 E2E 可用 `BOT_E2E_SHARD=1/2 npm run test:e2e` 或 `BOT_E2E_SHARD=2/2 npm run test:e2e`。不同片在独立工作树运行，避免覆盖构建和浏览器产物。不设置该变量时仍跑全量。
- PostgreSQL：`npm test` 和浏览器 E2E（`test/e2e/global-setup.mjs`）开跑前都用 Docker 起一个临时 PostgreSQL 容器（`launchpad-test-pg-*`，数据放 tmpfs，结束即删），按 `db/migrations/` 为控制面和 manager 并行各建一个模板库，整轮共用；需要数据库的测试用 `test/fixtures/postgres.mjs` 的 `testDatabase(t)` 以 `STRATEGY = FILE_COPY` 从模板克隆独立库，并在超级用户环境下通过私有 `_launchpad_test` 重置函数与 DDL 事件触发器复用已释放的干净库（任一 DDL 或 `schema_migrations` 改动都会 fail-closed 删库重克隆）。已有 PostgreSQL 服务（如 CI 的服务容器）时设置 `BOT_TEST_DATABASE_URL` 指向它（超级用户连接 `postgres` 库），测试只在上面建删自己的模板库；既没有 Docker 也没有这个变量时，只有需要数据库的测试失败并说明原因。构造 `Store` 的测试一律用 `test/fixtures/store.mjs` 的 `await openStore(path, key)`，不直接 `new Store(...)`：每个 `Store` 克隆一个独立库，同一文件路径再次打开回到同一个库（模拟重启），子进程要打开同一个 `Store` 时用 `storeDatabaseUrl(path)` 取库地址。运行时没有 SQLite 副本。旧测试造数可用 `await seed(store, sql, ...参数)`，由测试适配层转换后写入 PostgreSQL。新测试优先直接使用 `store.pg.sql` 的异步查询，尤其是与 HTTP 服务共用主线程的浏览器轮询。需要原子性的多条写入使用异步事务，等待事务完成后再断言。清理夹具先 `await store.closeAsync()`，再移除目录。E2E 用例不传 `t`，库在同一 worker 的下一个用例要库时重置回池或删除（Playwright 的一个 worker 同时只跑一个用例）。单独运行某个测试文件（`node --test <文件>`）时，第一个需要数据库的测试会为本进程起一个 PostgreSQL 容器，进程退出时删除。测试用 `t.mock.timers` 模拟 `setInterval` 时，要在 `Store` 关闭前 `t.mock.timers.reset()`：PostgreSQL 的 LISTEN 连接用真实的 `setInterval` 保活，被模拟的 `clearInterval` 清不掉它，测试进程会一直不退出。
- `npm run check` 包含 `scripts/check-floating-promises.mjs`：`src/` 和 `manager/*.mjs` 里丢弃 Promise 的语句（没有 `await`、`return`，也不是 `void … .catch(…)`）直接报错。postgres.js 的查询在被 `await` 之前根本不会发出，这类遗漏不能留给检视。
- `npm run check` 包含 `scripts/check-migrations.mjs`：按 `src/db/migrate.ts` 的加载规则只读检查 `db/migrations/` 下各目标目录（`control`、`manager`）。`.sql` 文件必须命名为 `NNNN_<lowercase_name>.sql`，同一目录内的四位版本号不能重复，允许空号。两个并行 PR 各自选了同一个编号时，各自的检查都能通过，冲突要到合并队列把两者放进同一棵树时才出现。这时该检查会失败并列出冲突的文件，不必等到所有数据库测试建模板库失败。

### 测试分层与编写约定

全部测试集中在 `test/` 下：

- `test/ut/`：单元测试，目录结构与源码对应；纯前端文案、错误码格式化、分页与轮询状态机应优先放在 `test/ut/static/`（通过 `loadConsole` 在毫秒级完成覆盖）。
- `test/st/`：进程内服务集成测试（启动真实 PostgreSQL 测试库、导入测试另建旧 SQLite 文件作导入源、本地 HTTP 服务与本地夹具）。
- `test/e2e/`：Playwright 浏览器端到端测试（配置见 `test/e2e/playwright.config.mjs`），聚焦**用户视角的完整主流程与真实浏览器布局/交互**，避免重复覆盖已在 `test/ut/static/` 测过的纯文案或错误码矩阵。
- `test/docker/`：真实 Docker 容器与 Compose 系统测试（`npm run test:docker`、`test:agent`、`test:assistant:docker`、`test:deploy:docker`、`test:commands:docker`）。
- `test/live/`：需要真实外部服务或本机 CLI 的实况/探针测试（`*.live.test.mjs`），不包含在 `npm test` 中。
- `test/framework/`：并行测试集发现、分片与回环网络守卫。

编写测试须遵守：

1. **资源隔离**：临时目录与 Store 的文件路径（`openStore(path, key)` 的 `path`，轨迹、Blob 等目录落在它旁边）放在 `mkdtempSync(join(tmpdir(), '<prefix>-'))` 并在 `t.after` 中清理；HTTP 服务一律监听 `127.0.0.1` 随机端口（`listen(0, '127.0.0.1')`）；使用本机 runner 工作区时用 `randomWorkspaceId()` 生成唯一 ID。
2. **禁止访问外网**：`npm test` 经 `test/framework/test-network-guard.mjs` 阻止任何非回环网络连接；涉及真实外网的测试只能放进 `test/live/`。
3. **测试纳入 CI**：新增测试必须能被 `test/framework/test-sets.mjs` 或 `test/e2e/playwright.config.mjs` 自动发现；`npm run check` 会对 `manager/`、`runner/`、`static/`、`test/` 等目录的 JS/MJS 做语法检查。
   - 用墙钟耗时断言性能预算，且已证实同一分片内其他集会干扰计时时，在文件头写明 `// test-set-exclusive: <原因>`。该集会在所属分片内单独跑完，再启动普通测试集。普通慢测试仍并行执行。
4. **保持 E2E 精简高效与架构不腐化**（完整设计原则见 [`docs/design/testing-architecture.md`](docs/design/testing-architecture.md)）：
   - 优先按业务主题归并回归用例并复用夹具，避免“一 Issue 一文件”式的单用例微 E2E 碎片化；与 `test/ut/static/` 重复的纯文案/错误码矩阵留在 UT。
   - 不在长期提交的 E2E 用例中保留无断言的 `page.screenshot(...)` 验收截图或 `evidence.json` 写盘（PR 贴图应在独立验证时采集并按规范附在 PR 描述或评论中）。
   - 轮询与定时等待优先使用 Playwright `page.clock` 推进虚拟时钟、接口响应等待（`waitForResponse`）、`expect.poll` 或 `test/e2e/helpers/settle.mjs` 的 `nextFrames(page)`，禁止在 `test/e2e/` 新增 `page.waitForTimeout(...)`；批量造数优先使用 PostgreSQL 多行写入或异步事务而非大循环串行 HTTP 请求；多后端组合测试使用覆盖矩阵而非无收益的完整笛卡尔积。
   - 新增或大幅改动重型 UT/ST 测试集导致 CI 分片失衡时，用 `node test/framework/unit-shards.mjs weights` 从近期完整 CI `unit-balance.json` 刷新 `test/framework/test-set-weights.json`。
   - 临时日志、失败 trace 等产物一律写入被 git 忽略的 `.tmp/`，禁止提交进仓库。

### 其他常用开发约束

- **spawn 必带 `windowsHide`**：任何 `child_process` 调用点只要选项含 `detached: true`，就必须同时传 `windowsHide: true`（`test/ut/framework/spawn-windows-hide.test.mjs` 对全仓静态扫描强制）。Windows 上 `detached` 进程没有控制台——且实测 `DETACHED_PROCESS` 会压制 `windowsHide`——它派生的每个控制台子进程都会新建一个可见终端窗口（2026-12 的"弹窗洪水"事故根因）；`windowsHide` 在 POSIX 上被忽略，无跨平台副作用。需要进程树整体不弹窗的场景（如测试集运行器的 `node --test` 子进程）在 Windows 上放弃 `detached`、只用 `windowsHide`，由子孙进程继承其隐藏控制台。

- **新增静态资源**：新增 `static/` 下的脚本或样式时，必须同步更新 `static/index.html` 与 `src/server.ts` 中的静态资源白名单。
- **新增飞书权限**：只在 `src/channels/feishu.ts` 的 `FEISHU_SCOPES` 新增条目，并同步更新 [`docs/features/assistants-and-channels.md`](docs/features/assistants-and-channels.md) 中的权限表（`test/st/src/channels/channel-setup.test.mjs` 会校验两者严格一致）。
- **不再新增 `.bot/` 配置**：仓库级行为调整统一由控制台项目配置（Manager 提示词、角色配置、项目设置、机器配置）承载，仓库内仅支持 `.agents/skills/` 协作 Skill。
- **Docker 镜像依赖**：新增跨目录引用或运行时静态资源时，同步检查 `docker/*.Dockerfile` 的 `COPY` 清单。
- **界面改动三端真实截图与视觉自查**：凡涉及用户可见界面修改（含控制台 `static/`、公开看板 `public-board/` 及页面结构、样式、文案、交互状态或组件显隐的增删改），PR 描述或评论中必须附上**真实浏览器渲染的完整视口截图**（严禁提交进代码分支历史、禁止用静态 HTML/组件壳子造假或复用过期截图；见下文「文档维护规范」的仓库卫生要求），同时覆盖**大屏桌面（如 `1920×1080`）、笔记本屏幕（如 `1440×900` 或 `1366×768`）与手机端（如 `390×844`）**三档屏幕尺寸，以及受影响的页面、关键交互状态（如展开菜单/弹窗/抽屉）与权限视图；后续提交再次调整界面时须同步更新截图。提交前必须对实际截图完成**视觉自查**：① 无排版错误、文字/控件重叠、截断、竖排塌缩、遮挡、错位、非预期横向溢出或布局混乱；② 与平台既有视觉风格及 `static/shell.css` 设计令牌保持一致，层次分明、美观协调；③ 使用方便、交互直观，用户**直接通过界面就能一眼看懂每一个部分的作用**，易于理解和使用。

## 文档维护规范

本仓库文档在 `docs/` 下严格按 **两个维度** 组织，并要求长期按此维度同步更新：

- **[`docs/features/`](docs/features/README.md)**：功能地图、特性说明与使用说明（用户视角）。改动用户可见行为、页面交互、配置项或权限时同步更新。
- **[`docs/design/`](docs/design/README.md)**：模块架构与主要设计（研发视角）。改动模块划分、核心协议、存储结构或安全边界时同步更新。

仓库卫生要求：

- 仓库只收录产品代码、长期测试和稳定文档。
- 单次改动的验收报告、前后对比截图、一次性取证脚本一律**不要提交进代码分支**，改放 PR 描述或评论中。
- `docs/images/` 中只保留被稳定文档引用的当前界面截图；界面变动时同步更新或清理。

## CI 与合入流程

- `main` 分支仅允许经 Pull Request 通过 **rebase + Merge Queue** 合入，禁止强推。
- PR 与合并队列必须通过 [`.github/workflows/checks.yml`](.github/workflows/checks.yml) 的全部必需检查：`unit`（`npm run check`、Compose 配置校验、分片并行的 `npm test`）与 `e2e`（`npm run test:e2e`）。`plan` 作业通过 `scripts/ci-plan.mjs` 执行**安全 fail-closed 路径分级**：
  - **纯静态文档/模板改动**（仅命中严格正向白名单，如未受单测强校验的 `docs/features/**/*.md`、`docs/images/**`、`docs/README.md`、`AGENTS.md`、`CONTRIBUTING.md`、`README*.md`、`.github/pull_request_template.md`、`.github/ISSUE_TEMPLATE/**`）：仅执行 `static checks`，跳过 ARM64 的 `unit-shards` 与 `e2e-shards`，在 `plan` 与 `static checks` 均通过后放行 `unit`/`e2e` 必需检查。
  - **高置信度非浏览器改动**（仅命中 `docs/design/**/*.md`、`test/ut/`、`test/st/`、`test/docker/`、`test/live/`、`relay/`、`docs/agent-api.md`、`agent-skill/`、`.agents/` 与受单测强校验的 `docs/features/assistants-and-channels.md`、`docs/features/deployment-and-operations.md` 及静态文档白名单）：完整执行 `static checks` + 全量 `unit-shards`，跳过 `e2e-shards`。
  - **其余所有改动、运行时固定资产**（含 `docs/prompts/**`、`skills/**`、工作流与依赖锁文件、`test/framework/`、`test/fixtures/`、`test/e2e/`）、超过 200 个文件的变更、diff 缺失/异常以及 Nightly（`workflow_call`）一律 fail-closed 执行完整 `unit` + `e2e`。
- 本仓库分支的 PR 和合并队列在组织自有的 arm64 runner `ubuntu-2604-arm64` 上执行测试，采用 **3 片 `unit` + 2 片 `e2e`（每次全量门禁 5 个 Pod）** 以适配 10 Pod 并发上限并允许两轮全量门禁无排队并行；PR/合并队列先由 `build` 作业在 x64 runner 上编译一次 `dist/` 与公开看板前端并通过带 SHA 校验清单的预编译产物复用给各分片（下载步骤开启 `continue-on-error: true`，由 `scripts/build.mjs` 验签，产物过期、缺失或失配时自动清理残留并 fail-closed 本地重编），同时在预装 Chromium 镜像就绪时跳过 `apt` 重查，未预装时走按 `runner.os` + `runner.arch` 隔离的 Playwright 缓存（仅可信 `main` Nightly 写入）。来自 fork 的 PR（4 片 `unit` + 2 片 `e2e`）和 Nightly（2 片 `unit` + 1 片 `e2e`）在 GitHub 的 amd64 runner 上跑，所以发布镜像用的架构每天仍有一次全量测试。自有 runner 不可用时，把仓库变量 `CI_ARM64` 设为 `off`，之后触发的检查都改用 GitHub 的 runner，恢复后删除该变量。已经在排队的作业不会自动转移，需要取消后重跑。PR、合并队列和合入 `main` 都不构建 Docker 镜像。
- [`.github/workflows/nightly.yml`](.github/workflows/nightly.yml) 每天北京时间 0 点运行（也可在 Actions 页手动运行），复用 `checks.yml`，执行 [`.github/workflows/codeql.yml`](.github/workflows/codeql.yml) 代码扫描，并由 [`.github/workflows/images.yml`](.github/workflows/images.yml) 构建四个 Docker 镜像、对项目电脑基础镜像做 Chromium/虚拟桌面冒烟测试：
  - 在 `main` 上运行（定时或手动）时发布该提交的 `sha-<12 位提交>` 镜像，四个镜像都发布成功后把 `latest` 移到该提交；冒烟不通过的项目电脑镜像不发布，`latest` 也不移动。
  - 在其他分支手动运行只构建、不发布。镜像问题要到合入后的 Nightly 才会在 CI 暴露，因此改动 `docker/` 或镜像内容时，合入前请在本地叠加 `docker/compose.build.yaml` 构建验证，或在该分支手动运行 Nightly。
- [`.github/workflows/mirror.yml`](.github/workflows/mirror.yml) 把构建、测试和部署用到的第三方镜像（Docker Hub 上的基础镜像、PostgreSQL、crawl4ai、SearXNG、BuildKit）按固定 digest 原样复制到 `ghcr.io/thinkflowlab/mirror/<名称>:<上游标签>`，digest 与上游一致。它只在 `main` 上复制，触发时机有三种：修改该文件的提交合入 `main` 时、在 Actions 页手动运行时、每次 Nightly 运行时。已有固定 digest 的镜像直接跳过，所以只有新增或更换固定版本时才会访问上游仓库。Dockerfile（`ARG *_IMAGE`）、Compose、`images.yml` 的 BuildKit 和 `test/framework/images.mjs` 都按 `<镜像仓库引用>@<digest>` 引用这些镜像，`test/ut/workflows/mirror-images.test.mjs` 校验它们与 `mirror.yml` 一致，且没有其他第三方来源。升级某个镜像时，在 `mirror.yml` 加上新标签及其 digest，同时修改引用处。合入后先运行一次 Mirror，Nightly 也会先复制再构建。PR 和合并队列的单测会直接拉取 `test/framework/images.mjs` 里的 PostgreSQL，所以升级 PostgreSQL 要分两步：先合入只在 `mirror.yml` 新增标签的 PR，复制完成后再改引用处，并删掉旧条目。
- 请保持分支提交历史线性整洁，避免混入 merge commit 或与当前 PR 无关的改动。
- 入队前检查、保持提交历史 rebase 安全以及 `invalid_merge_commit` 出队排查，见 [`.agents/skills/merge-queue/SKILL.md`](.agents/skills/merge-queue/SKILL.md)。

## 参考文档

- [文档总入口（`docs/README.md`）](docs/README.md)
- [功能地图入口（`docs/features/README.md`）](docs/features/README.md)
- [架构与设计入口（`docs/design/README.md`）](docs/design/README.md)
- [AI 编码助手指引（`AGENTS.md`）](AGENTS.md)
- [部署与发布运维（`docs/features/deployment-and-operations.md`）](docs/features/deployment-and-operations.md)
- [控制台前端与管理 API（`docs/design/console-and-api.md`）](docs/design/console-and-api.md)
