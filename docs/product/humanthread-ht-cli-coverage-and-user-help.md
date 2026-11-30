# HumanThread `ht` 命令覆盖范围审计与用户帮助文档

状态：已确认（2026-10-11）

审计日期：2026-10-11

审计对象：`@humanthread/ht-cli`、`ht --help`、现有帮助中心“ht 命令行”章节、CLI 发布包和本地 Loop 配置链路

审阅结论：用户已确认本文档。当前批准范围为先补齐 CLI 包内用户说明和 npm 发布元数据，并将现有 `0.1.2` 发布到 npmjs；审计中列出的 `attach`、Runtime 管理和 MCP 子命令不纳入本轮实现。

## 一、结论摘要

本次审计从用户任务出发核对 `ht`，结论如下：

1. **实际命令名没有遗漏。** 当前可执行 CLI 只提供 `login`、`init`、`doctor`、`repair`、`migrate`、`worker run` 六个操作命令，以及 `help`、`version`。现有帮助中心的命令名覆盖了这八个入口。
2. **用户闭环不完整。** 当前仓库有 CLI 发布包和上传工具，但产品中没有公开的 CLI 安装入口或用户安装说明；同时没有 `logout`、`whoami/status`、`attach`、升级或服务管理命令，用户登录、换机、换账号和卸载时缺少完整路径。
3. **设计稿与实现存在明显差异。** 开发模式和 Local Agent 设计引用了 `ht attach`、`ht runtime list|detect|install|login`、`ht mcp serve`，但当前命令解析器均不支持，实际执行会返回 `invalid_arguments: Unknown ht command`。
4. **现有帮助说明有事实错误。** “所有命令都支持 `--json`”不成立，`ht worker run --json` 会接受参数但不会输出 JSON；`init` 的更新边界、生成文件、项目切换规则、会话存储位置、退出登录和 Worker 前置条件也说明不足。
5. **`ht` 当前更适合已接入项目仓库的开发/运维用户。** 它负责本地 Loop 结构同步、自检、有限修复/迁移和常驻 Worker。它不是通用任务 CLI，不是项目创建工具，也不是完整的 Local Agent 运行时管理器。

## 二、当前实际命令面

以构建后的 `ht --help` 输出为准：

```text
Usage:
  ht login --email <email> [--password-stdin] [--json]
  ht init [--project <projectId>] [--json]
  ht doctor [--json]
  ht repair --stage <loop-id>/<subloop-id> [--json]
  ht migrate --stage <loop-id>/<subloop-id> [--json]
  ht worker run --platform-url <url> --pool-token-env <ENV_NAME> --state-dir <absolute-path> [--json]
```

| 命令 | 实际用途 | `--json` | 运行位置与前置条件 |
| --- | --- | --- | --- |
| `ht login` | 登录账号、注册/授权 CLI 设备并保存本地会话 | 是，仅输出 `{ ok, baseUrl }` | 可在任意目录运行；非交互环境必须使用 `--password-stdin` |
| `ht init` | 拉取项目可见的已发布 Loop，生成/对账本地结构与配置向导 | 是 | 必须位于 Git 根目录内；必须是已登录、可访问目标项目的账号 |
| `ht doctor` | 校验本地 manifest、lock、CONFIGURATION.md、可达 Stage Package 和 `configured` 状态 | 是 | 必须位于 Git 根目录内，且项目已经 `init` |
| `ht repair` | 重新创建被 lock 标记为 `missing` 的 v2 Stage 骨架 | 是 | 必须位于 Git 根目录内；阶段必须处于 `missing` |
| `ht migrate` | 对处于 `migration_required` 的 v1 Stage 做显式迁移 | 是 | 必须位于 Git 根目录内；只处理 v1 进入 v2 的指定阶段 |
| `ht worker run` | 以前台常驻进程注册 Worker Pool、认领指派并执行 Loop | 参数被接受但当前不生效 | 可在任意目录运行；需要 Pool Token、平台 URL 和绝对状态目录 |
| `ht help` / `--help` / `-h` | 打印固定 usage | 不适用 | 无 |
| `ht --version` / `-v` | 输出 CLI 包版本 | 不适用 | 无 |

补充事实：

- `ht version` 不是有效子命令，应使用 `ht --version` 或 `ht -v`。
- 发布包同时包含两个 bin：`ht` 和 `ht-run`。`ht-run` 是独立的兼容包装器，不出现在 `ht --help` 中，不应把它当成普通用户的 `ht` 命令。
- 发布包要求 Node.js 22 或更高版本。

## 三、用户任务覆盖矩阵

状态定义：

- **已覆盖**：用户可以通过当前 `ht` 完成主要动作。
- **部分覆盖**：只能在特定条件下完成，或必须依赖 Web、Desktop、Shell 和集群工具。
- **未覆盖**：当前没有实现入口，帮助文档应明确不要提供虚假命令。
- **需纠正**：能力存在，但现有说明不准确或不完整。

| 用户任务 | 覆盖状态 | 当前能力与主要缺口 |
| --- | --- | --- |
| 安装和升级 CLI | 未覆盖 | 仓库可构建、上传 CLI 发布包，但产品没有公开安装页、安装脚本或已验证的升级命令 |
| 登录平台 | 已覆盖 | `ht login` 支持交互输密码和非交互 `--password-stdin` |
| 切换私有化部署地址 | 部分覆盖 | 支持 `HT_API_BASE_URL` 或已有会话的 `baseUrl`，但帮助中心没有说明 |
| 查看当前登录账号、设备和会话 | 未覆盖 | 没有 `whoami`、`status` 或登录态检查命令 |
| 退出登录、撤销当前 CLI 会话 | 未覆盖 | 服务端有 Desktop 会话撤销接口，但 CLI 没有 `logout`，用户只能删除本地会话文件或在 Web 安全页操作 |
| 切换账号 | 未覆盖 | 再次 `ht login` 会覆盖本地会话，但没有账号切换提示和显式确认 |
| 初始化项目本地 Loop 结构 | 已覆盖 | `ht init` 可生成和增量同步项目结构 |
| 首次明确选择项目 | 部分覆盖 | 只有首次无 manifest 时 `--project` 生效；已有 manifest 时继续使用其中的项目 |
| 新设备或新 clone 接入已有项目 | 未覆盖 | 设计稿写的是 `ht attach`，实现中没有该命令 |
| 拉取项目 Loop 目录并查看同步结果 | 部分覆盖 | `ht init --json` 返回同步结果，但没有独立的 catalog/list 命令 |
| 检查本地结构是否可运行 | 已覆盖，范围有限 | `ht doctor` 检查本地结构；它不检查平台在线、账号有效、项目 Loop 是否变更、Git/模型/Worker 是否可用 |
| 修复缺失 Stage | 部分覆盖 | 只支持 lock 状态为 `missing` 的 Stage，且只重建骨架并把状态改为 `unconfigured` |
| 修复损坏或已部分删除的已配置 Stage | 未覆盖 | 现有文件不会被覆盖；应通过 Git 恢复或人工修复 |
| 迁移 v1 Stage 到 v2 | 部分覆盖 | `ht migrate` 只处理明确的 v1 `migration_required` Stage，迁移后还要执行 `ht init` |
| 检测和安装 Codex/Claude Runtime | 未覆盖 | 设计中的 `ht runtime list/detect/install/login` 尚未实现 |
| 启动 MCP Server | 未覆盖 | 设计计划中的 `ht mcp serve` 尚未实现；用户 MCP 仍在 Web 设置页配置 |
| 直接运行一次任务或本地命令并回写状态 | 未覆盖在 `ht` 中 | 发布包另有 `ht-run`，但它是独立兼容工具，不是 `ht` 子命令 |
| 运行 Linux Worker | 已覆盖 | `ht worker run` 支持常驻注册、认领、执行、心跳和结果回写 |
| 创建 Worker Pool 和启动 Token | 未覆盖 | 必须先在 Web 设置或项目 Worker 页面创建；CLI 只消费 Token |
| Worker 服务化、开机启动、升级、状态、停止 | 未覆盖 | CLI 只运行前台进程；服务化需 Docker、Kubernetes、systemd 等外部工具 |
| 查看 Worker 本地健康状态 | 部分覆盖 | Worker 内置 `/healthz` 和 `/readyz`，但没有 `ht worker status` |
| CI/自动化调用 | 部分覆盖 | `login/init/doctor/repair/migrate` 支持 JSON；`worker run` 是常驻进程且当前忽略 `--json` |
| 会话和凭据安全 | 部分覆盖 | CLI 会话写入权限 `0600` 的本地文件；但产品缺少显式退出、轮换和本地清理说明 |

## 四、现有帮助说明需要纠正的内容

### 4.1 “所有命令都支持 `--json`”不准确

实际支持 JSON 输出的命令是：

- `ht login --json`
- `ht init --json`
- `ht doctor --json`
- `ht repair --json`
- `ht migrate --json`

`ht worker run --json` 虽然能通过参数解析，但当前实现不读取该字段，也不会输出一个 JSON 文档。Worker 命令是常驻进程，故障仍通过 stderr 文本和退出码报告。

### 4.2 `ht init` 不是普通意义上的“项目创建”

- 目标项目必须已存在于 HumanThread，并已被当前账号访问。
- 首次执行才要求 `--project <projectId>`；已有 `humanthread.yaml` 或已生成 manifest 时，CLI 会继续使用原项目。
- 如果向已初始化仓库传入另一个项目，CLI 不会切换项目，而是以原 manifest 项目调用平台。
- 如果本地 manifest 与平台返回项目不一致，会返回 `project_identity_mismatch`。
- 重复执行会增量补充对账结果，但生成文件会更新；项目拥有的文件不会被覆盖。不要把它描述成“完全不会修改任何文件”。

### 4.3 `ht repair` 和 `ht migrate` 的范围不能扩大解释

- `repair` 不是通用自我修复。只有 lock 将 Stage 标记为 `missing` 时才可执行；它只会补回骨架文件，不会还原丢失的项目规则正文。
- `repair` 完成后 Stage 会回到 `unconfigured`，必须重新完成配置并设置 `configured: true`。
- `migrate` 不是一般升级命令。它只读取 v1 lock、只处理 `migration_required` Stage，并拒绝覆盖已有 v2 文件。
- 迁移成功后会返回 `requiresInit: true`，用户还需要运行 `ht init`。

### 4.4 `ht doctor` 是本地结构门禁，不是完整环境检测

`ht doctor` 当前主要检查：

- manifest 和 lock 是否存在、可解析；
- `.humanthread/CONFIGURATION.md` 是否与当前 manifest/lock 一致；
- 可达 Stage 是否在 lock 中存在；
- Stage Package 必需目录和文件是否齐全；
- YAML/JSON Schema/Skill/Resource 引用是否有效；
- 可达 Stage 是否 `configured: true` 且填写了 `businessGoal`。

它当前不检查：

- 登录会话是否仍有效；
- 平台是否在线或项目 Loop 是否已更新；
- Git 凭据、模型站点、API Key 或推理参数是否可用；
- Worker Pool、镜像、集群或运行时依赖是否就绪；
- Desktop/Local Agent 是否已安装或已登录。

因此 `ht doctor` 通过只代表本地 Loop 结构可运行，不代表整条执行链可运行。

### 4.5 本地文件清单不完整

现有帮助中心只列出 `.humanthread/` 下少量文件。当前 `ht init` 可能涉及：

- `humanthread.yaml`：项目级约束清单，首次创建，之后保留项目内容；
- `.humanthread/structure/manifest.json`：平台目录投影；
- `.humanthread/structure/lock.json`：本地物化状态与版本；
- `.humanthread/CONFIGURATION.md`：可再生配置向导；
- `.humanthread/loops/<loop-name>--<loop-id>/loop.yaml`：Loop 结构快照；
- `.humanthread/loops/.../subloops/<label>--<subloop-id>/`：Stage Package，包含 `stage.yaml`、`agents.yaml`、`prompts/`、`resources/`、`rules/`、`schemas/`、`skills/`、`templates/`；
- `CLAUDE.md`：CLI 只维护带 `HUMANTHREAD:SKILLS` 标记的受控区块；
- `.agents/skills/<skill-key>/SKILL.md`：项目 Skill 的权威源，由项目用户维护，不由 `ht init` 自动生成正文。

### 4.6 会话与安全说明缺失

- 默认会话文件为 `$XDG_CONFIG_HOME/humanthread/cli-session.json`，未设置 `XDG_CONFIG_HOME` 时使用 `~/.config/humanthread/cli-session.json`。
- 文件权限为 `0600`，但其中包含 Access Token 和 Refresh Token。
- 没有 `ht logout`。用户当前需要删除本地会话文件，或从 Web 的登录设备/安全页面撤销对应 Desktop 会话。
- 非 TTY 环境必须使用 `--password-stdin`，不要把密码直接写到命令行参数或日志中。

### 4.7 `ht worker run` 的用户前置条件写得太弱

只执行 `ht worker run` 不会创建任何平台资源。用户必须先在 Web 中完成：

1. 创建并启用 Worker Pool；
2. 生成或获取 Pool 启动 Token；
3. 把目标项目绑定到该 Pool；
4. 为项目选择可用的 Worker 镜像和运行配置；
5. 用 Secret 或环境变量把 Token 注入执行环境。

此外：

- `--pool-token-env` 只指定环境变量名，不把 Token 本身放进命令行；
- `--state-dir` 必须是绝对路径，并应在重启之间持久化；
- 进程以前台方式运行，通过 `SIGINT` 或 `SIGTERM` 停止；
- `--json` 当前没有实际效果；
- CLI 不负责安装 systemd、Docker 或 Kubernetes 服务。

### 4.8 `ht-run` 不属于 `ht`，需要明确标记

发布包中仍包含 `ht-run`：

```text
ht-run --task <taskId> --project <projectId> --workflow <workflowId> -- <command> [...args]
```

它需要 `HUMANTHREAD_API_TOKEN`，用于执行命令并向旧任务报告状态。它不在 `ht --help` 中，也不是当前产品流程推荐的用户入口。若保留兼容，应在发布说明中标记为“兼容/内部工具”；若不保留，应停止在帮助文档中暗示 `ht` 可以执行任意任务。

## 五、用户帮助文档

### 5.1 `ht` 适合做什么

`ht` 适合已经登录 HumanThread、需要把平台 Loop 结构同步到 Git 仓库并维护本地配置的用户：

- 登录 CLI 并建立设备会话；
- 在 Git 仓库内初始化或增量同步项目 Loop 结构；
- 检查本地 Stage Package 是否完整、已配置并可运行；
- 重建被明确标记为缺失的 Stage 骨架；
- 对明确的 v1 Stage 执行受控迁移；
- 以前台常驻进程运行 Linux Worker。

以下事情当前不应交给 `ht`：

- 创建 HumanThread 项目；
- 创建 Worker Pool 或读取 Pool Token；
- 创建、编辑、发布或绑定 Loop；
- 安装 Codex/Claude Runtime；
- 作为 MCP Server 启动；
- 通用任务管理、状态查询或任意命令执行；
- 自动安装为系统服务或自动升级。

### 5.2 前提条件

使用前确认：

1. 本机已安装 Node.js 22 或更高版本；
2. 本机可以执行 `git`；
3. 已有 HumanThread 账号，并且账号可以访问目标项目；
4. 目标项目已经在平台创建，并绑定至少一条启用的项目 Loop；
5. 私有化部署已通过 `HT_API_BASE_URL` 或登录配置指向正确站点；
6. 运行 Worker 时，已在 Web 创建 Worker Pool、启动 Token、项目绑定和 Worker 镜像配置。

### 5.3 安装现状

当前仓库提供可发布的 npm 包，发布内容包含：

- `ht`；
- `ht-run`；
- Node.js 22 运行时要求；
- 自包含的 `dist/`，没有 workspace 依赖。

仓库内可用于构建发布包：

```bash
pnpm --filter @humanthread/ht-cli package:release
```

发布包位于 `packages/cli-wrapper/release/humanthread-ht-cli-<version>.tgz`。

**当前缺口：** 产品没有公开的 CLI 下载页、一行安装脚本或面向用户的升级命令。设计文档中提及的 `humanthread.cn` 安装入口在当前代码中未找到。因此，在安装入口补齐和验证前，不应在帮助中心提供 `curl ... | sh` 或 `npm install -g ...` 等未经发布验证的命令。

### 5.4 第一步：登录

官方部署：

```bash
ht login --email you@example.com
```

私有化部署：

```bash
export HT_API_BASE_URL=https://your-humanthread.example.com
ht login --email you@example.com
```

非交互环境：

```bash
printf '%s\n' "$HUMANTHREAD_PASSWORD" | ht login \
  --email you@example.com \
  --password-stdin \
  --json
```

登录成功后，CLI 会话保存在：

```text
${XDG_CONFIG_HOME:-~/.config}/humanthread/cli-session.json
```

该文件包含访问凭据，权限应为 `0600`。不要提交到 Git、复制到文档或粘贴到聊天中。

当前没有 `ht logout`。退出或撤销时：

1. 从 Web “设置 → 安全/登录设备”中撤销对应的 `HumanThread CLI` 设备或会话；
2. 在本地删除 `cli-session.json`；
3. 下次使用前重新执行 `ht login`。

### 5.5 第二步：初始化项目

在目标 Git 仓库的根目录执行：

```bash
ht init --project project_xxxxxxxx
```

已有结构时：

```bash
ht init --json
```

不要向已初始化仓库传入另一项目并期待切换。CLI 会以 manifest 中的项目为准；确需切换项目时，应在受控流程下重新建立工作树或清理并重新初始化。

初始化完成后先阅读：

```text
.humanthread/CONFIGURATION.md
```

然后按向导完成：

1. 在 `humanthread.yaml` 和项目指令文件中维护全局约束；
2. 在每个 Stage 的 `stage.yaml` 中写业务目标、输入范围、命令权限和阻断路径；
3. 在 `rules/`、`prompts/`、`resources/`、`schemas/`、`templates/` 中补齐阶段配置；
4. 在 `.agents/skills/<skill-key>/SKILL.md` 维护项目 Skill，并在 `skills/index.yaml` 中选择；
5. 设置 `stage.yaml` 的 `configured: true`；
6. 运行 `ht doctor` 验证。

### 5.6 第三步：检查和修复

自检：

```bash
ht doctor
ht doctor --json
```

退出码：

| 退出码 | 含义 |
| --- | --- |
| `0` | 命令完成；对 `doctor` 表示 `ready: true` |
| `1` | 参数、认证、Git 仓库或命令执行失败 |
| `2` | `doctor` 完成，但本地 Loop 结构尚未 ready |

只有 lock 将 Stage 标记为 `missing` 时才能修复：

```bash
ht repair --stage <loop-id>/<subloop-id> --json
```

修复后 Stage 会回到 `unconfigured`。重新填写并设置 `configured: true`，再运行 `ht doctor`。

只有 v1 Stage 被标记为 `migration_required` 时才能迁移：

```bash
ht migrate --stage <loop-id>/<subloop-id> --json
ht init --json
ht doctor
```

`--stage` 使用稳定 ID，不是显示名称或文件路径。

### 5.7 第四步：运行 Linux Worker

先在 Web 中创建 Pool、Token 和项目绑定，然后把 Token 放入 Secret 或环境变量。示例假设环境变量名就是 `HT_WORKER_POOL_TOKEN`：

```bash
export HT_WORKER_POOL_TOKEN='<Pool 启动 Token>'
export HT_WORKER_POOL_NAME='<Pool 显示名>'

ht worker run \
  --platform-url https://www.humanthread.cn \
  --pool-token-env HT_WORKER_POOL_TOKEN \
  --state-dir /var/lib/humanthread
```

常用可选环境变量：

| 变量 | 用途 |
| --- | --- |
| `HT_WORKER_POOL_NAME` | 可选标签校验；填写时必须与 Token 所属 Pool 显示名一致 |
| `HT_WORKER_INSTANCE_ID` | 同一 Pool 内实例标识，未填写时使用主机名 |
| `HT_MAX_CONCURRENT_RUNS` | 最大并发，默认 `1`，范围 `1–128` |
| `HT_WORKER_HEALTH_PORT` | Worker 健康端口，默认 `8080` |
| `HT_WORKER_RUNTIME` | `docker` 或 `kubernetes`，影响共享存储与锁模式 |
| `HT_WORKER_TASK_GROUP_NAME` | Kubernetes 共享任务组标识 |
| `HT_WORKER_CAPABILITIES` | JSON 对象，声明 Worker 能力 |
| `HT_ENVIRONMENT_CONFIG_VERSION` | 项目环境配置版本，用于注册校验 |
| `HT_GPU_CONCURRENCY` / `HT_UNITY_BUILD_CONCURRENCY` | 资源并发限制 |
| `HT_LIVE_SESSION_JOURNAL_RETENTION_DAYS` | 本地 Live Session journal 保留天数，默认 `30` |
| `HT_WORKER_TASK_ROOT` | 共享任务目录，Kubernetes 场景使用 |
| `HT_GIT_USERNAME` / `HT_GIT_TOKEN` 或 `HT_GIT_SECRET` | 私有仓库拉取和推送凭据 |
| `GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL` | Worker 提交身份 |

健康检查：

```bash
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8080/readyz
```

停止：

```bash
kill -TERM <worker-pid>
```

不要在同一个状态目录上并行运行多个互不协调的 Worker 实例。Kubernetes 共享状态场景应使用 Web Worker 部署页生成的 Deployment 和 HPA 配置，并设置 `HT_WORKER_RUNTIME=kubernetes`。

### 5.8 本地生成和必须提交的内容

| 路径 | 所有者 | 建议 |
| --- | --- | --- |
| `humanthread.yaml` | 项目 | 必须提交，用于全局约束 |
| `.humanthread/structure/manifest.json` | CLI 生成 | 提交，用于同步基线 |
| `.humanthread/structure/lock.json` | CLI 生成 | 提交，用于物化状态校验 |
| `.humanthread/CONFIGURATION.md` | CLI 生成 | 提交或按仓库策略生成，禁止写入凭据 |
| `.humanthread/loops/**/loop.yaml` | CLI 生成 | 提交，不要手工伪造 |
| `.humanthread/loops/**/subloops/**` | 项目维护 | 提交，保留规则、Prompt、Schema、Skill 选择 |
| `.agents/skills/**` | 项目维护 | 提交；Skill 唯一权威源 |
| `CLAUDE.md` 受控区块 | CLI 维护 | 区块外内容保留，不要手工改标记 |
| `cli-session.json` | 用户本机 | 禁止提交、禁止备份到共享位置 |
| Worker 状态目录 | 执行机 | 持久化，禁止多个实例随意共享 |

### 5.9 常见错误

| 错误码 | 常见原因 | 用户处理 |
| --- | --- | --- |
| `invalid_arguments` | 缺少参数、URL 非法、`--state-dir` 不是绝对路径 | 对照 `ht --help` 修正 |
| `git_project_required` | 在非 Git 目录运行 `init/doctor/repair/migrate` | 切换到仓库根目录 |
| `project_identity_required` | 首次 `init` 未传 `--project` | 传入目标项目 ID |
| `project_identity_mismatch` | 本地项目与平台返回项目不一致 | 停止切换，确认工作树和项目绑定 |
| `authentication_required` | 未登录、会话过期、Worker Token 环境变量为空 | 重新登录或注入正确 Secret |
| `project_not_initialized` | 未执行 `init` | 先执行 `ht init` |
| `local_structure_invalid` | manifest/lock 损坏，或对该版本不适用 | 先用 Git 恢复；v1 使用 `ht migrate` |
| `migration_required` | v1 Stage 需要显式迁移 | 对指定 Stage 执行 `ht migrate` |
| `stage_not_found` | Stage ID 或 Loop ID 写错 | 从 lock/CONFIGURATION.md 读取稳定 ID |
| `stage_not_missing` | 尝试 repair 并非 `missing` 的阶段 | 改用 Git 恢复或人工修复 |
| `migration_not_required` | v2 或无需迁移的 Stage 被执行 migrate | 删除错误调用，检查当前 lock |
| `workspace_scope_denied` | 路径越界或存在符号链接 | 恢复到仓库内普通文件路径 |
| `claude_managed_block_invalid` | `CLAUDE.md` 标记重复或残缺 | 手工保留一份完整受控区块 |
| `configuration_required` | Worker 缺少成对的 Git 凭据或运行配置 | 补齐 Secret/环境变量 |

## 六、用户视角审阅

### 6.1 第一次使用的用户

**能完成：** 如果已经拿到 CLI 包，用户可以用邮箱密码登录、在 Git 项目中执行初始化，并按配置向导补齐 Stage。

**主要阻力：** 用户拿不到一个产品化安装入口，帮助中心也没有给出经过发布的安装步骤。即使用户已经安装，帮助中心还会暗示所有命令支持 JSON，并把 `init` 描述得比实际更简单。

**建议：** 在 P0 先补齐公开安装与升级路径，并把实际支持 JSON 的命令、Node 版本和会话存储位置写清楚。

### 6.2 新设备或新 clone 的用户

**能完成：** 如果 clone 中已经包含 `humanthread.yaml` 和 `.humanthread/`，用户可以登录后直接执行 `ht init --json` 对账。

**主要阻力：** 设计承诺的 `ht attach` 不存在；用户不知道“重新 init”是否会覆盖本地文件，也不知道如何正确绑定当前设备。

**建议：** 要么实现并验证 `ht attach`，要么明确变更设计：新 clone 使用 `ht init`，并写清不会覆盖的项目文件。

### 6.3 日常开发者

**能完成：** `init/doctor/repair/migrate` 的命令链清楚，错误码可以指导恢复到 Stage 骨架。

**主要阻力：** `repair` 不会恢复已经配置过的规则；`migrate` 后必须再次 `init`；`doctor` 不验证平台在线和凭据，用户容易把“本地通过”误以为“可以运行”。

**建议：** 在帮助中心把“本地结构 ready”和“执行环境 ready”分成两个验收门槛。

### 6.4 Linux Worker 运维用户

**能完成：** 前台运行 Worker、健康检查和信号停止都有明确行为。

**主要阻力：** 用户必须先理解 Web、Secret、Pool、状态目录、镜像和集群配置；CLI 没有服务管理、状态命令或升级命令，`--json` 还会造成自动化误解。

**建议：** P1 增加 `ht worker status` 或明确的容器/systemd 运维文档；对 `worker run` 的 `--json` 要么实现机器可读事件，要么在参数解析时直接拒绝。

### 6.5 安全审阅视角

**能完成：** 密码可以通过 stdin 输入，CLI 会话文件权限为 `0600`，Worker Token 不进入命令行参数。

**主要阻力：** 没有 logout；登录会覆盖已有会话；用户不知道如何撤销 CLI 设备；帮助中心没有说明会话文件包含 Token。

**建议：** P0 增加 `ht logout` 或至少把 Web 撤销路径、会话文件位置和账号切换行为写进帮助文档。

### 6.6 用户验收标准

用户能够完成以下全部动作，才认为 `ht` 帮助文档可用：

1. 获得并安装已发布 CLI 包；
2. 用官方或私有化地址登录，并能安全退出/撤销会话；
3. 在 Git 仓库内完成首次初始化，重复执行不会破坏项目文件；
4. 阅读 `CONFIGURATION.md` 并完成一个 Stage 的 `configured` 配置；
5. 理解 `doctor` 的本地边界，并区分结构 ready 与运行环境 ready；
6. 只在状态匹配时使用 `repair` 和 `migrate`；
7. 使用 Web 创建 Pool 和 Token 后，以前台方式运行 Worker 并通过健康检查；
8. 能判断 `ht-run` 不是普通 `ht` 命令，除非平台明确要求使用；
9. 不在文档、日志、命令历史或 Git 中记录密码和 Token。

## 七、建议的产品修订顺序

### P0：阻断用户第一次使用的问题

1. 提供公开、可验证的 CLI 安装和升级入口，或明确只面向内部用户发布。
2. 修正帮助中心“所有命令都支持 `--json`”的描述。
3. 补齐 Node.js 22、`HT_API_BASE_URL`、会话文件位置、超时/退出码说明。
4. 增加退出登录方案：优先实现 `ht logout`；在实现前给出 Web 撤销会话和本地清理步骤。
5. 明确 `ht` 不创建项目和 Worker Pool，不执行任意任务。

### P1：补齐常用用户闭环

1. 决定 `ht attach` 是继续实现还是从设计中移除；同步帮助、产品向导和架构文档。
2. 把 `doctor` 的本地边界与平台/执行环境检查分开说明。
3. 明确 `repair`、`migrate` 的前置状态、备份路径和恢复流程。
4. 增加 Worker 服务化/状态/升级的推荐方式，避免用户把 CLI 当成进程管理器。
5. 给 `ht-run` 标记兼容/内部状态，或提供正式的替代命令。

### P2：扩展 Local Agent Runtime

只有在产品仍需要 CLI 统一管理本机 Agent 时，再实现并验证：

- `ht runtime list`；
- `ht runtime detect`；
- `ht runtime install codex|claude`；
- `ht runtime login codex|claude`；
- `ht mcp serve`。

未实现前，不应在帮助中心、设计验收或客户材料中把上述命令写成当前能力。

## 八、审计证据

### 代码事实

- CLI 参数与 usage：`packages/cli-wrapper/src/ht-args.ts`、`packages/cli-wrapper/src/ht-cli.ts`
- CLI 会话：`packages/cli-wrapper/src/cli-session.ts`、`packages/cli-wrapper/src/cli-session-api.ts`
- init/doctor/repair/migrate：`packages/cli-wrapper/src/commands/`
- 本地对账与 Stage Package：`packages/project-loop-sync/src/initialize.ts`、`reconcile.ts`、`doctor.ts`、`stage-package.ts`
- Worker 运行：`packages/cli-wrapper/src/worker/worker-service.ts`、`worker-runtime.ts`、`worker-platform-api.ts`
- 发布包：`packages/cli-wrapper/scripts/package-release.mjs`、`scripts/releases/README.md`
- 现有帮助：`apps/web/src/app/help/help-manual-data.ts`
- 设计差异：`docs/superpowers/specs/2026-08-03-humanthread-development-mode-and-branch-release-design.md`

### 已验证命令

构建后的 CLI：

```bash
node packages/cli-wrapper/dist/ht-cli.js --help
node packages/cli-wrapper/dist/ht-cli.js --version
```

实际输出确认版本为 `0.1.2`，usage 仅包含六个操作命令。

未实现命令探测：

```bash
node packages/cli-wrapper/dist/ht-cli.js attach
node packages/cli-wrapper/dist/ht-cli.js runtime list
```

两者均返回 `invalid_arguments: Unknown ht command`，退出码 `1`。

`worker run` 参数探测：

```bash
node packages/cli-wrapper/dist/ht-cli.js worker run \
  --platform-url https://www.humanthread.cn \
  --pool-token-env HT_WORKER_POOL_TOKEN \
  --state-dir relative
```

返回 `invalid_arguments: ht worker run requires an absolute --state-dir`。

缺少 Pool Token 时：

```bash
env -u HT_WORKER_POOL_TOKEN node packages/cli-wrapper/dist/ht-cli.js worker run \
  --platform-url https://www.humanthread.cn \
  --pool-token-env HT_WORKER_POOL_TOKEN \
  --state-dir /tmp/humanthread-cli-audit \
  --json
```

返回文本错误 `authentication_required: HT_WORKER_POOL_TOKEN is required for ht worker run`，没有 JSON 结果。

自动化测试：

```bash
pnpm --filter @humanthread/ht-cli test
pnpm --filter @humanthread/ht-cli typecheck
pnpm --filter @humanthread/project-loop-sync test
```

结果：

- `@humanthread/ht-cli`：22 个测试文件、200 项测试通过；类型检查通过。
- `@humanthread/project-loop-sync`：20 个测试文件、90 项测试通过。

### 本次审计未完成的事项

- 没有使用真实账号对生产平台执行 `ht login`，避免记录用户凭据和生成额外会话。
- 没有对生产 Worker Pool 启动真实 `ht worker run`。
- 没有验证公开 CLI 安装链路，因为当前仓库未发现对应产品入口。
- 没有执行真实 v1 仓库迁移和生产 Loop 初始化；这些行为由包级测试和已有发布检查覆盖，仍需在有备份的开发仓库做发布前验收。

## 九、npm 发布进展（2026-10-11）

用户已确认 npm 包名为 `@humanthread/ht-cli`，版本保持 `0.1.2`，未发布过该版本。

已完成：

- 包内新增 README，覆盖安装、命令、登录、项目初始化、Doctor、Repair、Migrate、Linux Worker、环境变量和安全边界。
- 发布清单新增 description、homepage、repository、bugs、keywords、license、Node.js `>=22`、公开访问和 npmjs registry。
- 发布 tarball 包含 `LICENSE`、`README.md`、`dist/cli.js`、`dist/ht-cli.js` 和 `package.json`，不包含 workspace 依赖、源码、测试、环境文件或凭据。
- 包级测试：23 个测试文件、201 项测试通过；类型检查通过。
- 发布源已推送到 GitLab `main`：
  - `9efacf8f6c4a14a49d9631ac2167566e9a34bd32`：发布元数据、README 和产品审计文档。
  - `bfe797a59a5f3abee4b47c1dd3e3a99bf21c909c`：修复干净 checkout 下 `package:release` 未先构建 workspace 依赖的问题。
- 发布制品：`packages/cli-wrapper/release/humanthread-ht-cli-0.1.2.tgz`。
- 制品 SHA-256：`f3ba05b15a182f511b4c7684cc6bf3594a524612406ed0223e701161d87ec120`。

当前阻塞：

- `npm publish` 已通过 SOCKS5 代理连接到 npmjs，并完成包上传前的认证。
- npmjs 返回 `403 Forbidden`，要求一次性 OTP，或使用启用了 bypass 2FA 的 granular access token。
- 当前 `.env.dev.local` 的 `NPM_TOKEN` 可读取组织信息，但不足以完成公开发布。
- 在提供 OTP 或替换为具备 bypass 2FA 权限的 token 前，不能声明 npm 发布完成。
