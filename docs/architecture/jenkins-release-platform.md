# Jenkins 发版平台与项目接入规范

## 文档状态

- 状态：已部署，持续补齐项目接入模板。
- 最近核验：2026-08-06。
- 适用范围：HumanThread 及后续需要从本机手工打包迁移到 Jenkins 的项目。
- 原则：Jenkins Controller 只负责调度和审计，构建与发布必须在带明确标签的 Agent 上执行。

## 平台拓扑

```text
Git 仓库
   |
   | Webhook / 手工触发 Tag
   v
Jenkins Controller（K8s）
   |---------------- k8s-linux Agent：Linux 构建、测试、镜像发布
   |
   |---------------- macos Agent：Xcode、签名、macOS/iOS 打包
   |
Harbor 镜像/制品仓库
   |
Kubernetes / Docker Compose / OSS 等发布目标
```

Controller 不承载项目构建。当前 Controller 执行器为 `0`；项目必须显式选择 Agent 标签。

## 当前 Jenkins 实例

| 项目 | 当前值 |
| --- | --- |
| 访问地址 | `https://internal.example.com` |
| K8s 集群上下文 | `kubernetes-admin@cluster.local` |
| Namespace | `etl` |
| IngressClass | `lucky37` |
| Ingress Host | `internal.example.com` |
| Deployment | `jenkins` |
| Service | `jenkins`，端口 `8080`；Agent 端口 `50000` |
| Jenkins 镜像 | `internal.example.com/library/jenkins:lts-jdk21` |
| Jenkins 版本 | `2.568.2` |
| Jenkins Home PVC | `jenkins-home`，`100Gi`，StorageClass `nfs1`，RWO |
| ServiceAccount | `jenkins` |
| Agent RBAC | `jenkins-agent-manager` Role/RoleBinding |
| 镜像仓库 | `internal.example.com`，项目 `library` |
| 当前 Mac 节点 | `192.0.2.10` Intel Mac mini，预留标签 `macos` |

Kubernetes 清单维护在：

```text
/Users/caoty/IdeaProjects/jenkins-k8s/jenkins.yaml
```

## 账户和密钥边界

文档只记录账户名、Secret 名称和取用方式，不记录密码、Token、AccessKey、签名私钥或 Agent Secret 明文。真实凭据必须保存在 K8s Secret、Jenkins Credentials 或受控密码管理器中。

### Jenkins 管理员

- 用户名：`admin`。
- K8s Secret：`etl/jenkins-admin`。
- Secret 键：`username`、`password`。
- 首次登录后必须立即修改密码，不要复用 Harbor 或业务系统密码。

查看当前管理员密码时，只能在受控终端执行，不要把输出写入日志、Git、工单或聊天：

```bash
kubectl -n etl get secret jenkins-admin \
  -o jsonpath='{.data.password}' | base64 -d
```

### Harbor 镜像拉取

- Registry：`internal.example.com`。
- Jenkins 使用的 ImagePullSecret：`etl/jenkins-harbor-pull`。
- Robot Account 用户名：`robot$project_machine`。
- 密码不进入文档；轮换后只更新 K8s Secret，不修改项目 Jenkinsfile。

检查 Secret 是否存在：

```bash
kubectl -n etl get secret jenkins-harbor-pull
```

### 项目级 Jenkins Credentials

每个项目的凭据必须在 Jenkins 中创建独立的 Credentials ID，不允许把账号密码直接写入 Jenkinsfile：

| Credential ID 约定 | 用途 |
| --- | --- |
| `project-<name>-scm` | Git 仓库访问 |
| `project-<name>-registry` | Harbor 推送镜像 |
| `project-<name>-kubeconfig` | 项目专用 K8s 发布权限 |
| `project-<name>-deploy` | Docker Compose/SSH 发布权限 |
| `project-<name>-signing` | macOS/iOS 签名材料，限定 `macos` Agent |

项目凭据应遵循最小权限、项目隔离和可轮换原则。生产 kubeconfig、SSH 私钥、Apple 证书和 notarization 凭据不得进入仓库，也不得挂载到 Controller。

## Agent 标签和执行边界

### `k8s-linux`

适合：Node.js、Java、Go、Python、Docker 镜像构建、K8s 部署和 Linux 测试。

要求：

- 使用动态、短生命周期的 K8s Agent。
- 构建结束后清理 Workspace 和临时凭据。
- 不直接挂载宿主机 Docker socket；镜像构建使用经过评估的 BuildKit、Kaniko 或 Buildah 方案。
- 不在 Controller 上运行构建命令。

### `macos`

适合：Xcode、Swift、macOS/iOS 打包、Apple 代码签名和 notarization。

当前节点：`192.0.2.10` Intel Mac mini。接入时应：

- 使用专用 macOS 系统账号和 Jenkins Agent 账号。
- 固定 macOS、Xcode、CocoaPods/SwiftPM 和签名工具链版本。
- 仅通过 WebSocket 或出站连接接入 Jenkins，不开放不必要的入站管理端口。
- 将签名密钥放入 Jenkins Credentials 或 macOS Keychain，并限制 Job 和节点访问。
- 记录 Intel 工具链支持窗口，后续规划 Apple Silicon 替换。

## 新项目接入清单

创建项目 Jenkins Job 或 Multibranch Pipeline 前，项目负责人必须提供以下信息：

1. **代码源**：仓库地址、默认分支、Tag 规则、SCM Credential ID。
2. **构建环境**：`k8s-linux` 或 `macos`，运行时版本，系统依赖和缓存需求。
3. **验证命令**：单元测试、类型检查、Lint、集成测试和构建命令。
4. **制品定义**：镜像仓库路径、镜像 tag 规则、安装包/压缩包名称、SHA-256 生成方式。
5. **目标环境**：K8s Namespace 或生产主机、Deployment/Compose 服务名、发布 Credential ID。
6. **配置和密钥**：非敏感环境变量、K8s Secret 名称、Jenkins Credentials ID；禁止提交真实值。
7. **健康检查**：HTTP 健康地址、进程检查、数据库迁移检查和验收脚本。
8. **回滚方式**：上一镜像 tag、上一份 Compose 配置、数据库回滚边界和人工批准人。
9. **触发策略**：Pull Request 只测试，主分支构建镜像，Release Tag 才发布生产。
10. **通知和审计**：失败通知人、发布审批人、构建日志保留周期和制品保留周期。

## 推荐 Jenkins Pipeline 阶段

项目可以从以下阶段裁剪，阶段名称保持一致，便于跨项目检索和审计：

```text
Checkout
  -> Validate（类型检查、Lint、配置检查）
  -> Test（单元/集成测试）
  -> Build（生成镜像或安装包）
  -> Publish（推送 Harbor/OSS，记录 digest 和 SHA-256）
  -> Deploy（开发/测试/生产，生产需要审批）
  -> Smoke（健康检查和关键路径验证）
  -> Release Record（记录 commit、镜像 digest、制品 checksum、操作者）
```

推荐约束：

- 禁止使用 `latest` 作为发布版本；使用时间戳、Git SHA 或 Release 版本号。
- 镜像构建平台固定为目标运行平台，例如 Linux `linux/amd64`。
- 发布前必须确认测试阶段成功，生产发布必须有明确审批门禁。
- 发布失败时保留失败 Job、镜像 digest 和日志，不覆盖上一次可回滚版本。
- 生产发布完成后必须执行健康检查，并保存结果。

## HumanThread 项目建议

HumanThread 当前有两类发布目标：

| 目标 | 运行方式 | 推荐 Agent | 主要配置 |
| --- | --- | --- | --- |
| 内部 K8s | K8s Deployment + Service + Ingress | `k8s-linux` | Namespace `etl`、镜像仓库、`humanthread-secrets` |
| `hk-prod` 生产机 | Docker Compose + Caddy | `k8s-linux` 或受控发布节点 | SSH Credential、`.env.production`、镜像 tag |
| macOS 客户端包 | Xcode/Tauri 打包、签名、OSS 上传 | `macos` | Apple signing、OSS publisher、固定下载对象 key |

现有环境细节继续维护在：

```text
docs/architecture/production-release-environment.md
```

该文档负责 HumanThread 的数据库、Secret、K8s/Compose 和 OSS 事实；本文负责 Jenkins 平台通用规则和项目接入方式，二者不要重复维护同一组具体密码或私钥。

### Desktop 发布分支硬门禁

Desktop 不经过本 Jenkinsfile。所有 macOS、Windows、Linux Desktop 制品的
打包和 OSS 发布，必须在仓库本地 `main` 分支执行，并同时满足：

1. 工作树干净，没有已修改或未跟踪文件；
2. 不是 detached HEAD、功能分支或临时 worktree；
3. `HEAD` 与 `origin/main` 完全一致，没有只存在于本地的提交。

开始打包前先执行 `git fetch origin main`，确保本地远端引用是最新的。

`scripts/releases/upload-release*` 和 macOS 发布脚本会在发布前失败关闭，
不读取 OSS 凭据，也不上传制品。功能分支只能用于构建和验证候选包，不能
产生稳定 Desktop 发布物。Web 的 Jenkins 发布仍遵循本文件其他章节中的
分支门禁。

## 运维和排障命令

查看 Jenkins 状态：

```bash
kubectl -n etl get deploy/jenkins -o wide
kubectl -n etl get pods -l app.kubernetes.io/name=jenkins -o wide
kubectl -n etl get pvc/jenkins-home svc/jenkins ingress/jenkins -o wide
kubectl -n etl logs deploy/jenkins --tail=100
```

验证管理员 API：

```bash
JENKINS_PASSWORD="$(kubectl -n etl get secret jenkins-admin \
  -o jsonpath='{.data.password}' | base64 -d)"
curl -fsSk -u "admin:${JENKINS_PASSWORD}" \
  https://internal.example.com/api/json | jq '{mode,numExecutors,quietingDown}'
```

发布 YAML 变更前先执行：

```bash
kubectl apply --dry-run=server \
  -f /Users/caoty/IdeaProjects/jenkins-k8s/jenkins.yaml
```

Jenkins Pod 卡住时优先看：

```bash
kubectl -n etl describe pod -l app.kubernetes.io/name=jenkins
kubectl -n etl get events --sort-by=.lastTimestamp | tail -40
```

常见原因包括：PVC 未绑定、Harbor ImagePullSecret 失效、Jenkins Home 权限异常、Ingress DNS/证书问题或插件版本与 Jenkins Core 不兼容。

## 当前限制与后续工作

- 当前 Harbor 中已部署 Jenkins LTS Core 镜像，但插件尚未固化到版本化 Harbor 镜像；正式使用 Pipeline 前应先构建并验证插件镜像。
- `192.0.2.10` Mac mini 尚未注册为 Jenkins `macos` Agent。
- 尚未为每个项目创建独立的 SCM、Registry、部署和签名 Credentials。
- Jenkins 管理员初始密码已经通过 K8s Secret 保存；首次登录后必须修改，并按运维流程轮换。
- Jenkins 数据 PVC 需要纳入备份和恢复演练，恢复时必须验证 Job、Credentials 引用和插件版本。

## 变更记录

### 2026-08-06

- 在 K8s `etl` namespace 部署 Jenkins Controller。
- 配置 `internal.example.com`、`lucky37` Ingress 和 `100Gi` NFS PVC。
- 创建 `jenkins-admin`、`jenkins-harbor-pull` Secret。
- 配置 `jenkins` ServiceAccount 及 K8s Agent 最小 RBAC。
- 明确 Controller 不执行构建，后续项目按 Agent 标签接入。
