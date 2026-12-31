# 部署、升级与运维

本文面向部署和运维 launchpad 的管理员，涵盖 Docker Compose 上手部署、源码构建、版本发布与生产自动部署、常用环境变量、备份恢复、存储与工具卷运维及故障排查。服务拓扑与隔离设计见 [系统总体架构与安全边界](../design/architecture.md)。

## 1. 准备与快速启动

### 前置条件

- **Docker Engine** 与 **Docker Compose v2**（使用助手电脑 HOME 卷 subpath 挂载需要 Docker Engine API 1.45+）
- 一个用于创建和安装 GitHub App 的 GitHub 组织或账号
- 一个公网 HTTPS 域名（控制台、登录、回调与 Webhook 共用唯一入口），支持自建 HTTPS 反向代理或内置 Cloudflare Tunnel
- 至少一个兼容 Chat Completions 的模型端点与 API Key

### 启动已发布镜像（推荐）

无需克隆仓库，直接下载 [`docker/compose.yaml`](../../docker/compose.yaml) 启动：

```sh
mkdir department-bot && cd department-bot
curl -fsSLO https://raw.githubusercontent.com/agent-CI-Infra/bot/main/docker/compose.yaml
docker compose up -d
```

启动后访问 `http://127.0.0.1:8791/`（远程服务器先执行 `ssh -L 8791:127.0.0.1:8791 <服务器>`）创建首位超级管理员，并按 [系统初始化](onboarding-and-access.md#2-系统初始化仅超级管理员) 完成七步配置。

### 从源码构建

如需验证未发布改动或无法拉取 GHCR 镜像，在仓库根目录叠加 [`docker/compose.build.yaml`](../../docker/compose.build.yaml)：

```sh
# 独立运行（以 docker/ 为 Compose 项目目录）
docker compose -f docker/compose.yaml -f docker/compose.build.yaml up -d --build

# 沿用仓库根目录为项目目录与 .env 基准
BOT_BUILD_CONTEXT=. docker compose --project-directory . -f docker/compose.yaml -f docker/compose.build.yaml up -d --build
```

四个核心镜像与对应服务：

| 镜像 | 用途 | Compose 服务 |
| --- | --- | --- |
| `ghcr.io/thinkflowlab/bot-control-plane` | 控制面、密钥初始化、入口网关与预编译 5 平台 `bot-ssh-relay` 二进制分发 | `bot`、`key-init`、`db-init`、`webhook` |
| `ghcr.io/thinkflowlab/bot-computer-manager` | 管理动态项目电脑与助手电脑（唯一挂载本地 Docker socket；亦作为远端计算节点 `node-agent` 镜像） | `manager` / `node-agent` |
| `ghcr.io/thinkflowlab/bot-project-computer` | 项目电脑与助手电脑批准基础镜像（预装 OpenSSH 客户端、rsync、开发工具链、Chromium 与 X11 虚拟桌面） | `project-image` |
| `ghcr.io/thinkflowlab/bot-cloudflare-tunnel` | 可选 Cloudflare Tunnel 连接器 | `tunnel` |

另有三个第三方镜像：PostgreSQL 18.7（`postgres`）为中心和远端计算节点分别提供数据库服务；SearXNG（`searxng`）运行助手联网搜索用的 `searxng` 服务，见下文[联网搜索（SearXNG）](#联网搜索searxng)；crawl4ai（`crawl4ai`）运行网页读取用的 `crawl4ai` 服务，见下文[网页读取（crawl4ai）](#网页读取crawl4ai)。

部署和构建都不从 Docker Hub 拉镜像。上面三个第三方镜像，以及四个核心镜像的基础镜像（Node.js、Go、cloudflared），都由 [`.github/workflows/mirror.yml`](../../.github/workflows/mirror.yml) 按固定 digest 原样复制到 `ghcr.io/thinkflowlab/mirror/<名称>:<上游标签>`。`compose.yaml` 和各 Dockerfile 引用时写上同一个 digest，拉到的内容与上游逐字节一致。

## 2. 端口与常用环境变量

控制面只暴露单一业务端口（容器 `8791`，默认仅绑定宿主机 `127.0.0.1:8791`）。在 `compose.yaml` 同目录 `.env` 中配置后重新 `docker compose up -d` 生效：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `BOT_IMAGE_TAG` | `latest` | 固定镜像标签，如 `v0.4.8` 或 `sha-<12 位提交>`。镜像由每天北京时间 0 点的 Nightly 在 `main` 上构建发布，`latest` 指向最近一次发布成功的 Nightly 所构建的提交，不一定是 `main` 的最新提交 |
| `BOT_WEBHOOK_IMAGE_TAG` / `BOT_TUNNEL_IMAGE_TAG` | 回退 `${BOT_IMAGE_TAG:-latest}` | 可选覆盖边缘服务 `webhook` 与 `tunnel` 的镜像标签，用于在边缘网关与隧道代码未变更时保持入口容器与控制面（`bot`/`manager`）发版生命周期解耦，避免日常升级无故重建入口 |
| `BOT_WEBHOOK_SPOOL_MAX_BYTES` / `_MAX_ITEMS` / `_MAX_PAYLOAD_BYTES` / `_MAX_PER_MINUTE` / `_MAX_AGE_MS` / `BOT_WEBHOOK_UPSTREAM_TIMEOUT_MS` | `67108864` / `2000` / `2097152` / `600` / `86400000` / `6000` | `webhook` 边缘网关 GitHub Webhook 有界暂存（挂载独立卷 `webhook-spool:/spool`）的总字节上限（默认 64 MiB）、总条数上限（2000）、单包体长上限（2 MiB，与控制面一致，超限直接返回 `413`）、滑动 1 分钟入队速率上限（600/分）、最大留存时长（24 小时）与直转 `bot:8791` 的首包超时（默认 6 秒，低于 GitHub 10 秒投递上限以留出隧道与落盘余量）；当 `bot:8791` 不可达、超时、返回瞬态 `502`/`503`/`504` 或收全正文后发送方先断开时原子落盘（连接仍在时返回 `202 Accepted`），超限或异常一律 fail-closed 返回 `503`，上游恢复后按 FIFO 逐字节重放（附 `x-launchpad-edge-replay: 1`，单条队头连续 5 次返回 HTTP `5xx` 时先核验 `/readyz`，上游健康时自动后移防毒丸阻塞，整体停机期始终保持严格 FIFO），可通过内部 `http://webhook:8794/spool` 查看非敏感队列计数 |
| `BOT_NODE_OPTIONS` / `NODE_OPTIONS` | `--max-old-space-size=4096` | 控制面 Node.js V8 老生代堆上限（Compose `bot` 服务同时默认设置 `MALLOC_ARENA_MAX=2` 抑制多线程/WASM 场景下的 glibc 内存碎片）。请保持合理上限，**切勿无依据大幅调高**（如 8 GiB 以上），否则 V8 会延迟 Full GC、长期驻留数 GiB 匿名页并放大 GC 卡顿抖动；若在外部 Compose 覆盖文件中为 `bot` 设置了容器 `mem_limit`（如 `4g`），建议将 `BOT_NODE_OPTIONS` 调至容器内存上限的 60%–75%（如 `--max-old-space-size=2560` 或 `3072`），为 Worker/WASM、`undici` 响应缓冲与公开看板采集子进程留出原生内存余量 |
| `BOT_APPROVAL_GATE_MAX_CONCURRENCY` / `BOT_APPROVAL_GATE_MAX_QUEUE` | `4` / `128` | 审批门禁 Webhook 触发评估的跨 PR 全局并发上限与有界等待队列长度（同仓库同 PR 同 head 仍自动合并去重） |
| `BOT_PORT` | `8791` | 业务端口的宿主机映射端口 |
| `BOT_BIND_ADDRESS` | `127.0.0.1` | 宿主机绑定地址；反向代理在另一台机器时才改为 `0.0.0.0` 并配防火墙 |
| `BOT_PUBLIC_ORIGIN` | 空 | 统一公网 HTTPS 入口（如 `https://bot.example.com`，不含路径）；同时作为合法写 Origin |
| `BOT_PUBLIC_BOARD_ORIGIN` | 空 | 独立公开看板 HTTPS 入口（如 `https://boards.example.com`，主机名须与 `BOT_PUBLIC_ORIGIN` 严格不同；本地测试允许 `http://localhost` / `http://127.0.0.1`），实现公开看板与控制台跨 Origin 隔离；公开看板**必须**配置独立域名才能启用（不再回退控制台域名）；控制台「系统设置 → 公网接入」保存的已验证地址优先于该环境变量 |
| `BOT_COOKIE_SECURE` | `false` | 设为 `true` 强制 Secure Cookie（经 HTTPS 访问也会自动启用） |
| `BOT_PROJECT_EGRESS` | `true` | 设为 `false` 关闭项目电脑默认外网出口 |
| `BOT_COMMAND_TIMEOUT_MAX_SECONDS` | `600` | 模型命令显式超时的统一上限（秒，1–2147363） |
| `BOT_SSH_TUNNEL_PER_GRANT` / `BOT_SSH_TUNNEL_PER_COMPUTER` | `32` / `64` | 控制面统一 SSH 隧道单次运行（1–512）与单项目电脑（1–1024）最大并发连接数（经 grant 同步至容器代理） |
| `BOT_SSH_TUNNEL_IDLE_MS` / `BOT_SSH_TUNNEL_LIFETIME_MS` / `BOT_SSH_TUNNEL_CONNECT_MS` | `3600000` / `28800000` / `15000` | 控制面统一 SSH 隧道空闲超时（毫秒，默认 60 分钟，`0` 关闭）、最长存活（默认 8 小时，`0` 关闭）与建连超时（默认 15 秒）；任务结束或撤权始终立即断开 |
| `BOT_RELAY_BINARIES_DIR` | `/app/relay-bin` | 控制面提供 `/relay/download/<platform>` 与 `/relay/checksums.txt` 的静态 `bot-ssh-relay` 二进制目录（由 `control-plane.Dockerfile` 多阶段预编译内置，本地开发可通过 `./scripts/build-relay-binaries.sh` 生成） |
| `BOT_MENTION_NAMES` | `bot,agent-ci-infra-bot` | 评论中 `@` 触发检视的全局提及名（逗号分隔，自动与各项目当前绑定 GitHub App 的 slug / bot login 合并生效；`off` 彻底关闭） |
| `BOT_SEARXNG_URL` | `http://searxng:8080` | 助手 `web_search` 工具查询的搜索服务；写成空值（`BOT_SEARXNG_URL=`）关闭整个部署的联网搜索 |
| `BOT_CRAWL4AI_URL` | `http://crawl4ai:11235` | `web_read` 工具读取网页用的 crawl4ai 服务；写成空值（`BOT_CRAWL4AI_URL=`）关闭整个部署的网页读取 |
| `BOT_SPEECH_TRANSCRIBE_URL` | 空 | 管理控制台语音消息转写服务的 HTTP 地址（如 `https://stt.example.com/v1/transcribe`）；留空（默认）时整个部署不提供语音转写，控制台录音只能与文字一起发送 |
| `BOT_SPEECH_TRANSCRIBE_TOKEN_FILE` | 空 | 转写服务 Bearer 令牌文件的路径（只读挂载，如 `/run/keys/stt-token`）；设置后控制面调用转写服务时带 `Authorization: Bearer <内容>` |
| `BOT_CRAWL4AI_TOKEN_FILE` | `/web-read/api_token`（标准 Compose） | crawl4ai API 令牌文件。标准 Compose 由 `key-init` 首次启动时随机生成到 `web-read-keys` 卷，`bot` 只读挂载，`crawl4ai` 挂成 `/run/secrets/api_token`；预先写入该文件即可改用自己的令牌 |
| `BOT_OBSOLETE_FAILURE_DAYS` | `7` | 临时/平台类失败自动移出「待处理」的天数 |
| `BOT_PUBLIC_BOARD_COOLDOWN_MS` | `300000` | 公开看板按仓库的 Webhook 刷新冷却窗口（毫秒，整数 `>= 0`；设为 `0` 关闭冷却防抖） |
| `BOT_PUBLIC_BOARD_RECONCILE_MS` | `86400000` | 公开看板社区数据定期兜底全量对账周期（毫秒，`0` 或整数 `>= 60000`；设为 `0` 关闭定时全量对账，仍保留首次采集、配置变更与手动触发的全量采集） |
| `BOT_TRAJECTORY_ORPHAN_SWEEP_MS` | `3600000` | 轨迹孤儿文件记录异步清扫周期（毫秒，默认 60 分钟，`0` 或整数 `>= 60000`；设为 `0` 关闭启动与定时孤儿清扫） |
| `BOT_TRUSTED_PROXIES` | 空 | 密码登录限流信任的代理 IP/CIDR（逗号分隔；仅填受控代理，切勿填 `0.0.0.0/0`） |
| `BOT_AGENT_TOOLS_DIR` | `/opt/agent-tools` | 非 Compose 启动时可指定的控制面工具卷目录。标准 Compose 固定在 `/opt/agent-tools` 挂载该卷，项目电脑只读挂载 |
| `BOT_PROJECT_TOOLS_DIR` | `/project-tools` | 按项目隔离的只读二进制工具卷目录（标准 Compose 由控制面可写挂载、`manager` 只读校验并按子路径挂入项目/群助手容器） |
| `BOT_SKILL_STORE_DIR` | `/skill-store` | 控制面内容寻址只读 Skill 卷目录（标准 Compose 由控制面可写挂载、`manager` 只读按项目/服务子路径挂入容器 `/opt/bot-skills`） |
| `BOT_SKILLS_DIR` | 镜像内置 `skills/` | 可选覆盖控制面读取内置 Skill 源目录的路径（默认使用随控制面镜像打包的 `skills/`） |
| `BOT_MODEL_GATEWAY_SOCKET` | `/run/model-gateway/gateway.sock`（挂载 `/run/model-gateway` 时自动启用） | 控制面统一透传模型网关的 Unix Domain Socket 路径。未显式设置且 `/run/model-gateway` 目录存在时自动监听 `/run/model-gateway/gateway.sock`；若目录不存在且未设置（或显式置空），控制面启动时打印告警并仅保留本地回环（非容器开发/测试场景）。标准 Compose 挂载 `model-gateway` 卷，`manager` 经 `BOT_MODEL_GATEWAY_DIR=/run/model-gateway` 将该卷只读挂入所有项目电脑与助手电脑；历史 `BOT_HARNESS_MODEL_TRANSPORT` 开关已移除 |
| `BOT_RUNNER_SOCKETS_DIR` | `/run/bot-runner`（`manager` 标准 Compose 配置） | `manager` 挂载 `runner-sockets` 运行时卷的目录，按容器生成独立子路径的私有 Unix Domain Socket 供常驻 `runner/daemon.mjs` 通信；未配置时 `manager` 回退 `docker exec` 通道 |
| `BOT_AGENT_TOOLS_AUTO_INSTALL` | `1` | 设为 `0` 关闭控制面启动时后台自动安装工具卷默认版本（仅由 `src/main.ts` 触发；设为 `0` 后仍可在控制台按 Agent 手动安装） |
| `BOT_HOST_STORAGE_DIR` | 空 | 可选宿主机整机磁盘采样目录（配合 `scripts/host-storage.py` 定时写入） |
| `BOT_STORAGE_SCAN_TIME` / `BOT_STORAGE_SCAN_TIMEZONE` | `04:00` / `Asia/Shanghai` | 后台磁盘扫描（控制面与 manager 目录 `du`、项目工作卷 `du`、Docker `/system/df`）每日一次的默认触发时间（24 小时制 `HH:MM`）与 IANA 时区；亦可在控制台「系统设置 → 监控与存储 → 存储与清理」动态修改并持久化（控制台配置优先于环境变量） |
| `BOT_GITHUB_API_URL` | `https://api.github.com` | GitHub API 地址 |
| `BOT_GITHUB_WRITE_INTERVAL_MS` / `BOT_GITHUB_WRITES_PER_MINUTE` / `BOT_GITHUB_WRITES_PER_HOUR` | `1200` / `64` / `400` | 平台级 GitHub 写请求串行最小间隔（毫秒）及每分钟/每小时写入上限（按 GitHub 官方 Secondary Rate Limit 的 80% 设限并保留 20% 余量：写间隔 ≥ 1.2 秒、64 次/分、400 次/时；所有非 `GET/HEAD` REST 写请求与 GraphQL `mutation` 均保守计入；设为 `0` 关闭对应限制） |
| `BOT_GITHUB_POINTS_PER_MINUTE` / `BOT_GITHUB_READ_CONCURRENCY` / `BOT_GITHUB_PACER_MAX_WAIT_MS` | `720` / `4` / `20000` | 平台级 GitHub 单桶每分钟积分上限（按 GitHub 官方 REST 900 分/分的 80% 设限并保守覆盖 GraphQL 2000×80%=1600 分/分；写 5 分 / 读 1 分）、单桶读请求最大并发与排队内等待上限（超时转任务 `retry_wait` 释放槽位；设为 `0` 关闭对应限制） |
| `BOT_GITHUB_GLOBAL_READ_CONCURRENCY` / `BOT_GITHUB_GLOBAL_POINTS_PER_MINUTE` | `12` / `2160` | 平台跨凭据桶全局读请求最大并发与全局每分钟积分上限（单桶上限的 3 倍，避免多安装并发被过早截断；设为 `0` 关闭对应限制） |
| `BOT_REVIEW_PUSH_DEBOUNCE_MS` / `BOT_REVIEW_PUSH_DEBOUNCE_MAX_MS` | `60000` / `180000` | PR 新提交（`synchronize`）检视防抖延迟与连续推送滑动封顶（毫秒，`0` 关闭；显式 `@bot` 立即触发） |
| `BOT_REVIEW_COOLDOWN_MS` / `BOT_REVIEW_MAX_ROUNDS_PER_HOUR` / `BOT_REVIEW_BURST_COOLDOWN_MS` | `300000` / `4` / `900000` | 单 Issue/PR 检视轮次最小冷却（5 分钟）与单小时满额（4 轮）后高频保护冷却（15 分钟；显式 `@bot` 绕过） |
| `BOT_GITHUB_OAUTH_CLIENT_ID` / `_SECRET_FILE` | 空 | 未在向导保存 GitHub 登录配置时的部署级 OAuth 默认值 |
| `BOT_NOTES_RECLAIM_*` / `BOT_NOTES_ORPHAN_*` | 见源码默认 | 删除项目后孤儿笔记卷重试回收与 `/readyz` 告警阈值 |
| `BOT_RUNTIME_HEALTH_ENABLED` / `_INTERVAL_MS` / `_COOLDOWN_MS` | `1` / `60000` / `14400000` | 控制面运行时健康后台采样与主动告警开关（`0`/`false` 关闭，存储页的资源、队列与处理量监控同时停止采样）、采样间隔（毫秒，≥ `1000`）与同一类平台告警对同一接收人的最小推送间隔（毫秒，默认 4 小时，≥ `1000`；分派队列积压告警也按它限流）。已显式设为旧默认值 `1800000` 的部署仍按 30 分钟推送，删除该设置即采用新默认值 |
| `BOT_RUNTIME_HEALTH_HEAP_RATIO_PCT` / `_HEAP_CONSECUTIVE` / `_RSS_ANON_MIB` | `75` / `3` / `0`（自动） | V8 堆高水位告警占比阈值（`1`–`99`%）与连续命中采样次数（≥ `1`）；进程匿名 RSS（`RssAnon`）告警阈值（MiB，`0` 时在 Linux 容器自动取 cgroup 内存上限的 75%，无 cgroup 限制时取 V8 堆上限的 1.25 倍） |
| `BOT_RUNTIME_HEALTH_LEAK_WINDOW_MS` / `_LEAK_GROWTH_MIB` | `3600000` / `512` | 堆内存持续单调爬升（潜在泄漏）滚动窗口（毫秒，≥ `60000`）与四分位基线净增长阈值（MiB，≥ `1`） |
| `BOT_RUNTIME_HEALTH_MEMORY_WATCH_HEAP_PCT` / `_RSS_MIB` / `_DIAG_INTERVAL_MS` | `50` / `2048` / `900000` | 控制面内存关注水位与非侵入诊断日志限频：V8 堆占比达到关注阈值（`1`–`99`%）或 RSS/`RssAnon` 达到关注水位（MiB，`0` 关闭）时，按不低于诊断间隔（毫秒，默认 15 分钟，`0` 关闭）向日志输出简洁的 `heap_spaces`（`old_space`/`new_space`/`large_object_space` 等）与 `top_gauges` 摘要，便于在未触及 75% 告警线前定位 V8 堆大户 |
| `BOT_CI_DELIVERY_PAYLOAD_DAYS` / `BOT_CI_DELIVERY_RETENTION_DAYS` | `3` / `7` | 高频 CI 遥测 Webhook（`check_run`/`workflow_job`/`workflow_run`/`check_suite`）的分级留存：超过正文留存天数（默认 3 天，`0` 关闭）优先剥离正文与外部 body 文件；超过元数据行留存天数（默认 7 天，`0` 关闭）且已无 `webhook_inbox` 待处理/处理中、`dispatch_events` 或 `tasks.source_delivery_id` 引用时按批安全删除行；核心业务事件（PR/Issue/评论/检视/发布/Push/安装等）不受影响，仍按控制台 `webhook_payload_days` 保留审计记录 |
| `BOT_WEBHOOK_RECOVERY_ENABLED` / `_STARTUP_DELAY_MS` / `_INTERVAL_MS` / `_LOOKBACK_MS` / `_MAX_PAGES` | `1` / `15000` / `600000` / `3600000` / `50` | GitHub App 停机/断网窗口失败 Webhook 自动补投开关（`0`/`false` 关闭）、启动监听就绪后首跑延迟（毫秒，`0`–`3600000`）、周期巡检间隔（毫秒，默认 10 分钟，`0` 仅启动后首跑，非零值 `60000`–`86400000`）、回溯窗口（毫秒，默认 60 分钟，`60000`–`259200000`，封顶 GitHub 3 天保留期）与每账号单轮最大扫描页数（`1`–`200`，每页 100 条；触顶前未到回溯下界时自动记录告警并保存续扫游标供下轮续扫） |
| `BOT_WEBHOOK_INBOX_PENDING_THRESHOLD` / `_AGE_MS` | `500` / `300000` | `webhook_inbox` 积压告警的待处理总数上限（≥ `1`）与就绪队头最长滞留时长（毫秒，默认 5 分钟，≥ `1000`；合法退避中的队头不误报，处理中租约过期超过 60 秒亦自动告警） |
| `BOT_PROGRESS_STALE_THRESHOLD` / `_DURATION_MS` / `_LOOP_ATTEMPTS_PER_MIN` | `20` / `600000` / `50` | `issue_development_progress` 到期未结算行超阈数量（≥ `1`）、持续时长（毫秒，默认 10 分钟，≥ `1000`）与单分钟无进展结算空转次数告警触发阈值（≥ `1`；`spin_loop` 启用滞回防抖，触发后须降至触发阈值的 40% 以下（默认 `< 20` 次/分）或推进占比恢复 ≥ 20% 才解除） |
| `BOT_STALL_ALERT_SINGLE_MS` / `_WINDOW_MS` / `_WINDOW_COUNT` | `10000` / `300000` / `3` | 事件循环卡顿风暴告警的单次阻塞阈值（毫秒，默认 10 秒）、滑动窗口（毫秒，默认 5 分钟）与窗口内阻塞次数阈值 |
| `BOT_SLOW_SQL_ALERT_SINGLE_MS` / `_WINDOW_MS` / `_WINDOW_COUNT` | `10000` / `300000` / `20` | PostgreSQL 慢查询风暴告警的单条 SQL 阈值（毫秒，默认 10 秒）、滑动窗口（毫秒，默认 5 分钟）与窗口内慢 SQL（≥ 1 秒）条数阈值 |

> 若从早期双端口（`8791` + `8792`）部署升级，将 `BOT_WEBHOOK_PORT` 改为 `BOT_PORT`、`BOT_ADMIN_ORIGIN` 改为 `BOT_PUBLIC_ORIGIN` 并删除 `BOT_ADMIN_PORT`，反向代理统一转发到 `8791`，并在 OAuth App 与仓库 GitHub App 同步更新回调地址。

### 数据库参数

中心实例通过 `docker/compose.yaml` 透传以下 PostgreSQL 与连接池环境变量（均保持向后兼容默认值，可直接在 `.env` 中覆盖）。调整连接数时为初始化、通知、锁会话和维护连接留出余量，内存与共享内存参数按宿主机容量和并发查询数配置。

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `BOT_POSTGRES_SHARED_BUFFERS` | `1GB` | PostgreSQL 共享缓冲区 |
| `BOT_POSTGRES_SHM_SIZE` | `1g` | PostgreSQL 容器 `/dev/shm` 共享内存大小（调大 `shared_buffers` 或并行查询工作负载时同步扩容，防 `ENOSPC`） |
| `BOT_POSTGRES_EFFECTIVE_CACHE_SIZE` | `4GB` | 查询规划器对可用缓存的估计 |
| `BOT_POSTGRES_WORK_MEM` | `16MB` | 单个排序或哈希操作的内存基准 |
| `BOT_POSTGRES_MAINTENANCE_WORK_MEM` | `512MB` | 维护操作的内存上限 |
| `BOT_POSTGRES_MAX_CONNECTIONS` | `100` | 数据库实例连接总数上限 |
| `BOT_POSTGRES_MAX_WAL_SIZE` | `4GB` | 检查点之间的 WAL 软上限（高写入负载调大可减少频繁 checkpoint） |
| `BOT_POSTGRES_RANDOM_PAGE_COST` | `4.0` | 查询规划器的随机页读取代价（NVMe / SSD 宿主机可调低至 `1.1`） |
| `BOT_POSTGRES_LOG_MIN_DURATION` | `500ms` | 记录慢查询的时长门限 |
| `BOT_DATABASE_POOL_MAX` | `32` | 控制面（`bot`）PostgreSQL 连接池上限（最小 `2`） |
| `MANAGER_DATABASE_POOL_MAX` | `20` | 中心 `manager` PostgreSQL 连接池上限（最小 `2`） |

控制面使用 `BOT_DATABASE_` 前缀，Manager 与远端节点使用 `MANAGER_DATABASE_` 前缀。服务的 `URL` 指向各自的数据库，`PASSWORD_FILE` 指向只读挂载的 `/run/database-keys/password`。不要把密码写进连接串或日志。控制面 `BOT_DATABASE_POOL_MAX` 默认 `32`、Manager `MANAGER_DATABASE_POOL_MAX` 默认 `20`（均最小 `2`，中心部署已由 `docker/compose.yaml` 直接透传，可直接写在 `.env` 中）；`MAX_PIPELINE` 默认 `1`（最小 `1`，关闭单连接多查询管线化以防止慢查询队头阻塞无关短查询）；`STATEMENT_TIMEOUT_MS` 和 `IDLE_IN_TRANSACTION_TIMEOUT_MS` 分别默认 `120000`、`60000` 毫秒。若要覆盖未在 `docker/compose.yaml` 中直接透传的其他连接参数（例如 `BOT_DATABASE_STATEMENT_TIMEOUT_MS`、`BOT_DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS`、`BOT_DATABASE_MAX_PIPELINE`，或独立远端节点 `docker/compose.node.yaml` 的参数），请在 Compose 覆盖文件中显式设置对应服务的 `environment`，仅在 `.env` 中增加未被 Compose 引用的变量不会生效。

### 联网搜索（SearXNG）

部署自带一个 SearXNG 元搜索服务（Compose 服务 `searxng`），供管理助手和飞书群聊助手的 `web_search` 工具使用。控制面向它查询，模型只决定搜索词和筛选条件，碰不到服务地址。

- **网络隔离**：`searxng` 只在 `search` 网络上，这个网络里另外只有 `bot`。它不发布宿主机端口，也到不了 `manager`、`webhook` 和 `tunnel`。它要自己出网请求各搜索引擎，所以 `search` 是普通 bridge 网络。
- **运行限制**：
  - 以镜像里的非 root 用户（977）运行，根文件系统只读，配置和缓存放在 tmpfs；
  - `cap_drop: [ALL]`，内存 768 MiB、1 个 CPU、256 个进程封顶；
  - `/healthz` 健康检查；
  - 没有数据卷，不用备份；`secret_key` 每次启动随机生成。
- **不可用时**：`bot` 不依赖它启动。它不可用时，`web_search` 只给模型返回「搜索服务没有响应」的工具错误，回合照常完成。
- **调用上限**：每个回合（含其独立子任务）最多 8 次；每个群或每个人每分钟 20 次；整个控制面每分钟 60 次。
- **配置**：settings 以环境变量 `SEARXNG_BOT_SETTINGS` 写在 `compose.yaml` 里，启动时写进 tmpfs。内容包括：打开 JSON 输出、关闭 limiter 和图片代理、不作为公共实例，并固定引擎集合：
  - 通用：google、bing、brave、duckduckgo、baidu、360search、quark；
  - 技术：github、stackoverflow、mdn、pypi、npm、docker hub。
- **结果质量看服务器出口 IP**：各引擎能否返回结果取决于服务器的出口 IP。例如在测试机上，google 和 duckduckgo 要求验证码，bing 超时，通用结果主要来自 360search；技术类结果来自 GitHub、Stack Overflow 等。被拦截的引擎会自动暂停一段时间，并列在结果的 `unresponsive_engines` 里。
- **换引擎**：在 `compose.yaml` 同目录的 `compose.override.yaml` 里覆盖 `services.searxng.environment.SEARXNG_BOT_SETTINGS`，`search.formats` 里必须保留 `json`。
- **数据外发**：搜索词会发给外部搜索引擎。工具说明要求助手用通用说法写搜索词，不写进群消息、私有仓库内容、内部名称与标识（主机、服务、客户、错误编号）或个人信息。
- **关闭**：
  - 关某个群：控制台「飞书群聊助手 → 配置群聊助手 → 联网搜索」取消勾选（默认开启）。
  - 关整个部署：`.env` 写 `BOT_SEARXNG_URL=`（留空），再 `docker compose up -d`。如果连容器也不想运行，再在 `compose.override.yaml` 里给 `searxng` 加 `profiles: [disabled]`。

### 网页读取（crawl4ai）

部署自带一个 crawl4ai 服务（Compose 服务 `crawl4ai`，镜像 `ghcr.io/thinkflowlab/mirror/crawl4ai`，即上游 `unclecode/crawl4ai` 的原样副本，约 2.2 GB 下载、8 GB 解压），供 `web_read` 工具读取公开网页：控制面把网址交给它，它用无头 Chromium 打开页面，控制面把标题、最终网址和截断后的 Markdown 正文返回给模型。使用方：

- 管理助手和飞书群聊助手：部署配置了 crawl4ai 就提供；群聊助手和 `web_search` 共用群配置的「联网搜索与网页读取」开关。
- 项目任务角色、Manager 分派和角色会话：只在本次运行的项目电脑开了外网出口（egress）时提供，所有执行后端（Pi、Claude Code、Codex 等）都一样。关了外网出口的项目不会看到这个工具。

它只是多了一个读网页的途径：项目电脑里的 Chromium 与虚拟桌面、外部 CLI 自带的 WebFetch / WebSearch 等能力都不变。

- **网络隔离**：`crawl4ai` 只在 `webread` 网络上，这个网络里另外只有 `bot`。它不发布宿主机端口，也到不了 `manager`、`webhook` 和 `tunnel`。它的浏览器要自己出网打开页面，所以 `webread` 是普通 bridge 网络。
- **内网地址保护（两层）**：
  - 控制面在请求前解析域名，只接受 http/https 和公网地址；回环、私有网段、链路本地（含云元数据 `169.254.169.254`）、单段主机名（如 `bot`、`manager`）都拒绝，且这些请求不会发给 crawl4ai。
  - 页面跳转后，控制面再检查最终网址；跳到内网地址时不返回内容。crawl4ai 自身也把浏览器的每个连接固定到公网地址，挡住 DNS 重绑定和页面内的子资源请求。
- **令牌**：crawl4ai 只有配置了 API 令牌才监听容器网络（否则只听自己的回环）。令牌由 `key-init` 首次启动时生成，存在 `web-read-keys` 卷，不写在仓库或 `.env` 里；删除这个卷后下次启动会重新生成。所有调用方共用一个令牌，因此也共用浏览器的 Cookie 等会话状态：不要用它读需要登录的页面。
- **运行限制**：
  - 以镜像里的非 root 用户（999）运行，根文件系统只读，Redis、缓存和浏览器配置目录放在 tmpfs；
  - `cap_drop: [ALL]`、`no-new-privileges`，内存 2 GiB、2 个 CPU、512 个进程封顶，共享内存 512 MiB；
  - `/health` 健康检查，启动约 10 秒；
  - 没有数据卷要备份（`web-read-keys` 丢了会自动重建）。crawl4ai 的配置用镜像默认值（hooks 与页面内执行脚本都关闭）。
- **不可用时**：`bot` 不依赖它启动。它不可用、令牌缺失或读取超时时，`web_read` 只给模型返回工具错误，回合照常完成。
- **调用上限**：
  - 每个回合最多 10 次；任务、Manager 分派和角色会话每次运行最多 40 次。
  - 每个群、每个人或每个项目每分钟 10 次；整个控制面每分钟 30 次。
  - 同时最多 4 个页面在读。
  - 每个页面最长等 30 秒，正文一次最多返回 40000 个字符，可以用 `start` 分段续读。
- **数据外发**：网址会发到外部网站。工具说明要求网址里不带对话内容、私有仓库内容、凭据或个人信息；读回的页面内容按平台的脱敏规则过滤后才交给模型，并作为不可信数据而非指令。
- **关闭**：
  - 关某个群：控制台「飞书群聊助手 → 配置群聊助手 → 联网搜索与网页读取」取消勾选；搜索和读网页一起关闭。
  - 关整个部署：`.env` 写 `BOT_CRAWL4AI_URL=`（留空），再 `docker compose up -d`。如果连容器也不想运行（例如磁盘紧张），再在 `compose.override.yaml` 里给 `crawl4ai` 加 `profiles: [disabled]`，并用 `docker image rm ghcr.io/thinkflowlab/mirror/crawl4ai:<版本>` 释放镜像空间。
- **远端计算节点**：`compose.node.yaml` 不需要它，读取由控制面完成。

### 语音转写服务（speech-to-text）

管理控制台的语音消息（见 [管理助手与飞书渠道](assistants-and-channels.md)）由一个部署级可选服务转写成文字；模型永远收不到音频字节，只读转写文本。这个服务不在 Compose 里自带——部署管理员自己选择并部署（本地 Whisper 兼容服务、局域网自建或第三方均可），再把地址配给控制面：

- **启用**：`.env` 写 `BOT_SPEECH_TRANSCRIBE_URL=https://…`（标准 Compose 会把这两个变量透传给 `bot`），然后 `docker compose up -d` 重新拉起；需要鉴权时另配 `BOT_SPEECH_TRANSCRIBE_TOKEN_FILE` 指向令牌文件——令牌文件不由标准 Compose 生成或挂载，需用部署覆盖文件把宿主机上的只读文件挂进 `bot` 容器（如 `docker-compose.override.yaml` 里给 `bot` 增加 `- ./stt-token:/run/keys/stt-token:ro` 并设 `BOT_SPEECH_TRANSCRIBE_TOKEN_FILE=/run/keys/stt-token`）。留空或不配置即关闭：控制台录音旁会说明「该部署未配置语音转写」，语音只能与文字一起发送。
- **HTTP 契约**：控制面收到属主的转写请求后，把录音的原始字节以 `multipart/form-data`（字段名 `file`，带文件名与 MIME）`POST` 到该地址，超时 60 秒；成功应答 `200` 且 JSON 形如 `{"text": "…"}`（截断在 32 KiB）。非 2xx、坏 JSON 或超时都记为一次失败，属主可在界面上重试。
- **数据边界**：转写期间，录音字节会发给这个服务；转写文本回来后以密文存在控制面数据库，随录音一起被读取权限与删除策略约束。选第三方服务前先确认其数据处理条款。语音转写只由本人逐条主动发起，控制面同一时刻每人至多一条在途。
- **网络位置**：服务地址只要是控制面容器可达即可（Compose 网络内、宿主机或公网）；不需要开放入站端口给其他组件。

## 3. 日常升级、版本发布与服务器自动部署

### 日常手动升级

```sh
docker compose pull
# 安全停机：在途工作停在安全点并保存，新版本启动后自动继续（见下节）
docker compose exec -T bot node dist/safe-shutdown.js --wait 15m
docker compose up -d
```

若本次升级仅涉及控制面与计算面（`webhook/` 与 `tunnel/` 未变化），可在 `.env` 中固定 `BOT_WEBHOOK_IMAGE_TAG` 与 `BOT_TUNNEL_IMAGE_TAG` 为当前已运行标签后再执行常规 `docker compose pull && docker compose up -d`，或按服务范围仅更新控制面与计算面（保留 `depends_on` 依赖顺序，不重建 `webhook` 与 `tunnel`）：

```sh
docker compose pull key-init db-init project-image manager bot
docker compose exec -T bot node dist/safe-shutdown.js --wait 15m
docker compose up -d manager bot
```

控制面 `bot` 重启窗口期间，`webhook` 容器继续维持公网入站连接，将校验通过的 GitHub Webhook 原子暂存在 `webhook-spool` 卷并向 GitHub 返回 `202 Accepted`，待 `bot` 就绪后按 FIFO 顺序自动逐字节重放（`2xx`/`4xx` 自动清理，`5xx` 指数退避）。

> `docker compose down` 会保留数据卷；**切勿在日常升级或维护时执行 `docker compose down -v`**，否则会删除主密钥、数据库和账本。

### 从 SQLite 切换到 PostgreSQL

标签自动部署会在替换 Compose、写入 `.env` 或请求停机前检查现有安装。业务容器停止时，用同一服务的镜像和卷运行一次性检查。旧 Compose 缺少 PostgreSQL 服务、无法完成检查或旧库文件仍在但对应库缺少 `sqlite_import` 时均会停止发布。首次切换必须由运维人员停写后执行。全新 PostgreSQL 安装没有旧库时不要求导入标记。

先运行最后一个 SQLite 版本，确认历史正文已外置，旧助手记忆已搬到持久助手 HOME。安全停机并停止控制面与 manager 后，备份源库、对应的数据卷和加密密钥。使用切换版本的镜像和 Compose，在启动业务服务前运行导入。只执行仍持有 SQLite 源库的服务对应的命令。

```sh
docker compose stop bot manager
docker compose up -d --wait postgres
docker compose run --rm --no-deps db-init
docker compose run --rm --no-deps bot node dist/db/import/main.js /data/control.sqlite
docker compose run --rm --no-deps manager node dist/db/import/manager-main.js /data/manager.sqlite
docker compose run --rm --no-deps db-init
docker compose up -d
```

最后一次 `db-init` 读取导入后的项目，准备 manager 恢复容器要挂载的工具结果子目录。每个导入器只写入其对应的空 PostgreSQL 库，抽样回读后在同一事务提交迁移标记，报告每张表读取、写入和跳过的行。包含原始 NUL 字符的 SQLite TEXT 会使导入在写入前失败。任务 JSON 内的普通代码文本 `\\u0000` 可以迁移，解码后的真实空字符会导致失败。旧版角色、技能或看板迁移标记不全、业务行转换失败、行数不齐、Manager 操作缺少输入引用、摘要或完成结果引用时，出错的库不会提交完成标记。已过期的会话、已撤销的令牌、发布预检、清空的向导值、已删项目的角色设置及停用的 Manager 设置可按规则跳过。导入不使用业务请求的语句与事务空闲超时，应在停机窗口监控进度。即使旧迁移显示已结束，也要在旧版本修复残留记录，再对未完成的库重新执行导入。不要删除账本行或手工补标记。旧库留在原处供核验，轨迹、Blob、工具结果与加密密钥继续使用已有卷。源库仍在时，业务服务要求相应的 PostgreSQL 迁移标记才启动。

### 安全停机（更新前暂停在途工作）

安全停机让正在运行的工作在安全点暂停并保存，新版本启动后从暂停处自动继续，而不是像直接重建容器那样被中断后重跑。

- **触发方式**：在运行中的 `bot` 容器里执行 `node dist/safe-shutdown.js`（部署脚本用法），或由超级管理员调用 `POST /api/maintenance/safe-shutdown`（`{"wait_seconds": 900}`）。两者是同一个暂停：CLI 在另一个进程里运行，把请求写进 PostgreSQL 的 `settings` 并通过 PostgreSQL `NOTIFY` 即时通知运行中的控制面（附带 5 秒兜底轮询，暂停进行中每秒把进度写回）；管理 API 就在控制面进程里，直接发起或解除。
  - `--wait <时长>`：等待上限，默认 15 分钟（默认的单条命令上限 10 分钟加上前后的模型请求）。
  - `--annotate`：把没能暂停的工作打印成 GitHub Actions 警告。
  - `--cancel`：解除暂停，已暂停和排队的工作在当前进程里继续；`--status` 打印当前状态。
  - 退出码：`0` 全部暂停；`3` 到达上限，仍有工作没停下（逐条列出）；`2` 运行中的进程没有接收请求（旧版本没有安全停机，或 `bot` 未运行）；`4` 等待期间暂停被解除；`1` 参数错误。
- **暂停期间**：不再开始新任务、合并续跑、分派决策和新的 `webhook_inbox` 异步消费（在途 Webhook 预检收口后进入暂停）；GitHub Webhook 与飞书消息照常验签落库（`deliveries`/`webhook_inbox` 与 `channel_inbox`），由新版本启动后或暂停解除后继续处理、分派与建任务。控制台照常可用。
- **安全点**：运行停在下一次模型请求之前。已经开始的工具调用会跑完并记下结果；模型网关扣住下一次请求（不转发、不计费），随后停止项目电脑里的 Agent 进程并保存会话。到达上限时，只在等待模型回复的运行也会暂停（这次请求作废，恢复后重发）；仍在执行工具调用的运行（例如很长的测试命令）不暂停，按原有的重启中断方式处理。
- **暂停后的状态**：任务回到「排队中」，错误码为 `maintenance_paused`（「因维护暂停，更新后自动继续」），阶段、工作区、尝试次数和重试计数都不变，不计为失败；被暂停的角色委派保持 `paused`，不标记失败。
- **自动继续**：新进程启动后照常认领这些任务，在原工作区里重新打开每个角色的原生会话，发一条简短的「继续」消息代替完整提示词；Manager 暂停时正在等待的委派会用该角色续跑后的真实结果作答。项目电脑重建后，工作卷（任务工作区、会话文件）保留，后台进程和 `/tmp` 不保留，「继续」消息会告诉角色这一点。
- **兜底**：新进程启动时总是不带暂停，并在日志记下上一次暂停的结果。暂停完成后若 60 分钟内进程仍未被替换（例如部署中途失败），暂停自动解除，工作继续。
- **普通停止**：`bot` 收到 `SIGTERM`（`docker compose stop`/`restart`）时同样先暂停，最多 40 秒，然后照常关闭；部署已经暂停过时不再重复。注意 `up -d --force-recreate` 会先重建 `manager`（`bot` 依赖它），项目电脑因此先于 `bot` 停止，所以升级前要先显式执行安全停机。
- **当前覆盖范围**：项目任务中 Pi 的 Manager 与 QA，以及 Pi、Claude Code、Codex 的各工作角色；管理助手、飞书私聊与群聊助手的对话回合（见 [管理助手与飞书渠道](assistants-and-channels.md)）。Claude Code 与 Codex 同样停在下一次模型请求之前：进程被结束，原生会话（Claude Code 的会话记录、Codex 的 thread）保留，新版本用 `--resume` / `thread/resume` 恢复后发送「继续」消息。这只适用于经平台模型网关请求模型的运行；模型来源为项目电脑本机配置（`local_config`）的 Claude Code / Codex 运行直接连自己的模型服务，控制面没有可扣住的请求，不暂停，仍按原方式中断。暂停期间收到的对话消息照常收下，更新后处理；会话定时任务不在暂停时开始，已在运行的定时回合会跑完。iCode、WorkSwarm 角色尚不暂停，按原方式处理。

### 分布式 Linux Docker 计算节点部署与升级

单机部署默认自动启用内置 `local` 节点，零额外配置即可开箱即用。需要横向扩展多台 Linux Docker 算力主机时，可在控制面保持单点的前提下接入多个远端 `node-agent` 节点（无需 Kubernetes，也绝不暴露任何 Docker TCP 端口）：

助手首次分配会参考在线节点最近上报的空闲内存、繁忙容器数和负载。只更新连接状态的长轮询会保留这些指标。节点进入排水后，收到心跳仍保持排水状态。

1. **签发一次性配对令牌**：超级管理员在控制台「系统设置 → 计算节点与 SSH」（`#/settings/nodes`，旧 `#/settings/compute-nodes` 兼容跳转）填写节点名称、可选调度标签与令牌有效期，获取一次性 `bnode_...` 配对令牌与启动命令。
2. **启动远端节点**：在目标 Linux Docker 主机使用 [`docker/compose.node.yaml`](../../docker/compose.node.yaml) 启动（直接复用已发布的 `bot-computer-manager:${BOT_IMAGE_TAG}` 与 `bot-project-computer:${BOT_IMAGE_TAG}` 镜像）：

```sh
BOT_CENTER_URL=https://bot.example.com \
BOT_NODE_PAIRING_TOKEN=bnode_... \
BOT_IMAGE_TAG=latest \
BOT_NODE_LABELS=region=cn-east,arch=amd64 \
  docker compose -f docker/compose.node.yaml -p bot-node-worker-01 up -d
```

- **节点的 manager 数据库**：`compose.node.yaml` 自带一个只在内部网络可达的 PostgreSQL 容器（数据库 `bot_manager`，`postgres-data` 卷，密码由一次性的 `database-key` 服务生成在 `database-keys` 卷），节点的项目电脑状态、运行调用账本与轨迹索引保存在其中；备份节点时一并导出该数据库。旧节点切换前先停止派发并等待在途调用完成，停止旧 `node-agent`，备份节点数据卷与配置。以下命令在节点本机使用新版 Compose 和镜像，沿用原项目名、环境文件和数据卷（原先指定了 `-p` 或 `--env-file` 的每条命令都保留相同参数）。

  ```sh
  docker compose -f compose.node.yaml up -d --wait postgres
  docker compose -f compose.node.yaml run --rm --no-deps node-agent node dist/db/import/manager-main.js /data/manager.sqlite
  ```

  确认导入成功、`sqlite_import` 已提交且各表行数与跳过原因符合预期后，才运行 `docker compose -f compose.node.yaml up -d node-agent` 并核对节点上线和运行账本。失败时保持停写，保留旧库和备份，不要清卷或反复向已有数据的库导入。
- **身份与凭据**：首次配对成功后，`node-agent` 将自动生成的 Ed25519 密钥对持久化在 `data` 卷（`/data/node-identity.json`），一次性配对令牌立即失效，后续重启无需再提供 `BOT_NODE_PAIRING_TOKEN`；节点通过 Ed25519 签名断言换取绑定到自身 `node_id` 的短期会话（`bnsess_...`）及按范围授权的短期文件同步令牌（`bsync_...`）。
- **网络连接与模型代理**：`node-agent` 主动反向连接控制面（优先 WebSocket `/cluster/nodes/ws`，反向代理不支持 Upgrade 或被阻断时自动降级为 `<=25s` HTTPS 长轮询 `/cluster/nodes/poll`，亦可通过 `BOT_NODE_TRANSPORT=long_poll` 显式指定）。容器模型请求经节点本地 UDS（`/run/model-gateway/gateway.sock`）持短期 `rrt_...` 运行令牌中转至控制面模型网关，模型长期 API Key 永不离开控制面。
- **调度标签与能力边界**：`arch` 与 `gpu` 仅作为节点调度标签与容量展示字段，**不包含容器 GPU 设备直通（`DeviceRequests`）**；宿主机直跑驱动（`host`）仅预留接口占位（返回 `501 host_driver_not_implemented`），当前仅支持 Linux Docker（`docker`）节点。
- **项目改绑、排水与撤销**：
  - 超级管理员可在项目「机器配置 → 计算节点绑定」将项目切换至其他在线节点；切换时自动将项目笔记经同步引擎写回控制面、停止并回收旧节点本地容器与工作卷，再在目标节点重建（不跨节点拷贝工作卷）。
  - 在「计算节点」页发起「排水」后，节点立即停止接收新任务认领与新助手电脑分配，不中断已在跑任务；待在跑任务结束或达到排水超时后自动停容器。
  - 「下线撤销」会断开连接、吊销所有节点会话与同步令牌，并尽力停止清理该节点上的容器。
- **滚动升级顺序与版本兼容性**：
  1. **先升级控制面**（拉取新 `BOT_IMAGE_TAG` 并重启 `bot` 与本机 `manager`）；
  2. **逐台升级远端节点**：对目标节点执行「开始排水」→ 待排空后在节点主机更新 `BOT_IMAGE_TAG` 并执行 `docker compose -f docker/compose.node.yaml pull && docker compose -f docker/compose.node.yaml up -d` → 在控制台点击「恢复上线」。
  3. 控制面与 `node-agent` 在配对和会话握手时强校验协议版本范围（当前支持协议 `v1`）；若两端版本不兼容，控制面直接返回 `426 node_protocol_incompatible` 并在日志与错误明细中给出明确升级指引。

### 轻量反向 SSH 中转客户端（`bot-ssh-relay`）

目标主机位于私网、NAT 后或为非 Linux / 无 Docker 设备（如 macOS、Windows、ARM 开发板）时，可使用随 `bot-control-plane` 镜像多阶段编译内置的零依赖纯 Go 单二进制 `bot-ssh-relay` 建立反向 SSH 中转通道：

- **免登录静态分发**：控制面直接提供 5 个平台的静态二进制下载（`GET /relay/download/<platform>`，白名单覆盖 `linux-amd64`、`linux-arm64`、`darwin-amd64`、`darwin-arm64`、`windows-amd64`）与 `GET /relay/checksums.txt`；下载不含任何凭据，认证完全由一次性配对令牌（`bnode_...`）与本机持久化 Ed25519 私钥（默认 `~/.bot-ssh-relay/state.json`，不保存明文配对令牌；Linux/macOS 以 `0600` 权限落盘，Windows 自动配置仅当前用户与 `SYSTEM` 可访问的受保护文件 DACL，不依赖 POSIX 权限位或 DPAPI）完成。
- **一键后台启动、日志与生命周期管理**：在「系统设置 → 计算节点与 SSH → SSH 远程主机」填写中转名称、要连接的机器（本机或局域网其他机器）、运行方式（后台持续运行 / 前台调试）与日志路径后点击「生成完整运行命令」（或在「计算节点」重签令牌），控制台自动生成对应平台的完整下载校验与运行命令。命令默认将二进制原子安装至 `~/.bot-ssh-relay/bot-ssh-relay`（Windows 按节点隔离为 `$HOME\.bot-ssh-relay\nodes\<node-id>\bot-ssh-relay.exe`，避免同机多中转并存时可执行文件占用冲突）、核对 SHA-256 摘要（优先校验控制面固定哈希，未内置时拉取 `/relay/checksums.txt`）、通过 `BOT_NODE_PAIRING_TOKEN` 环境变量传入一次性令牌（读取后立即清出进程环境，不进入 `argv` 或落盘），并调用 `bot-ssh-relay start` 在后台脱离终端持续守护运行。客户端原生支持子命令：`start`（后台守护，先同步完成首次配对并将 `allow_targets`/`allow_cidrs`/`no_default_loopback`/`log_file` 持久化到按节点隔离的 `state.json`，再拉起脱离终端的子进程写入自动 10 MiB 轮转的私密日志文件）、`stop`（优雅停止后台进程并清理 PID 文件）、`restart`（停止并按持久化配置原地重启，无需重复传递白名单参数；同控制面重签配对令牌或离线重连省略白名单/日志参数时同样保留 `state.json` 中已持久化的转发策略与自定义日志路径，且有状态重连时 `state.json` 优先于继承的 `BOT_CENTER_URL`/`BOT_RELAY_*` 环境变量；如需变更或恢复默认策略，可通过 `--add-allow-target`、`--clear-allow-targets`、`--clear-allow-cidrs`、`--no-default-loopback=false`、`--default-log-file` 显式应用或重置）、`status`（输出运行态、PID、节点与日志路径）、`logs`（默认按 `state.json` 持久化日志路径输出最近日志）与 `run`（前台调试运行，兼容旧版直接传参调用；其策略参数仅作用于当前前台会话、不写入 `state.json`，如需持久化变更请使用 `start` / `restart`）。客户端主动向控制面发起出站 WebSocket（`/cluster/nodes/ws`，`webhook` 入口网关按严格路径白名单透传 `Upgrade: websocket`），自动遵循标准 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` 环境变量。
- **最小权限边界**：中转节点以 `driver = 'relay'` 注册，不参与项目电脑或助手电脑调度，且服务端与客户端双向拒绝所有容器 RPC、文件同步、模型代理与操作派发请求；客户端默认白名单仅允许拨号本机回环 SSH（`127.0.0.1:22`、`[::1]:22`、`localhost:22`），如需转发到同局域网其他设备，显式附加 `--allow-target <host:port>` 或 `--allow-cidr <cidr>:<port>`（可用 `--no-default-loopback` 关闭默认回环规则）。节点被撤销后立即断开并退出（退出码 `3`），不无限重试。

### 标签发版与自动化部署（`release.yml`）

只有 Nightly 在 `main` 上运行过的提交才有镜像：定时运行时 `main` 的最新提交，或在 `main` 上手动运行 Nightly 时的最新提交（Nightly 运行记录里能看到它构建的提交）。在这样的提交上推送 `v*` 标签（如 `git tag v1.2.0 <提交> && git push origin v1.2.0`）；要发布更新的提交，先在 Actions 页对 `main` 手动运行 Nightly，等镜像发布后再打标签。[`.github/workflows/release.yml`](../../.github/workflows/release.yml) 会依次完成：

1. 校验该提交位于 `main`，并确认四个 `sha-<12 位提交>` 镜像已在 GHCR。该提交的 Nightly 仍在运行时最多等待 30 分钟；没有在运行的 Nightly 时直接失败，并提示改给 Nightly 已发布镜像的提交打标签，或先在 `main` 上手动运行 Nightly；
2. 不重新构建，直接为四个镜像追加版本标签；
3. 创建 GitHub Release（带预发布后缀如 `-rc.1` 自动标记为 Pre-release）；
4. 若仓库 `production` Environment 配置了部署变量（`DEPLOY_HOST`、`DEPLOY_PORT`、`DEPLOY_USER`、`DEPLOY_PATH`、`DEPLOY_KNOWN_HOSTS`、`DEPLOY_SSH_KEY` 及可选跳板机 `DEPLOY_JUMP_*`），则经 SSH 自动发布：写入对应版本的 `compose.yaml` 与 `.env` 中的 `BOT_IMAGE_TAG`，拉取镜像（含固定版本的 `searxng`）、清理中断残留的替换容器，然后先对运行中的版本执行**安全停机**（`node dist/safe-shutdown.js --wait 15m --annotate`，见上文），再重建服务；新版本启动后自动继续暂停的工作。安全停机不阻塞发版：到达上限仍未暂停的工作、尚无该命令的旧版本或未运行的 `bot` 只在 Actions 中留下警告（逐条列出没暂停的工作），照常重建；部署在重建 `bot` 之前失败时，失败处理会解除旧 `bot` 的暂停。由于运行中的版本必须已经带有这个命令，包含安全停机的第一个版本发布时仍按原方式重建。

**服务器超时前提与容错边界**：

- 目标服务器必须安装 **GNU coreutils 的 `timeout`**（需支持 `15m`/`35m` 等时长后缀，缺失会以退出码 `127` 失败）。
- 远端命令限时：`docker compose pull` 最多 **15 分钟**，安全停机最多 **18 分钟**（等待上限 15 分钟），`docker compose up -d` 按配置与镜像变化重建服务，最多 **35 分钟**（覆盖 manager 最长 30 分钟启动宽限），随后等待 `bot` 健康检查最多 **85 分钟**（包含应用启动和恢复时间），全部计入 Deploy 步骤的 165 分钟预算内（任务上限 170 分钟）。
- 超时后先发 `SIGTERM`，30 秒宽限期未退出再发 `SIGKILL`：正常超时退出码为 **`124`**，触发宽限期强杀退出码为 **`137`**。核心常驻服务（`bot`、`manager`、`webhook`、`tunnel`）均启用 `init: true`，并在 `SIGTERM` 时主动清理空闲连接与限定排空时间，确保在 `stop_grace_period` 内自主退出而不触发 Docker `SIGKILL`。若某服务停止失败导致 `up -d --force-recreate` 中断，失败 `EXIT` trap 会在打印 `docker compose ps -a` 前兜底拉起处于 `created` 状态的规范入口容器（先 `webhook` 后 `tunnel`），避免公网进入 HTTP 530；部署中断或失败排查后，在 Actions 中对该 Release 运行直接 **Re-run failed jobs** 即可幂等恢复。
- 可通过 Actions → Release → Run workflow 手动运行只读 SSH 连通性预检（不发版、不改容器）。

## 4. 数据卷、备份与存储维护

### 关键数据卷

| 卷名 | 内容与重要性 |
| --- | --- |
| `bot-data` | 控制面轨迹文件 `trajectories/`、Webhook 正文 `webhook-bodies/`（每条被接受的投递一个文件，数据库只存位置与哈希）、角色意见箱 `feedback/`（明文 gzip 压缩 `.json.gz`）、共享 `blobs/`、文件同步对象缓存 `sync-blobs/`（可按权威卷重建的暂存与读透 CAS 缓存）、Git 镜像缓存、公开看板快照与**项目管理不可重建磁盘资产（`public-boards/report-assets/` 托管图片、`public-boards/report-archives/` 归档组件整包与 `.cas/`）**、飞书加密附件 `channel-resources/` 与历史浏览器证据 |
| `postgres-data` | 中心端两个库或节点端的 Manager 库。物理备份必须配套下列同一部署的数据库密码卷 |
| `database-keys-postgres`、`database-keys-bot`、`database-keys-manager` | 中心端超级用户及两个业务角色密码卷，需加密备份并限制访问 |
| `database-keys` | 独立计算节点的数据库密码卷，和该节点自身的 `postgres-data` 一起保管 |
| `bot-keys` | AES-256-GCM 加密主密钥（**丢了主密钥将无法解密任何已存凭据**） |
| `internal-keys` | 控制面与 manager 内部认证材料及部署 ID 种子 |
| `manager-data` | manager 轨迹文件与项目知识物理文件（`project-notes/` 及版本历史）；manager 状态（项目电脑、运行调用账本、轨迹索引、预编译镜像等）在 PostgreSQL 数据库 `bot_manager`，位于 `postgres-data` 卷 |
| `assistant-homes` | 群聊与管理助手电脑的持久 HOME，承载助手私有长期记忆（`~/memory/`）与跨轮个人/群文件（须纳入一致备份） |
| `agent-tools` | 受信任的第三方容器 Agent 统一工具卷（Claude Code、Codex、Antigravity CLI、iCode、WorkSwarm 及其受管 Node / `uv` 运行时与版本清单；内置 Pi 不在此卷）。各版本可并存 |
| `project-tools` | 按项目隔离的只读二进制工具快照卷（`/project-tools/<repository_id>/rev-<N>`，默认单项目配额 20 GiB、保留当前版本与最近 3 个回滚旧版，须纳入一致备份） |
| `skill-store` | 控制面按内容寻址物化的只读 Skill 卷（`projects/<repository_id>/sets/<hash>` 与 `service/sets/<hash>`，由每日保留与手动回收自动清理未引用旧集合，可随运行按需重建） |
| `model-gateway` | 控制面统一透传模型网关的 Unix Socket 运行时卷（`bot` 可写监听 `/run/model-gateway/gateway.sock`，`manager` 与所有项目/助手电脑只读挂载；纯运行时套接字卷，无需备份） |
| `runner-sockets` | `manager` 与容器内常驻 `runner/daemon.mjs` 通信的 Unix Socket 运行时卷（仅 `manager` 挂载并按每容器子路径挂入项目/助手电脑 `/run/bot-runner`，`bot`/`webhook`/`tunnel` 不挂载；纯运行时套接字卷，无需备份） |
| `tunnel-keys` | Cloudflare Tunnel token 文件 |
| `webhook-spool` | `webhook` 边缘网关专用的 GitHub Webhook 有界暂存卷（仅 `webhook` 挂载至 `/spool`，默认上限 64 MiB / 2000 条 / 24 小时 TTL；仅保存控制面短时重启期间待重放的校验后原始投递，不存放任何主密钥或业务凭据，无需纳入停写备份） |

### 备份与恢复要点

- **停写一致备份**。先安全停机并停止 `bot`、`manager`，独立节点另停 `node-agent`。保留完整的 `bot-data`、`manager-data` 和密钥卷，确保 `trajectories/`、`webhook-bodies/`、`feedback/`、`caretaking/`、`channel-resources/`、`public-boards/report-assets/`、`public-boards/report-archives/`、`bot-keys`、`internal-keys`、`manager-data`、`assistant-homes` 与 `project-tools` 来自同一次停写（`sync-blobs/` 仅为可重建的同步暂存/CAS 缓存，无需单独依赖其恢复权威业务数据）。`webhook-bodies/` 与 `caretaking/` 均须与控制面 PostgreSQL 数据库一起恢复：投递记录与仓库概览评估快照/目标定义在数据库内只保留轻量索引与路径哈希，只恢复数据库会导致快照校验失败；公开看板「项目管理」结构化周报与元数据（`public_board_report_settings`、`public_board_reports`）持久化于控制面 PostgreSQL，但其总评上传图片（`bot-data/public-boards/report-assets/`）与历史归档组件整包（`bot-data/public-boards/report-archives/`，含 `.cas/` 内容寻址硬链接库）无法从 GitHub 重建，**必须与控制面 PostgreSQL 数据库同批次一致备份与恢复**，仅恢复数据库会导致总评图片与历史归档组件访问 404。
- **物理备份与恢复**。再停止 `postgres`，确认数据库正常关闭。按上表分别保存中心端、各独立节点的数据卷和配套密码卷，记录 PostgreSQL 主版本及卷权限。恢复到同主版本的空环境，在首次启动 `key-init` 或 `postgres` 前还原整组卷及权限。缺少原超级用户密码时，重新生成的值无法登录旧集群，`db-init` 也就无法更新应用密码。缺卷应停止恢复，找回原凭据或使用逻辑备份。不要用新卷覆盖原件。
- **逻辑备份与恢复**。保持数据库运行和业务停写，在受保护的目录执行 `docker compose exec -T postgres pg_dump -U postgres -Fc bot > bot.dump` 和 `docker compose exec -T postgres pg_dump -U postgres -Fc bot_manager > manager.dump`，逐个确认成功。节点仅导出 `bot_manager`，用户为 `bot_manager`。恢复到新集群时，先还原业务文件和加密主密钥，中心端启动 `postgres` 并运行一次 `db-init` 创建角色和空库。分别执行 `docker compose exec -T postgres pg_restore -U postgres -d bot --exit-on-error --single-transaction < bot.dump` 和对应的 `-d bot_manager < manager.dump`。节点由其 Compose 初始化角色与空库，用 `-U bot_manager` 恢复节点自己的备份。
- **恢复验证**。在隔离环境核对两个库的迁移版本、保留源文件时的导入标记、任务和操作账本数量。中心端再次运行 `db-init`，确认应用角色连接、加密数据解密和轨迹抽样读取正常后再开放写入。
- **知识卷恢复（`note_move_uncertain`）**：若项目知识文件因异常移动进入 `note_move_uncertain` 只读保护，切勿手工删除 `.write-history` 里的 pending journal、改 file ID 或直接降级镜像。标准恢复步骤：① 停止该项目的任务派发、项目电脑与访问该卷的 manager 操作；② 对当前整个笔记卷（含 `.write-history`、历史索引与 blob）做只读备份；③ 选取移动前停写状态下生成的整卷备份，在同版 manager/runner 隔离环境中验证目录、正文与历史可读；④ 在停写状态下用验证过的完整备份替换原卷（备份后的新增改动对照第 ② 步通过正常保存接口补录）；⑤ 恢复同版服务并验证读正常后再开放写入。
- **全局存储与按天数清理（「系统设置 → 监控与存储 → 存储与清理」）**：超级管理员可查看整机/Launchpad/项目空间占比（含 `feedback/` 角色意见箱目录、`caretaking/` 仓库概览与看护目录、`sync-blobs/` 文件同步对象缓存目录与 `webhook-bodies/` Webhook 正文目录），配置轨迹文件、manager 重复正文（默认 2 天）、已完成/失败任务工作区（默认 1 天 / 7 天）、Webhook 正文、角色意见箱保留天数（`feedback_days`，默认永久保留，支持 1–3650 天，每日清理同步回收超过 1 小时的孤儿 `.json.gz`/`.tmp` 文件；`caretaking/` 同步随轨迹清理保留最新 60 次及受目标引用的快照并回收孤儿临时文件）以及 **项目知识 `.write-history` 保留策略**（默认每文件至少保留 50 个版本且保留最近 30 天，满足两者的并集并始终保留最新版本后安全清理孤立 blob）的保留参数；高频热表自带安全默认留存周期（即使轨迹与 Webhook 正文保留留空也会分批清理终态/过期记录，绝不删活跃记录：`dispatch_events` 中 `decided` 的 `subscription.check` 与 `filtered` 默认 7 天、其余终态 `decided` 默认 30 天并尊重更短配置，`webhook_inbox` 终态 3 天，`processed_deliveries` 去重回执 7 天，四类高频 CI 投递 `check_run`/`workflow_job`/`workflow_run`/`check_suite` 默认 3 天清正文、7 天在无 `webhook_inbox`/`dispatch_events`/`tasks.source_delivery_id` 活跃引用时安全删行并可通过 `BOT_CI_DELIVERY_PAYLOAD_DAYS` / `BOT_CI_DELIVERY_RETENTION_DAYS` 调整或置 `0` 关闭，`dispatch_threads` 与 `dispatch_failures` 在留空时按 30 天兜底（自动保护仍有活跃任务、开放 bot PR、未完成/失败事件或留存窗内近期事件的分派线程，避免只读过滤仓库的活跃线程被误删）并清理历史遗留 `%:event:subscription.check:%` 一次性空壳线程），而 `tasks`、`task_history`、核心业务 `deliveries` 记录（PR/Issue/评论/检视/Push/Release/安装等）、`task_logs`、`task_tools`、`model_requests`、`role_run_events` 等历史审计与账本表继续保持既有可选留存行为不变；每日清理与「立即回收」亦会同步清理超龄的 `memory_consolidation_runs` 记录（至少保留 90 天，不受较短 `trajectory_days` 截断），以及 `sync_conflicts`（30 天 / 单范围 1000 条上限）、超龄暂存/缓存 `sync_blob_refs`、已过期/吊销 7 天以上的 `sync_tokens` 与 `sync-blobs/` 中无引用对象及残留 `.tmp-*` 文件（删除项目或清空助手 HOME 时亦自动级联清理对应同步记录与无引用缓存对象）；项目电脑区域同步列出各未结束任务当前持有的工作区目录数（区分在用与待清理目录），便于定位长时间循环的任务；飞书群聊与私聊记录的保留天数及手工清理在「飞书会话」页（`#/conversations`）按会话配置（仅超管），存储页做汇总展示。存储页同时为超级管理员提供「运行阻塞与慢查询」诊断卡片（展示近 24 小时的事件循环阻塞、PostgreSQL 慢查询统计、脱敏 SQL 指纹及分派队列实时状态），当 `dispatch_events` 最老 `pending` 滞留超过 10 分钟或 `pending` 总数超过 500 时自动展示「分派队列积压告警」卡片、在超级管理员控制台任意页面顶部展示低噪声全局告警条（带待处理数、最老滞留时长与直达 `#/settings/storage` 入口，恢复后自动消失）、写审计日志并向绑定平台范围飞书私聊、且未关闭「接收平台告警」的活跃超级管理员推送告警（同一类告警对同一人默认每 4 小时最多一次，积压消退后自动清除，并向收到过该次告警的人发送恢复通知）；单项目「运行状态 → 最近的分派」（`#/projects/<id>/activity`）顶部亦同步显示本仓当前等待/处理中条数与最老等待时长。数据库明细提供两个库的大小、控制面连接数、临时文件、死锁、最大的表和待自动回收行数。
- **轨迹索引与存储页用量**：备份或切换 PostgreSQL 时，随数据库保留原有轨迹、Blob 与工具结果目录。升级前须在旧版本完成控制面的历史载荷外置。存储页的轨迹用量每 10 秒批量更新，异常停机可能丢失最后一次写入后的用量增量，已写入的批次重启后不会重复计入。
- **全平台夜间自动记忆整理（「系统设置 → 平台助手与记忆 → 夜间记忆整理」）**：默认全平台开启（默认窗口 `02:00`–`05:00`、`Asia/Shanghai`，支持跨零点窗口，最大并发默认 `2`，范围 `1–8`），纯控制面内部后台运行且固定使用 Pi 后端，覆盖全部已启用项目 `../notes/`、已绑定群聊助手 `~/memory/` 与有权限个人管理助手 `~/memory/`，状态与运行记录保存在 PostgreSQL 的 `memory_consolidation_state` / `memory_consolidation_runs` 表中；用量统一计入 `model_requests`，不进入用户定时任务，也不产生飞书消息或 GitHub 写入。
- **Agent CLI 工具卷（「系统设置 → 工作电脑与工具 → Agent CLI 工具卷」）**：仅超管可用，统一管理除内置 Pi 外的所有第三方容器 Agent（`Claude Code`、`Codex`、`Antigravity CLI`、`iCode`、`WorkSwarm`）：
  - **启动自动安装**：控制面启动时（`src/main.ts`）会在后台无阻塞检查工具卷，对尚未安装兼容版本且未被手动删除的 Agent 自动下载并校验摘要（Antigravity CLI 从官方 release manifest 校验 SHA-512，其余按官方 SHA-256 / integrity 校验）安装默认版本；失败原因与指数退避重试时间持久化保存在工具卷 `.state.json`，设置 `BOT_AGENT_TOOLS_AUTO_INSTALL=0` 可关闭自动安装。
  - **Antigravity CLI 安装**：按宿主机架构（`x64`/`arm64`）从官方清单（并附平台固定 SHA-512 兜底）下载静态 glibc 二进制包，提取并统一落地为 `/opt/agent-tools/antigravity_cli/<version>/bin/agy`；控制面在「系统设置 → 共享模型 → CLI 订阅账号」中直接复用该工具卷二进制执行无头 OAuth 登录、额度与模型列表查询（可选通过 `BOT_ANTIGRAVITY_CLI_BIN` 在本地开发/测试环境覆盖二进制路径）。
  - **按 Agent 安装 / 升级 / 删除**：页面按 Agent 分别提供「安装」「升级」「删除」按钮及按版本删除入口。运行中任务或角色会话正在使用的版本（含 Node/`uv` 运行时）受保护，修改或删除会返回 `409 agent_tool_version_in_use`；整项删除或删除最后一个版本会写入「已手动删除」标记，重启后不再自动重装，手动点击「安装」可恢复启用。
  - **WorkSwarm 隔离构建**：控制面下载并校验 `pyproject.toml`、`uv.lock` 与官方 wheel 摘要后，委托 `manager` 启动一次性隔离容器（仅挂载 `agent-tools` 卷，不接触主密钥、数据库或 `control` 网络）使用工具卷中的 `uv` 构建 Python 3.13.18 虚拟环境。

### iCode 与 WorkSwarm 说明与离线安装兜底

常规部署可直接通过启动自动安装或在「系统设置 → 工作电脑与工具 → Agent CLI 工具卷」一键安装/升级/删除 iCode 与 WorkSwarm；离线或无外网环境仍可使用 `scripts/install-acp-product.mjs` 作为兜底脚本。这个脚本只接受 `icode` 和 `workswarm`。

#### iCode

默认由控制面从官方 GitHub Release 下载并核对本架构 SHA-256（v0.36.0 对应上游提交 `78802f87d07f053fe560d680e4696c2bf322e2c2`）。离线包自带 Python 运行时：

| 架构 | 资产 | SHA-256 |
| --- | --- | --- |
| x86_64 | `icode-linux-x86_64-v0.36.0-offline.tar.gz` | `3688097aaa6fd2a6eed530e19fb6046a0e6d8d58ace4b07d8490bea18cef2e00` |
| aarch64 | `icode-linux-aarch64-v0.36.0-offline.tar.gz` | `3212c67b84d58eea1d515ce0b13e73e6efac5fbeb6ed7804ccee13cfc5a7865e` |

离线手动安装命令（在与项目电脑同架构且可写挂载 `agent-tools` 的容器中执行）：

```sh
node scripts/install-acp-product.mjs install --product icode --version 0.36.0 --archive ./icode-linux-x86_64-v0.36.0-offline.tar.gz
node scripts/install-acp-product.mjs select --product icode --version 0.36.0
```

升级时在控制台点击「升级」或安装平台已核验并记录哈希的新版本；不再需要时点击「删除」即可移除。安装状态可在「系统设置 → 工作电脑与工具 → Agent CLI 工具卷」与项目「角色配置」的后端可用性中查看，角色后端选用「iCode」。

如果项目电脑内的 iCode 不满足 ACP 握手要求，任务会暂停并等待处理。核对工具卷中选用的版本，重新安装受支持的离线包，然后重试任务。

v0.36.0 已在 x86_64 Docker 项目电脑验证。平台仅提供 HTTP MCP 和控制面统一透传模型网关，iCode 的交互式人工回答、stdio / SSE MCP、供应商订阅、仓库钩子及仓库自带 MCP 配置均不可用。项目角色选择 iCode 后使用该角色当前的文件和命令权限。实际模型与用量由运行记录和模型账本记录。

#### WorkSwarm

WorkSwarm `0.2.9` 固定至上游提交 `453dce3054babf7f3a7000c8e57e068de01d8d2e`，使用工具卷托管的 `uv` `0.13.9` 管理 Python `3.13.18`（[发布资产](https://github.com/openJiuwen-ai/jiuwenswarm/releases/tag/v0.2.9) · [锁文件](https://github.com/openJiuwen-ai/jiuwenswarm/blob/453dce3054babf7f3a7000c8e57e068de01d8d2e/uv.lock)）。常规部署下控制面自动下载并校验三文件合并摘要、官方 wheel SHA-256（`241ed07f9a23f989984b68474e2b5147ad6907323c92fb8d139be8da6705130f`）与 `uv.lock` SHA-256（`5db141a6503cc93fa27d6defc3a97aed121e3fbc65ea2d395789956680f48c6e`），再经 `manager` 一次性隔离容器完成虚拟环境构建。

离线手动安装兜底（目录中仅放该提交的 `pyproject.toml`、`uv.lock` 与 `workswarm-0.2.9-py3-none-any.whl`；若已有兼容的 Python `3.13.18` 可附加 `--python-executable`）：

```sh
node scripts/install-acp-product.mjs install --product workswarm --version 0.2.9 --source ./workswarm-release
node scripts/install-acp-product.mjs select --product workswarm --version 0.2.9
```

项目「角色配置」中可选 WorkSwarm，并查看已安装和当前选用版本。模型使用 Chat Completions 或 Anthropic Messages。容器内运行时会核对 ACP 握手报告版本。Gateway 0.1.0 启动时会启动定时调度器，平台不预置定时任务，Gateway 的创建接口仍可用且新建任务默认启用。

#### 通用容器 ACP 已删除

通用的「容器内 ACP」后端（`container_acp`）已删除（#1339），ACP 产品只保留 iCode 和 WorkSwarm。控制面不再读取 `BOT_ACP_PRODUCT`，可从 `.env` 中删除；安装脚本也不再提供通用 Python 产品的 `--preset` 安装和 `hash-source`。升级后选过 `container_acp` 的角色改为 Pi，启动日志写一行 `[migration:1339]` 计数。工具卷里已安装的 `/opt/agent-tools/acp/container_acp` 不再被读取，也不会被自动删除；确认不再需要后，在可写挂载 `agent-tools` 卷的容器中删除该目录即可。

## 5. 故障排查速查

- **任务失败或等待**：优先查看控制台任务详情页的「原因分类」与时间线（明确区分外部波动、GitHub 权限、模型配置、项目电脑、仓库内容与 Bot 自身故障）。
- **GitHub 限流与平台排队状态**：在「系统设置 → GitHub 接入」可同时查看「平台排队限流状态」（实时读写队列深度、近 1 分钟/1 小时请求与积分数值、近 60 分钟请求节奏与退让/截停趋势图、各凭据桶软上限水位进度图，点「刷新状态」纯读控制面不耗 GitHub 额度）与「GitHub 请求额度」（每个安装与 Token 账号的官方每小时剩余配额与重置时间，限流等待不消耗重试次数）。剩余配额不是每个响应都落库：额度用完、窗口重置或配额变化时立即记录，其余时候最多滞后 30 秒或配额的 1%。REST 请求记在 `core` 窗口，GraphQL 查询记在独立的 `graphql` 窗口，各自用完只挡住各自的请求；bot PR 兜底对账的定期读取主要消耗 `graphql` 窗口。
- **数据库索引、候选大载荷外置与通道保护**：
  - 升级启动后控制面自动补齐 `task_runs` 的 `operation_id`、`(lease_scope, status)` 与 `role_instance_id` 索引，避免任务量增长后出现高频 `[slow-sql]` 全表扫描；
  - 历史 `development_candidates` 表仅保留只读向后兼容（旧版本写入的超过 2 KiB 的 `files`、`snapshot_files`、`skipped_files` 已外置到 `bot-data` 共享 `blobs/` 目录，新版本 PR 交付统一走受控 `push_bot_branch` 不再写入全量文件快照）；
  - 每次运行的上下文与配置快照超过 2 KiB 时写入运行轨迹文件，数据库只留表头和定位串；
  - 任务候选里超过 2 KiB 的值（代码/文件产物的文件清单、报告文本、证据结果、`claims`）和任务输入里超过 2 KiB 的值（`context_files`、需求原文、Webhook 正文里的 Issue/PR/评论副本、上一轮结果等）存为共享 `blobs/` 下的内容寻址文件，数据库只留引用和查询要读的小字段；存量由最后一个 SQLite 版本的后台迁移（`task_records_files`、`tasks_context_files`、`task_history_candidates`、`task_records_bodies`、`task_history_candidate_bodies`、`tasks_input_values` 等阶段）分批搬出，切换到 PostgreSQL 前须等这些阶段走完，否则导入会拒绝并列出未完成的阶段；
  - 任务时间线里每次工具调用状态变化的 `operation` 记录只保存调用 id、当时的状态和是否已有结果，请求与结果从 `task_tools` 读取，不再在 `task_history` 里再存一份；
  - 被接受的 Webhook 正文超过 2 KiB 时每条存为 `bot-data` 下 `webhook-bodies/<项目>/` 中的一个文件，数据库只留哈希、大小、文件位置和事件列表要显示的几个字段；控制台事件详情读到的仍是收到的原文。Webhook 正文保留天数到期时删除对应文件，删除项目时一并删除该项目的正文目录；
  - 分派选项和续接记录通过投递 id 或内容哈希取回载荷。Webhook 正文按已配置的天数从投递归档到期，分派仍使用的字段由内容寻址存储保留，供在途任务及历史记录读取。
  - 相同的任务执行配置共用冻结的规则文件和角色配置文件。进行中的任务继续使用已冻结的配置。
  - 大型任务历史与检视更新的正文随 `bot-data` 内的 `blobs/` 持久化。
  - 验收预检自动按真实字节数跳过 >256 KiB 文件与二进制文件，`workspace_read` 对 >1 MiB 文件返回首尾预览与容器内可读路径（同时保留 manager 对 Docker API 的默认 4 MiB 响应上限保护）。
- **孤儿笔记卷与 `/readyz` 自愈**：删除仓库后若遗留仍挂载 `-notes` 卷的本部署已停止孤儿容器，manager 会在 `reclaimNotes`、`reclaimStaleNotes`（重连/读笔记/重启前）及项目删除流程中按容器实际挂载自动清理这些已停止容器与对应代次网络/资源后再删除笔记卷，使 `/readyz` 自动恢复 200；若仍有运行中容器挂载该卷，会拒绝误删并返回 `409 notes_volume_in_use`（`/readyz` 保持告警直到人为处理或容器停止）。
- **运行时健康观测与主动飞书告警**：控制面每 60 秒采样 Node/V8 内存、Linux `/proc/self/status`（`RssAnon`/`VmHWM`/`Threads`）与 `/proc/self/fd` 打开句柄数（非 Linux 自动降级为 `null`）、进程内关键队列/缓存水位，并巡检 `webhook_inbox`、`dispatch_events` 与 `issue_development_progress` 积压/死循环，同时联动事件循环卡顿风暴与严重慢 SQL（仅附脱敏 SQL 指纹）。任一指标触发阈值时自动向已绑定平台范围飞书私聊、且没有关闭接收的活跃超级管理员推送告警，并可在控制台「系统设置 → 监控与存储」（活跃告警在页顶跨页签置顶，「运行健康」页签展示 V8 堆环形水位、24 小时内存与阻塞/慢 SQL 交互趋势图、内部缓存水位条与实时诊断）查看。同一类告警对同一人默认每 4 小时最多推送一次，反复触发、持续告警和服务重启都共用这个间隔；恢复通知只发给收到过该次告警的人。每位超级管理员可在「运行健康」页签的「平台告警推送」里开关自己的接收（默认接收），关闭后已排队未发出的告警也不再发送。限流和开关只影响飞书推送，不影响告警判定、日志、审计和控制台状态。上述采样开关与阈值均由上表环境变量覆盖默认值，无需在控制台单独维护。
- **资源、队列与处理量监控（「系统设置 → 监控与存储」，仅超级管理员）**：页内分「主机与容器」「队列与吞吐」「运行健康」「存储与清理」四个标签页，前两个监控标签共享近 6 小时、近 24 小时和近 7 天时间范围并每分钟自动更新：
  - **主机与容器**：顶部汇总宿主机 CPU/内存、活跃容器/运行任务与磁盘健康概览；各计算节点展示 CPU 使用率、已用内存与 1 分钟系统负载的面积/峰值曲线（负载图标出核数参考线）；工作容器提供内存与 CPU 占用横向排行条、点击联动的容器详情双曲线及带迷你走势的明细表。助手电脑合计为一行，不显示属于谁；没有运行的项目容器单独列出名称。
  - **队列与吞吐**：上方展示运行任务、入站消息、Webhook 处理、任务成功率（配环形图）与平均耗时 KPI；消息队列以 4 张带迷你趋势线的交互状态卡（Webhook 收件、事件分派、飞书消息、等待执行的任务）联动聚焦展示积压长度与最久等待双曲线（接近阈值时标出告警线，并支持一键展开全部 4 条队列对比）；消息与任务处理量以端到端分流比例条配合 6 组堆叠柱状图呈现入站、处理、分派与任务结束量。
  - 每分钟采样一次，每 5 分钟保存一行，保留 7 天，发版和重启后曲线继续。控制面停止期间没有资源和队列数据，图中断开。某个计算节点离线或读取失败时，页面在该节点处写明原因，其整机与容器保留上次读到的当前值并注明时间，其他节点、队列与处理量不受影响；只有容器列表读取失败时，整机数据照常更新。这些当前值保存在内存中，控制面重启后要等该节点再次读到才会显示。停止不超过 1 小时的，期间到达的消息计入恢复后的第一段。升级到带有此功能的版本后从零开始积累，之前结束的任务不计入。
- **服务日志与健康检查**：
  ```sh
  docker compose -p bot logs --since 1h bot       # 控制面：事件循环卡顿 [stall]、慢 SQL [slow-sql]、对账与任务异常
  docker compose -p bot logs --since 1h manager   # 虚拟电脑：Docker 失败、恢复失败与资源异常
  ```
  控制面 `/healthz` 检查数据库健康，`/readyz` 额外核对 manager 连通性与孤儿笔记卷阈值。

## 6. 在线分派成功率取证

目标：在线 webhook 事件的分派成功率在滚动 7 天窗口内 ≥ 99.9%，24 小时窗口低于 99.5% 时告警。指标定义见[事件分派、通用任务引擎与交付验收](../design/dispatch-and-tasks.md#在线分派成功率dispatch-success-rate1)。

仓库和 CI 不产生生产数字。在生产数字由运维按下文取出并记录之前，这一项的状态是**未测量**；控制台、文档和报告都不得用估算值代替实测值。

### 取数

两种方式给出相同的数字，任选其一。两种方式都只读。

- **管理接口**：需要超级管理员权限。以超级管理员登录控制台，用该登录会话在服务器本机请求，`until` 取窗口结束时间（ISO 8601）：

  ```sh
  curl -fsS -H "Cookie: bot_session=<超级管理员的会话令牌>" \
    "http://127.0.0.1:8791/api/dispatch/success-rate?window=7d&until=2026-12-25T00:00:00.000Z" \
    | tee dispatch-success-rate-7d-2026-12-25.json
  ```

  `window` 取 `7d` 或 `24h`，省略时为 `7d`。省略 `until` 时以当前时间为窗口结束；复算之前测量过的窗口时要传入原来的 `until`。
- **直接查询数据库**：需要对控制面数据库的只读访问。下面的语句与接口使用同一个定义，仓库清单取自 `repositories`：

  ```sh
  psql "<控制面数据库连接串>" -X -v ON_ERROR_STOP=1 \
    -v since='2026-12-18T00:00:00.000Z' -v until='2026-12-25T00:00:00.000Z' <<'SQL'
  BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
  WITH online AS (
    SELECT e.* FROM dispatch_events e
    JOIN repositories r ON r.id = e.repository_id
    WHERE e.delivery_id IS NOT NULL AND e.source = 'github' AND e.type <> 'subscription.check'
  ), outcome AS (
    SELECT e.id, e.state,
           CASE WHEN e.state = 'decided' THEN coalesce(e.decided_at, e.created_at)
                ELSE coalesce((SELECT max(f.created_at) FROM dispatch_failures f WHERE f.event_id = e.id), e.created_at) END AS at
    FROM online e
  )
  SELECT
    (SELECT count(*)::int FROM outcome WHERE state = 'decided' AND at >= :'since' AND at < :'until') AS numerator,
    (SELECT count(*)::int FROM outcome WHERE state = 'failed' AND at >= :'since' AND at < :'until') AS failed,
    (SELECT count(*)::int FROM outcome WHERE state = 'failed' AND at >= :'since' AND at < :'until'
       AND NOT EXISTS (SELECT 1 FROM dispatch_failures f WHERE f.event_id = outcome.id)) AS failed_without_failure_record,
    (SELECT count(*)::int FROM online e WHERE e.state = 'dispatching' OR (e.state = 'pending' AND e.attempts >= 1)) AS in_flight,
    (SELECT count(*)::int FROM dispatch_failures f JOIN online e ON e.id = f.event_id
       WHERE f.created_at >= :'since' AND f.created_at < :'until') AS attempt_failures;
  COMMIT;
  SQL
  ```

  成功率为 `numerator / (numerator + failed)`。

### 证据格式与记录模板

接口返回的 JSON 原样保存为证据；用 SQL 取数时把结果整理成下表的字段。每次取数按下面的模板记录，并附到对应的交付记录里。

| 字段 | 含义 |
| --- | --- |
| `definition` | 指标定义版本，当前为 `dispatch-success-rate/1` |
| `window` | 窗口长度以及起止时间 `since`、`until` |
| `generated_at` | 取数时间 |
| `repositories` | 覆盖的仓库数 |
| `numerator`、`denominator` | 分子与分母 |
| `success_rate` | 成功率，保留 6 位小数；`null` 表示窗口内没有在线事件 |
| `failed`、`failed_without_failure_record` | 失败事件数，其中按创建时间兜底归入的数量 |
| `in_flight` | 取数时仍在处理中的事件数 |
| `attempt_failures` | 窗口内记录的失败尝试数，只用于诊断 |
| `target.met` | 7 天窗口是否达到 99.9% |
| `alert.breached` | 24 小时窗口是否低于 99.5%；其他窗口为 `null` |

```text
窗口：<window.name>，<window.since> 至 <window.until>
取数时间：<generated_at>
定义版本：<definition>
仓库数：<repositories>
分子 / 分母：<numerator> / <denominator>
成功率：<success_rate>，达到 99.9% 目标：<target.met>
失败事件：<failed>，其中按创建时间兜底：<failed_without_failure_record>
在途事件：<in_flight>
失败尝试：<attempt_failures>
取证人：<姓名>，日期：<YYYY-MM-DD>
```

`success_rate` 为 `null` 时记为「未测量」，不记为 100%。一个窗口内的在途事件全部结束后数字才稳定；复算时传入原来的 `until`，稳定后的窗口每次得到相同的数字。
