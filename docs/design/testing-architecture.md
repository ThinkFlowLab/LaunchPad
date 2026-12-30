# 测试分层、并行分片与防腐化设计

本文档定义 launchpad 自动化测试体系的分层职责、并行执行与 CI 分片机制，以及长期防止测试架构腐化的核心设计不变量。命令入口与本地开发步骤见 [`CONTRIBUTING.md`](../../CONTRIBUTING.md)。

## 测试分层与职责边界

全部自动化测试集中在 `test/` 下，各层职责互斥互补，**每一类缺陷优先落到能可靠捕获它的最轻层级**：

| 层级与目录 | 执行器 | 适用范围 | 不应放入的内容 |
| --- | --- | --- | --- |
| **UT (`test/ut/`)** | `node --test`（`test-sets.mjs`） | 纯函数、算法、状态机、协议解析、安全边界单测；前端文案/词典/错误格式化/分页/轮询退避状态机（在 `test/ut/static/` 通过 `loadConsole` 毫秒级验证）；跨文件架构红线守卫（如设计令牌、原始错误文案清扫）。 | 需要真实多模块 PostgreSQL 协同或真实浏览器布局引擎才能验证的逻辑。 |
| **ST (`test/st/`)** | `node --test`（`test-sets.mjs`） | 进程内控制面集成测试：真实 PostgreSQL + 本地 HTTP API + 本地假 GitHub/模型/飞书夹具 + 多 Harness 协议（Pi / Claude Code / Codex / ACP，以及只在测试进程注册的脚本化驱动 `scripted`）、权限边界、恢复与状态机。 | 真实外网访问、真实 Docker 镜像操作；与前端渲染强绑定的交互。 |
| **E2E (`test/e2e/`)** | Playwright Chromium | **用户视角的完整端到端主流程**（真实导航、登录/登出/会话切换、跨页流转、表单提交与持久化回显）以及**依赖真实浏览器渲染引擎的布局与可访问性验证**（多视口溢出、表格折叠、`elementFromPoint` 遮挡、焦点迁移、实时区语义）。 | 已在 `test/ut/static/` 覆盖的纯文案/错误码/时间格式矩阵；为单个微回归新开独立文件重复走一遍后端与登录冷启动。 |
| **Docker (`test/docker/`)** | 独立脚本（`npm run test:*:docker`） | 真实容器隔离、只读根文件系统、降权用户、预装软件、部署与恢复验收。 | 不并入日常 `npm test` 单元测试池。 |
| **Live (`test/live/`)** | 独立 `node --test` | 真实外部服务（GitHub、飞书、外部模型）或本机 CLI 实况探针（`*.live.test.mjs`）。 | 禁止进入默认并行池。 |
| **Framework (`test/framework/`)** | 基础设施 | 测试集发现（`test-plan.mjs`）、并发调度（`test-sets.mjs`）、回环网络守卫（`test-network-guard.mjs`）、分片汇总与权重计算（`unit-shards.mjs`）。 | 业务断言。 |

进程内用假模型驱动角色与任务机制的 ST 用例，把项目角色配置为只在测试进程注册的脚本化驱动 `scripted`（`test/fixtures/scripted-driver.mjs`，由 `scripted-roles.mjs` 写入角色配置）。它自带模型与工具往返，不经过控制面的 Native 工具循环：角色运行在进程内保存带检查点的对话（已删除的 `process` 驱动的循环，#1338）；服务助手的一轮与 Pi 相同。管理助手和群聊助手的夹具（`management-fixture`、`channel-fixture`、`onboarding-fixture`）也让服务助手使用它。它和 Pi 一样声明 `steered_turns`，在进程内按 Pi 的服务回合协议运行：工具经 harness 工具分发器执行，回合中的新消息在工具批次之间并入，回答流式输出，来源被编辑后重启，`stay_silent` 结束安静的轮次。会话工作区由夹具借给它一个空工作区。真实 Pi 会话由 `service-turn-pi`、`pi-service-assistants` 覆盖。生产进程不注册它；它以不列出（`listed: false`）的方式注册，所以即使在长期存活的测试进程（如 Playwright worker）里，角色编辑器和 Agent 后端列表也不会出现它。

## 并行执行、资源隔离与 CI 分片

### 1. UT / ST 测试集并行模型

- **集内串行、集间并行与默认并发封顶**：默认每个 `test/ut/**/*.test.mjs` 与 `test/st/**/*.test.mjs` 文件自成一个测试集，各自运行在独立的 `node --test --test-concurrency=1` 子进程中；确需共享状态的多文件通过文件头 `// test-set: <name> <reason>` 合并为同一集。`test-sets.mjs` 默认并行度封顶为 `Math.min(availableParallelism(), 12)`（CI 按 `plan` 作业的输出显式设置 `BOT_TEST_JOBS`，本地亦可通过 `--jobs` / `BOT_TEST_JOBS` 覆盖），且在无本地 `.tmp/test-set-durations.json`、未传 `--shard` 时依然优先按 `test-set-weights.json` 从重到轻调度，避免多核测试机并发雪崩或重集落到队尾拉长墙钟。
- **墙钟基准隔离**。交付概览的 P95 包含等待 CPU 和数据库的时间。为避免同一运行器上的其他测试集影响计时，文件头可用 `// test-set-exclusive: <原因>` 标记整个集。分片完成后，运行器先用首个工作槽逐个执行这些集，再按原并发度调度其余集。独占集不参与纯单测合批，沿用相同的超时、清理和报告机制。独占集失败时其余集继续执行，汇总检查仍判失败。
- **PostgreSQL 模板无 WAL 写放大克隆与库池复用**：`test/framework/postgres.mjs` 为每次测试运行启动独立 tmpfs 容器（或复用外部 `BOT_TEST_DATABASE_URL`）并并行构建 `control`/`manager` 模板库，所有克隆使用 `STRATEGY = FILE_COPY` 消除 PostgreSQL 默认 `WAL_LOG` 写放大；在超级用户环境下，模板库内置零表的私有 `_launchpad_test` schema（含 `ddl_command_end` 事件触发器、`_launchpad_test.reset()` 与 `_launchpad_test.clear_stats()`，`BOT_TEST_DATABASE_POOL=1`），使 worker 槽位与测试进程能够以毫秒级表清空 + 序列重置 + 迁移种子行恢复 + 仅对跨页、生成过规划器统计或存在膨胀索引的表执行 `VACUUM`、清理 `pg_statistic`/规划器统计与按需压缩膨胀索引的方式复用已克隆库，且一旦发生任意 DDL 或 `schema_migrations` 变更即 fail-closed 退回 `DROP DATABASE` 与重新克隆，保证跨测试数据、物理页序、规划器统计与模式隔离零回归；未触达 PostgreSQL 的测试集通过标记文件完全跳过库清理查询。文件结束时，先等所有测试 Store 完成释放（包括同步 `close()` 已启动的异步回收），再关闭管理连接和重置连接，避免回收过程重新打开连接并拖延进程退出。
- **无副作用纯 `test/ut/` 合批执行**：对 `test/ut/` 下不触达 PostgreSQL、不修改进程/环境/原型/全局状态、不拉起子进程且无显式 `test-set` 归组的单文件纯单测，`test-sets.mjs` 通过 `test/framework/ut-batch-runner.mjs` 按批（每批最多 16 个文件）复用单个 Node 进程顺序执行，消除百余次进程冷启动与模块加载开销；同时保持逐集 TAP 统计、耗时、`test-network-guard.mjs` 越界连接归因及 `BOT_TEST_REPORT` / `unit-shards.mjs` 契约完全一致，遇进程崩溃、汇总不一致或未归因异常时自动回退为逐集独立运行（可设 `BOT_TEST_NO_UT_BATCH=1` 关闭合批）。
- **进程级资源隔离与逃逸进程清理**：`test-sets.mjs` 为每个测试集分配独立 `.tmp/tests-*/<set>/` 下的 `TMPDIR` 与 `HOME`，清掉 `XDG_*` 与 `TMP`/`TEMP` 环境变量，并在集结束、超时或收到中止信号时按进程组及环境变量（携带该集 `TMPDIR`/`HOME` 的 `PPID=1` 逃逸子进程）回收整棵进程树。用例内部遵循：临时目录用 `mkdtempSync(join(tmpdir(), '<prefix>-'))` 并在 `t.after` 清理、HTTP 监听 `127.0.0.1` 随机端口 `listen(0)`、宿主机 runner 工作区使用 `randomWorkspaceId()`。
- **回环测试默认关闭真实限速硬睡**：生产环境由 `src/github/pacer.ts` 强制 GitHub 写操作间隔（默认 1.2s）与滑窗限流；测试集运行器（`test-sets.mjs`）与 Playwright E2E 启动器默认注入 `BOT_GITHUB_PACING_DISABLED=1`，令回环假 GitHub 不再执行真实墙钟睡眠，同时保留 `github-pacer`、`review-pacing-and-throttling` 等专项测试显式注入时钟与窗口配置验证生产限流行为。
- **常驻本地 Runner 复用与单次协议边界**：`LocalManager` 与 `createDirectLocalRunner` 通过 `LocalRunnerWorker`（`src/projects/local-runner-worker.ts`）按工作区复用剥离了控制面凭据环境的常驻 `runner/runner.mjs --loop` 子进程，消除高频本地命令/工具调用的进程冷启动开销，空闲后自动退出并在 `close()`/`recover()` 清理；单次 `runner/runner.mjs --stdin` 冷启动边界通过 `{ oneshot: true }` / `BOT_LOCAL_RUNNER_ONESHOT=1` 及 `test/ut/runner/local-runner-worker.test.mjs` 持续覆盖。
- **集级墙钟上限**：`test-sets.mjs` 给每个集一个墙钟上限（`BOT_TEST_SET_TIMEOUT`，默认 1800 秒，高于 CI 与繁忙本机上最慢的健康集），到点对该集进程树先发 `SIGTERM`、宽限 10 秒后 `SIGKILL`，记为失败并继续其余集；运行器收到 `SIGINT`/`SIGTERM` 时同样结束整棵进程树。CI 的 `npm test` 步骤外层还有 `timeout --signal=KILL 1500`，默认 1800 秒会被它抢先，所以 `checks.yml` 在该步骤把 `BOT_TEST_SET_TIMEOUT` 设为 900 秒（原巨型串行 ST 集拆分并接入常驻本地 Runner 后，最慢健康单集已压低至约 130 秒量级）；本机默认仍是 1800 秒。上限从每个集自己启动时起算，所以开跑后 590 秒内启动的集挂住时，失败行会在整步被杀之前打出来；更晚启动的集仍会先撞上外层 `SIGKILL`。上限加在整集进程上而不用 Node 的 `--test-timeout`：后者传给 `node --test` 时按整个文件计时，会截断用例各自写了更长 `timeout`、但合计更久的文件。
- **回环外网络硬拦截**：`test-network-guard.mjs` 通过 `NODE_OPTIONS=--import=...` 注入每个测试集子进程，拦截任何回环外 TCP 连接并记入集日志，即便被测代码吞掉错误也会判该集失败。
- **真实 Pi SDK 一致性**：CI 预先安装 `runner/` 依赖并传 `BOT_REQUIRE_PI=1` 强制零 `skip`；本地全量复现 CI 用例集合时须先执行 `npm ci --prefix runner --omit=dev --ignore-scripts` 并携带 `BOT_REQUIRE_PI=1`。

### 2. CI 分片、路径分级快路径与构建/缓存复用

- `.github/workflows/checks.yml` 的 `plan` 作业调用 `scripts/ci-plan.mjs` 决定测试在哪里跑、分几片、每片多少路，以及是否命中安全路径分级快路径，其余作业只读它的输出：
  - **严格正向白名单 + Fail-Closed**：`workflow_call`（Nightly）及非门禁事件永远全量运行（amd64、UT/ST 2 片每片 4 路、E2E 不分片）；`pull_request`（基于 `fetch-depth: 2` 合成合并提交的 `HEAD^1..HEAD`，`--no-renames` 同时保留重命名前后路径防绕过）与 `merge_group`（按需浅拉 `merge_group.base_sha` 对比 `HEAD`）在无法可靠取 diff、空 diff 或变更超 200 文件时一律 fail-closed 跑全量。仅全部变更命中静态文档/模板白名单（未受单测强校验的 `docs/features/**/*.md`、`docs/images/**`、`docs/README.md`、`AGENTS.md`、`CONTRIBUTING.md`、`README*.md` 与 PR/Issue 模板）时进入 `docs-only`（只跑 `static`，`unit`/`e2e` 在校验 `plan == success`、`static == success` 且对应分片 `skipped` 后放行）；仅命中无浏览器依赖白名单（`docs/design/**/*.md`、`test/ut/`、`test/st/`、`test/docker/`、`test/live/`、`relay/`、`docs/agent-api.md`、`agent-skill/`、`.agents/` 与受单测强校验的 `docs/features/assistants-and-channels.md`、`docs/features/deployment-and-operations.md`）时进入 `no-e2e`（完整执行 `unit-shards`，跳过 `e2e-shards`）；运行时固定提示词（`docs/prompts/**`）、内置技能（`skills/**`）、工作流、依赖锁文件与测试框架/夹具永远跑全量。`test/ut/workflows/checks-plan.test.mjs` 内置不依赖读取 helper 写法的静态自守卫，扫描全仓源码与测试中对白名单 `docs/` 路径的任何字面量引用及 `test/e2e/` 导入，阻止白名单随后续开发漂移。
  - **单次 x64 预编译复用（`build` + `scripts/build.mjs`）**：PR 与合并队列门禁需要跑测试分片时（`run-build=true`），由 `build` 作业在快速 x64 `ubuntu-latest` 上执行一次 `npm run build` 并写入含 `GITHUB_SHA` 与关键产物 SHA-256 及文件数的 `.tmp/ci-build-manifest.json`，以 `zz-ci-build` 产物下发到各测试分片（在 `bare-runner` 切权之前解压，且下载步骤配置 `continue-on-error: true`）；分片运行 `npm test` / `npm run test:e2e` 时由 `scripts/build.mjs --if-needed` 验签复用，消除每个 arm64 Pod 重复运行单线程 `tsc` + `vite build` 约 105 秒的冷开销，并在 TS 编译报错时提前失败不占用任何 arm64 Pod。即使产物超 1 天保留期或下载失败/残缺，也会自动清理残余输出并 fail-closed 回退为本地完整编译；Nightly 设 `run-build=false` 保持原有产物集合不变。
  - **按集群容量收敛 ARM64 分片**：本仓库分支的 PR 和合并队列使用自有 `ubuntu-2604-arm64`（每 Pod 16 核 64 GB，集群并发上限 10 Pod），全量门禁采用 **UT/ST 3 片（每片 16 路）+ E2E 2 片（每片 12 worker）= 5 Pod**，让两轮全量门禁（如 1 个 PR + 1 个 `merge_group`）恰好无排队并行；来自 fork 的 PR 与 `CI_ARM64=off` 回退到 GitHub amd64 runner，保持 UT/ST 4 片（每片 4 路）+ E2E 2 片（每片 4 worker）。`npm run check` 和 Compose 校验与架构无关，由 `static` 作业在 GitHub runner 上执行一次。`static`、`build` 或任一片失败都会阻止合入。分片基于仓内签入的 `test/framework/test-set-weights.json` 做确定性贪心负载均衡（本地 `.tmp/test-set-durations.json` 只影响启动顺序，绝不改变分片成员）。
- **自有 arm64 runner 与缓存边界**：`ubuntu-2604-arm64` 运行一次性 Pod，镜像是 Ubuntu 26.04，自带 Node.js、Go、Python、sudo 以及预装的 Playwright Chromium 与字体，但没有 Docker 和普通用户。`.github/actions/bare-runner` 负责补齐：新建普通用户 `ci` 执行测试（root 不受文件权限限制，权限类用例会跳过断言），配置国内 npm 镜像并关闭 `audit`/`fund`/`update-notifier`（若镜像预置 `/opt/ci-cache/npm` 则同步复用），并用 `test/framework/postgres-without-docker.mjs` 从 `/opt/ci-cache` 或镜像源按 digest 校验后在 chroot 里启动 PostgreSQL。`e2e-shards` 先按 `playwright-core/browsers.json` 与当前架构校验预装无头浏览器、`ldd` 共享库与中文字体是否就绪——命中镜像预装时直接跳过 `actions/cache` 与 `apt-get`；未预装时（含 amd64 GitHub runner 或 Playwright 版本超前于镜像时）使用按 `runner.os` + `runner.arch` 隔离的 Playwright Actions 缓存，恢复/安装后在 `self-hosted` 上统一放开 `/opt/ms-playwright` 可读可执行权限并动态执行 `ldd` 检查，缓存写入仍严格限定在 `refs/heads/main` 的可信 Nightly 运行以防跨 PR 投毒。
- 仅分到 `ssh-relay-binary` 的 amd64 runner 恢复 Go 编译缓存 `.tmp/go-relay-build`。缓存按系统、架构、Go 版本与 relay 源码区分，仅由 main 的 Nightly 写入。测试仍用 `go test -count=1`，每次重新构建、启动真实二进制，状态目录和端口独立。
- 汇总作业 `unit` 在 `run-unit=true` 时运行 `node test/framework/unit-shards.mjs merge .tmp/unit-shards`，按 `plan` 作业给出的片数和并行度，强校验所有片在同一 `planHash`/`corpusHash`/`revision` 下互斥、全覆盖、零失败、零取消；`run-unit=false` 时显式校验 `plan`、`static` 成功且 `unit-shards` 为 `skipped`。
- E2E 由 `test/e2e/playwright.config.mjs` 按 spec 文件级并行（文件内串行、文件间共享本机 worker 池，默认并行度封顶 `Math.min(availableParallelism(), 4)`，支持 `--workers` / `BOT_E2E_WORKERS` 覆盖），并将单次运行的 `TMPDIR`/`TMP`/`TEMP` 隔离在 `.tmp/e2e-tmp/` 下，由 `test/e2e/global-teardown.mjs` 结束时回收，避免向宿主机 `/tmp` 泄漏临时目录。
- Nightly 单机执行全量 E2E。门禁在 `run-e2e=true` 时于两台 runner 上按 Playwright 原生 `shard` 分摊 spec，文件内顺序保持不变，第一片还用不分片的 `--list` 收集全量用例 ID。必需检查 `e2e` 要求 `plan` 成功，并在 `run-e2e=true` 时要求矩阵作业成功且两片 ID 互斥、并集等于清单、每个用例实际通过一次；在 `run-e2e=false` 时要求 `static` 成功且 `e2e-shards` 为 `skipped`。重跑只接受同一次运行且提交相同的各片最新报告，沿用的片保留原始 attempt。Nightly 保留 `e2e-junit` 指标。

## 防止测试架构腐化的五条设计红线

快速迭代下，测试套件容易因“逐 Issue 叠加微文件”“顺手保留调试截图”“在重型层级重复覆盖轻逻辑”而迅速膨胀并拖慢门禁。所有新增与评审均须守住以下五条红线：

### 1. 分层归属不越位，E2E 不与 UT 重复
- **先问能否在 UT 测完**：纯前端文案、国际化词典、错误码映射、时间格式化、分页边界计算与轮询退避状态机，优先放在 `test/ut/static/`（`loadConsole` 单测耗时通常在数十毫秒级）。
- **E2E 只承担浏览器不可替代的价值**：聚焦用户视角完整主链路、真实后端接口联动、鉴权跳转、真实浏览器网络/焦点行为及多视口布局检验；当 `test/ut/static/` 已覆盖完整分支矩阵时，E2E 至多在对应主题 spec 中保留 1 条端到端冒烟流，禁止再把全部错误码或文案分支逐条在 Playwright 中起独立后端重复验证。

### 2. 按业务主题内聚，杜绝“一 Issue 一文件”碎片化
- 新增回归测试优先并入对应页面或模块的既有主题 spec，复用夹具与登录会话；不要为单个细微缺陷新建只有 1 个用例的独立 E2E 文件，避免让大量微文件反复支付 worker 调度、PostgreSQL 建库与页面登录的固定冷启动开销。
- 同理，极小的纯静态校验（如检查同一 Dockerfile 预装包）应归并到同主题 UT 文件，避免为两行正则单起一个独立 Node 测试进程。

### 3. 长期测试严禁残留一次性验收副产物
- **禁止提交无断言的 `page.screenshot(...)` 与 `.tmp/.../evidence.json` 写盘**：PR 评审所需的界面前后对比图属于一次性验证证据，应按仓库卫生规则在本地验证阶段采集并附在 PR 描述/评论（或独立资产分支），绝不能写死进长期 CI 用例中，否则每次门禁都会白白执行数百次无意义的全页渲染与磁盘写入。
- 仅在测试确实对视觉输出或下载产物做程序化断言时，才允许写入测试自有临时目录并在结束时清理。

### 4. 主动规避四类慢测试反模式
- **固定时长 `waitForTimeout` 死等**：禁止在 `test/e2e/` 中使用 `page.waitForTimeout(...)`。轮询间隔、退避重试与超时提示应使用 Playwright `page.clock.install()` + `page.clock.runFor(...)`（配合 `waitForResponse` 等显式事件同步，防止异步竞态）或在 `test/ut/static/` 用受控时钟验证；视口缩放、滚动或重绘等待使用 `test/e2e/helpers/settle.mjs` 的 `nextFrames(page)` 配合 `expect.poll(...)` 同步真实渲染帧与目标断言。
- **大循环串行 HTTP 造数**：需要数十/上百条前置数据时（如跨页分页、超出目录首屏上限），通过单次 `store.pg.transaction(...)` 异步事务批量写入 PostgreSQL，而非在 `for` 循环中串行发上百次 HTTP 请求与 fsync。
- **无收益的后端 × 入口完整笛卡尔积**：多 Harness 后端（`pi`、Codex、Claude Code 等）与多业务入口组合测试时，采用覆盖矩阵——所有业务入口都在轻量的脚本化驱动（`test/fixtures/scripted-driver.mjs`）上验证接线与契约，重型后端（尤其需冷启动真实 SDK 的 `pi`）只覆盖有差异的代表性入口（如单角色与团队委派各一），不盲目铺满全乘积。
- **与行为测试重复的易碎源码正则**：跨文件架构红线守卫（如禁止直接插值 `err.message`、设计令牌单源声明、工作流超时上限）属于高价值静态检查；但针对单文件局部实现细节（具体变量名、三元表达式写法）的正则断言若已有同文件真实 DOM/行为测试覆盖，应直接移除，避免重构即误报。

### 5. 定期保鲜 CI 分片权重
- `test/framework/test-set-weights.json` 只对已登记集生效；未登记的新增测试集会按文件字节数线性估算权重，若新增多个重型 ST 集（尤其是真实 Pi / 多模态 / 大型集成测试），极易被集中分到同一分片造成同机型持续失衡。
- 当新增或大幅调整重型测试集，或巡检发现大量未计权集引发同机型分片持续失衡时，使用至少 3 次不同运行、相同分片计划的完整 `unit-balance.json` 执行 `node test/framework/unit-shards.mjs weights <b1> <b2> <b3> [...]` 生成候选权重。片数或并行度不同的报告分开采样。核对机器差异、慢集与源码变化后，更新 `test/framework/test-set-weights.json`，并对比两轮门禁耗时和 runner 总用时。
