# HumanThread Jenkins 镜像打包与发布接入

本文描述仓库内 `Jenkinsfile` 的接入方式。Jenkins 平台拓扑、Agent 和通用凭据边界见 [`jenkins-release-platform.md`](jenkins-release-platform.md)；生产主机事实见 [`production-release-environment.md`](production-release-environment.md)。

## 流水线入口

在 `https://internal.example.com` 创建 Pipeline Job（或 Multibranch Pipeline）并配置：

- Agent 标签：`k8s-linux`。
- SCM：`https://internal.example.com/openclaw/humanthread.git`。
- SCM Credential：创建项目级 GitLab 凭据 `project-humanthread-scm`；Jenkinsfile 只引用 ID，不写入账号密码。
- Jenkinsfile 路径：仓库根目录 `Jenkinsfile`。
- 不要让 Job 在 Controller 执行；Controller executor 必须保持为 `0`。

Pipeline 参数：

| 参数 | 值 | 说明 |
| --- | --- | --- |
| `GIT_BRANCH` | 字符串，默认 `main` | 只能为 `main`；内部和生产均拒绝其他分支 |
| `TARGET_ENV` | `internal` / `production` | `internal` 只发内网；`production` 先发内网，再用同一镜像的复制结果发香港 |
| `DEPLOY` | 布尔，默认 `true` | `false` 时只测试、构建和推送，不部署 |
| `REUSE_RELEASE_TAG` | 字符串，默认空 | 可选：复用已发布的不可变 tag，跳过镜像构建，用于香港补发而不重复打包 |
| `RELEASE_RUN_ID` | 字符串，默认空 | 可选：固定构建时间戳，使拆分的内网/香港发布沿用同一个 tag |
| `PUBLISH_STANDARD_WORKER_IMAGE` | 布尔，默认 `false` | 构建并推送标准 Linux Worker；部署时只更新 `human-agent-01/02` |
| `STANDARD_WORKER_DEPLOYMENT` | 字符串 | 可选：额外精确滚动一个现有标准 Worker Deployment，避免项目派生的标准池使用旧摘要 |
| `PUBLISH_HUMANTHREAD_DEV_WORKER_IMAGE` | 布尔，默认 `false` | 构建并推送 HumanThread 开发 Worker；必须同批发布标准 Worker，部署时只更新 `ht-agnet-01/02` |
| `PUBLISH_DISASTER_WORKER_IMAGE` | 布尔，默认 `false` | 构建并推送 Unity/disaster Worker；仅此开关使用 `UNITY_RUNTIME_IMAGE`，部署时只更新 disaster Deployment |
| `PUBLISH_PROJECT_WORKER_IMAGE` | 布尔，默认 `false` | 按项目参数构建一个 Worker 镜像并部署到明确指定的 Deployment；必须同时开启 `PUBLISH_STANDARD_WORKER_IMAGE` |
| `PROJECT_WORKER_DOCKERFILE` | 字符串 | 仓库内 `docker/worker/<slug>.Dockerfile`，由 Jenkins 校验 |
| `PROJECT_WORKER_IMAGE_NAME` | 字符串 | Harbor `library` 下的单一小写镜像 slug |
| `PROJECT_WORKER_DEPLOYMENT` | 字符串 | 使用该镜像的 Kubernetes Deployment 名；`DEPLOY=true` 时必填，脚本不会按镜像名猜测 |
| `UNITY_RUNTIME_IMAGE` | Harbor 镜像 | disaster Worker 的 Unity 运行时基础镜像，必须以 `internal.example.com/` 开头 |

## Jenkins Credentials

管理员只在 Jenkins Credentials 中创建以下项目凭据；严禁提交密码、Token、kubeconfig 或 SSH 私钥：

| ID | 类型 | 内容/用途 |
| --- | --- | --- |
| `humanthread-harbor` | Username with password | Harbor `internal.example.com` 推送和 Dockerfile 基础镜像拉取 |
| `humanthread-aliyun-registry` | Username with password | 阿里云 `registry.cn-shanghai.aliyuncs.com` 目标镜像校验和生产拉取 |
| `humanthread-kubeconfig` | Secret file | 内部 K8s 集群访问 |
| `humanthread-hk-prod-ssh` | SSH Username with private key | `hk-prod` 生产主机 SSH 发布 |

用户提供的明文密码已经在对话中出现，接入完成后必须轮换，并只更新 Jenkins Credential，不修改 Jenkinsfile。

## 镜像策略

Pipeline 在 `k8s-linux` Agent 上用 Docker Buildx 构建一次 `linux/amd64` 镜像。tag 格式为：

```text
<UTC 时间戳>-<Git short SHA>
```

`latest` 永远不参与发布。无论目标是内网还是香港，Jenkins 都只向 Harbor 推送一次：

```text
source: internal.example.com/library/humanthread-web:<tag>
```

发香港一定会先发内网：同一份镜像先部署内网 K8s，再由 Harbor 的复制策略同步到
`registry.cn-shanghai.aliyuncs.com/luckydata/humanthread-web:<tag>`，随后香港生产拉取
该复制结果。Jenkins 从不直接向阿里云推送，也从不为了香港再打包一次。流水线等待复制
执行成功，并校验 Harbor 与阿里云的 manifest digest 一致；香港部署使用
`<tag>@<digest>` 固定到同一 manifest。HumanThread 开发 Worker、disaster Worker 不进入
阿里云复制范围。每次构建摘要包含 commit、tag、源/目标 registry、复制执行 ID 和
manifest digest。

复制校验围绕“本次发布是否真的产生了新执行”展开：只要在 `REPLICATION_STARTED_AT`
之后观察到同策略的复制执行，流水线就只认这次执行，等它成功后再校验源/目标 digest，
不会因为 Harbor 任务摘要不带 tag 而把任意一次旧成功复制误当成新 tag 的复制结果。
只有在复用 tag、完全没有新执行事件时，才会在短暂的恢复观察窗口之后回溯此前同
源/目标 tag 的成功执行；此时 `replication-web.json` 记录
`recoveredEarlierExecution=true`。事后 manifest 读取窗口默认与复制等待窗口一致
（10 分钟），避免复制已经完成、但阿里云 manifest 尚未可见时被误判为失败。

需要补发香港时，填写内网发布得到的 `REUSE_RELEASE_TAG` 并选择 `TARGET_ENV=production`：
流水线跳过镜像构建与推送，校验 Harbor 中该 tag 的 digest，并优先等待本次新增复制。
复用 tag 通常不会再次触发复制事件，因此没有新增事件时，流水线会恢复一条同策略、
同源/目标 tag 且状态为成功的既有复制执行；最终仍要求 Harbor 与阿里云当前 manifest
digest 完全一致，并在 `replication-web.json` 中记录 `recoveredEarlierExecution=true`。
随后仍先部署内网、再部署香港。这样两次 Jenkins 运行也始终是同一份镜像。

## 基础镜像补给与构建检查

Harbor `library/node` 目前长期保留 `24-bookworm-slim`。为避免再次出现“Harbor 上没有
Node 24、而旧 Jenkins Agent 靠本地构建缓存才能构建”的隐式依赖，`Prepare Image` 在
登录 Harbor 后会检查该 tag：缺失时从内网 Docker Hub 镜像源
`docker.1ms.run/library/node:24-bookworm-slim` 用 `docker buildx imagetools create`
补入 Harbor，并回读 digest 后才继续构建。基础镜像因此始终有可审计的内网来源，发布
流水线不依赖任何 Agent 上的历史缓存。

`Build Checks` 阶段已从发布流水线移除。日常提交和合并请求负责跑测试、类型检查与脚本
检查；发布流水线只保留分支、Worker 入口、Kubernetes 清单 dry-run 和复制校验等必要
发布门禁，避免每次打包重复执行整套测试套件。改动发布流水线本身时，仍应先在本地运行
`scripts/jenkins-pipeline-policy.test.mjs`、`scripts/worker/verify-replication.test.mjs`
和 `pnpm -r typecheck`，再触发 Jenkins。

## Linux Worker 镜像与试点

标准 Linux Worker 与 Web 一样只由 Jenkins 推送到内部 Harbor，再由 Harbor 自动复制到阿里云；`disaster` GPU Worker 和 HumanThread 开发 Worker 只保留内部 Harbor。当前 Jenkins Validate 阶段在任何镜像登录、构建、上传或部署前执行以下 Worker 门禁：

1. Worker 入口和 disaster 预检测试。
2. `main`、干净主 checkout、`HEAD == origin/main`、Harbor-only 的灾备试点预检。
3. 标准 Worker 与 disaster Worker Kubernetes 清单的 client dry-run。

Worker 镜像按开关独立构建和推送到 Harbor，并记录已选择镜像的 manifest digest。标准发布不会触碰 Unity/disaster Dockerfile；只有 `PUBLISH_DISASTER_WORKER_IMAGE=true` 才校验并拉取 `UNITY_RUNTIME_IMAGE`。`DEPLOY=true` 时只滚动对应的 Worker Deployment，不会重启未选择的池。Secret 注入、试点验收与回滚按 [Linux Worker Pilot Runbook](../releases/2026-08-23-linux-worker-pilot-runbook.md) 执行。不要将 Worker pool token、模型站点 API key、Git 凭据或 Unity license 添加到 Jenkinsfile、Docker build args 或镜像层。

当 `PUBLISH_PROJECT_WORKER_IMAGE=true` 时，Jenkins 还会读取 `PROJECT_WORKER_DOCKERFILE`，执行项目镜像策略校验，并自动传入本次构建生成的 `WORKER_STANDARD_IMAGE` 作为 `STANDARD_IMAGE`。动态项目镜像必须与标准 Worker 同批发布，且只推送到 Harbor；Jenkins 不接受任意构建脚本、外部基础镜像或包含 Secret/源码的 Dockerfile。`DEPLOY=true` 时，`PROJECT_WORKER_DEPLOYMENT` 必须指向真实存在的 Deployment；发布脚本仅在该 Deployment 的 `worker` 容器写入本次校验过的 `Harbor image@sha256`，目标不存在时直接失败，不会像旧标准池迁移清单一样静默跳过。

## 内部发布

脚本 `scripts/jenkins-release.sh internal <image>` 使用 `humanthread-kubeconfig`：

1. 更新 `etl/deployment/humanthread-web` 的 `humanthread-web` 容器。
2. 若 `humanthread-orchestration-worker` Deployment 存在，同步更新其 `orchestration-worker` 容器。
3. 等待 rollout，超时 300 秒则失败。
4. 请求 `https://internal.example.com/api/health` 和 `/api/health/db`。

发布失败不会自动回滚，保留失败 Job、tag、digest 和日志。回滚时将 Deployment 镜像恢复到上一不可变 tag，再次执行 rollout 和 smoke。

## 生产发布

只有 `GIT_BRANCH=main` 且 `TARGET_ENV=production` 时才进入香港 Deploy，而且此前一定已
完成同一个镜像的内网 Deploy。`DEPLOY=true` 时 Pipeline 不再等待 Jenkins 人工审批，
直接通过 SSH 调用脚本：

- 主机：`root@38.76.202.170`（凭据用户名以 Jenkins Credential 为准）。
- 工作目录：`/data/humanthread`。
- 只替换 `.env.production` 中的 `HUMANTHREAD_IMAGE` 行，其他配置保持不变。
- 发布前确保宿主机 `/data/apps/storage` 存在并可由 Docker 读写；Compose 将其挂载到容器 `/app/apps/web/storage/document-attachments`，用于文档目录附件（`.htm`、图片等）。任务附件仍使用独立的 `/data/humanthread/task-attachments` 挂载。
- 只对使用应用镜像的 `web`、`orchestration-worker`、`live-relay` 执行
  `docker compose ... pull`、`up -d --no-deps --force-recreate` 和 `ps`；不得因发布应用镜像
  而连带拉取或重建独立的 Qdrant、知识索引器等服务。
- 通过 `http://127.0.0.1:3000/api/health` 做远端健康检查。
- 健康检查通过后，按完整 image ID 去重清理同仓库历史镜像，包含仅有 digest、tag 为 `<none>` 的镜像。保留当前、上一版本、Docker 清单中最新两个镜像及全部运行和停止容器引用；清单或保护引用读取失败则跳过清理。仓库解析保留 registry 端口，同时支持带 tag 和无 tag 的 digest 引用；管道读尽清单，避免 `pipefail` 下 SIGPIPE 误判保护项。
- 清理失败只输出告警，不回滚已通过健康检查的部署；不执行全局 `docker system prune`，也不删除远程镜像仓库中的 tag。

脚本会先保存 `.env.production.bak.<timestamp>`。失败时输出旧镜像值和备份文件位置，人工恢复旧值后重新执行 Compose；不执行数据库回滚。

## 接入前检查

- [ ] `k8s-linux` Agent 已在线，并安装 Node 24、pnpm 10.33.2、Docker Buildx、kubectl、curl、OpenSSH。
- [ ] Job SCM 已配置 GitLab Credential，且 Pipeline 能读取目标分支。
- [ ] 四个 Credentials ID 已创建并限制到本 Job/文件夹。
- [ ] Kubeconfig 仅授予 `etl` namespace 所需权限。
- [ ] SSH 私钥仅授予 `hk-prod` 发布权限，Jenkins 节点已预置主机指纹策略。
- [ ] Harbor 与阿里云项目均允许 `humanthread-web` 推送和生产拉取。
- [ ] 首次使用先将 `DEPLOY=false` 验证测试、构建和推送，再分别进行内部和生产演练。
- [ ] Linux Worker 构建仅从同步的主 checkout `main` 执行，并记录 Harbor image digest；按照试点手册单独验证 CPU 与 GPU assignment。

## 手工回滚

### 内部 K8s

```bash
kubectl -n etl set image deployment/humanthread-web humanthread-web=internal.example.com/library/humanthread-web:<previous-tag>
kubectl -n etl rollout status deployment/humanthread-web --timeout=300s
```

如果 worker Deployment 存在，也恢复其 `orchestration-worker` 容器。

### 生产 Compose

在 `hk-prod` 上把 `/data/humanthread/.env.production` 的 `HUMANTHREAD_IMAGE` 改回上一阿里云 tag，然后执行：

```bash
cd /data/humanthread
docker compose --env-file .env.production -f deploy/docker-compose.prod.yml \
  pull web orchestration-worker live-relay
docker compose --env-file .env.production -f deploy/docker-compose.prod.yml \
  up -d --no-deps --force-recreate web orchestration-worker live-relay
```
