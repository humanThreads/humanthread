# HumanThread 发版环境配置

Jenkins 平台和项目接入规范见：[Jenkins 发版平台与项目接入规范](jenkins-release-platform.md)。本文继续维护 HumanThread 自身的 K8s、Docker Compose、数据库、Secret 和 OSS 环境事实。

## 目标

- 内部环境：使用当前本机 `kubectl` 上下文发布到 K8s 集群，用于日常验收和快速发版验证。
- 生产环境：运行在 `hk-prod` 单机，通过 SSH 直连（密钥 `~/.ssh/hkprod`）后使用 Docker Compose + 已有 Caddy 反向代理。
- 镜像仓库 namespace：`luckydata`，完整镜像格式为 `registry.cn-shanghai.aliyuncs.com/luckydata/humanthread-web:<tag>`。
- 内部 K8s namespace：`etl`。
- Web 与服务端运行 Secret：内部 K8s 使用 `humanthread-secrets`；生产 Docker Compose 使用 `/data/humanthread/.env.production`。
- 生产数据库：香港 MySQL `192.0.2.10:3306`，库名 `humanthread`；生产应用必须使用内网地址连接。
- Redis 作为生产运行配置接入 Secret / `.env.production`，当前 Web 代码只有部分能力会消费 Redis。
- 敏感值不进入 Git；本地使用 `.env.production.local` 或 shell 环境变量保存。
- 客户端下载包使用生产机持久化目录 `/data/humanthread/downloads`，后续 macOS / Windows / Linux 包可直接替换文件，不需要重构建或重发 Web 镜像。

## 环境边界

### 内部环境：kubectl K8s

内部环境是当前开发机可直接访问的 K8s 集群，当前上下文通常为：

```bash
kubectl config current-context
```

发版目标：

- Namespace：`etl`
- Deployment：`humanthread-web`
- Service：`humanthread-web`
- IngressClass：`lucky37`
- Host：`internal.example.com`
- Secret：`humanthread-secrets`
- 镜像拉取 Secret：`aliyun-registry`，兼容历史 `harbor-registry`
- 上传文件 PVC：`humanthread-web-uploads`
- 客户端下载包 PVC：`humanthread-web-downloads`

内部环境适合：

- 每次代码合并前后的快速验收。
- 数据库 schema 变更后的 `db-init` 验证。
- Web / API / 下载入口的公网 smoke test。

### 生产环境：hk-prod

生产环境是独立机器 `hk-prod`，使用本机 SSH 私钥直连。生产密钥只保存在发布人员本机的 `~/.ssh/hkprod`，不得复制到仓库、平台配置或容器中。

已知信息：

- 主机名：`hk-prod`
- 公网地址：`38.76.202.170`
- 内网地址：`192.0.2.10`
- 系统：Ubuntu 24.04.1 LTS，x86_64
- 规格：4C / 8G
- 数据盘：`/data`，约 120G
- Docker 数据目录：`/data/docker`
- 应用目录：`/data/humanthread`
- 数据库：香港 MySQL，内网地址 `192.0.2.10:3306`，库名 `humanthread`
- Caddy：负责 80/443 和公网 TLS，反向代理到 `127.0.0.1:3000`

进入方式：

```bash
chmod 600 ~/.ssh/hkprod
ssh -i ~/.ssh/hkprod -o IdentitiesOnly=yes root@38.76.202.170
```

后续所有生产机操作都在该 SSH 会话中执行。

## 部署形态评估

### 当前生产机事实

- 主机：`hk-prod`，公网地址 `38.76.202.170`，内网地址 `192.0.2.10`。
- 系统：Ubuntu 24.04.1 LTS，x86_64。
- 规格：4C / 8G。
- 根盘：约 29G，可用约 26G。
- 已有服务：Caddy，占用 80/443，并配置公网域名反向代理到 `127.0.0.1:3000`。
- Docker 与 Docker Compose 已安装，Docker 数据目录已迁移到 `/data/docker`。
- MySQL 与 Redis 均使用外部服务，不需要在本机部署数据库；MySQL 从 `hk-prod` 通过 `192.0.2.10:3306` 内网访问。

### 结论

内部环境继续使用 K8s；生产环境初期建议使用 Docker Compose，不建议现在在 `hk-prod` 上引入 k3s。

原因：

- 生产机当前是单机单服务，外部 MySQL/Redis，Compose 的运维复杂度最低。
- 已有 Caddy 负责公网 TLS 和反向代理，Compose 只需要把 Web 绑定到 `127.0.0.1:3000`。
- 生产机已有 `/data` 数据盘，适合承载 Docker 数据、上传文件和客户端下载包。
- k3s 的价值主要在多副本、服务发现、Ingress、扩缩容和多节点治理；当前阶段收益不足以抵消复杂度。

生产环境后续满足以下任一条件再切 k3s：

- 需要同机或多机多服务编排。
- 需要 Web 多副本滚动发布和自动恢复。
- 需要把 worker、队列、对象存储网关等长期服务统一编排。
- 机器磁盘扩容到至少 80G，并明确日志和镜像清理策略。

## 本地生产配置文件

`.env.production.local` 已被 `.gitignore` 排除，可在本机保存真实值。至少需要：

```bash
HUMANTHREAD_IMAGE="registry.cn-shanghai.aliyuncs.com/luckydata/humanthread-web:<tag>"
DATABASE_URL="mysql://<user>:<url-encoded-password>@<host>:<port>/humanthread"
HUMANTHREAD_BINDING_CODE_SECRET="<random-secret>"
HUMANTHREAD_WEB_SESSION_SECRET="<random-secret>"
HUMANTHREAD_DESKTOP_SESSION_SECRET="<independent-random-secret>"
HUMANTHREAD_PROJECT_ENVIRONMENT_SECRET_ENCRYPTION_KEY="<random-secret>"
HUMANTHREAD_PLUGIN_WAIT_ENCRYPTION_KEY="<random-secret>"
# 逗号分隔；仅允许这里的私仓域名参与项目仓库校验。
HUMANTHREAD_PRIVATE_GIT_HOST_ALLOWLIST="git.example.com"
HUMANTHREAD_SITE_BASE_URL="https://www.humanthread.cn"
HUMANTHREAD_SMTP_HOST="smtp.qiye.aliyun.com"
HUMANTHREAD_SMTP_PORT="465"
HUMANTHREAD_SMTP_USERNAME="server@humanthread.cn"
HUMANTHREAD_SMTP_PASSWORD="<password>"
HUMANTHREAD_REDIS_HOST="<host>"
HUMANTHREAD_REDIS_PORT="6379"
HUMANTHREAD_REDIS_PASSWORD="<password>"
HUMANTHREAD_REDIS_DB="11"
HUMANTHREAD_REDIS_URL="redis://:<url-encoded-password>@<host>:6379/11"

# Private Alibaba OSS Desktop package delivery. AccessKey values stay only in
# the server .env.production or the local release shell and are never committed.
HUMANTHREAD_OSS_ENDPOINT="https://humanthread.oss-cn-shanghai.aliyuncs.com"
HUMANTHREAD_OSS_REGION="oss-cn-shanghai"
HUMANTHREAD_OSS_BUCKET="humanthread"
HUMANTHREAD_OSS_ACCESS_KEY_ID="<web-read-access-key-id>"
HUMANTHREAD_OSS_ACCESS_KEY_SECRET="<web-read-access-key-secret>"
HUMANTHREAD_OSS_DOWNLOAD_TTL_SECONDS="60"
HUMANTHREAD_DOWNLOAD_RATE_LIMIT_MAX="5"
HUMANTHREAD_DOWNLOAD_RATE_LIMIT_WINDOW_SECONDS="60"
```

### Alibaba OSS private Desktop downloads

Desktop 打包和 OSS 发布必须在干净的本地 `main` 分支执行，且 `HEAD` 必须
与 `origin/main` 完全一致。功能分支、临时 worktree、脏工作树和只存在于
本地的提交只能用于验证，禁止上传稳定 Desktop 制品；发布前置门禁由
`scripts/releases/upload-release*` 和 macOS 发布脚本执行。该约束独立于
Jenkins，Jenkins 只负责 Web 镜像发布。

The bucket is `humanthread` in `cn-shanghai`; the public object endpoint is
`https://humanthread.oss-cn-shanghai.aliyuncs.com`, but the bucket must remain
private. The fixed object key is:

```text
downloads/local-agent/humanthread-local-agent-macos-arm64.zip
```

Create two separate RAM users in Alibaba Cloud RAM. Do not reuse the Web read
key for publishing:

1. `humanthread-web-oss-reader`: attach a custom policy allowing only
   `oss:GetObject` on `acs:oss:*:*:humanthread/downloads/local-agent/*`.
2. `humanthread-oss-publisher`: attach a custom policy allowing only
   `oss:PutObject` and `oss:HeadObject` on the same resource prefix.

Use this policy document for the reader:

```json
{
  "Version": "1",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["oss:GetObject"],
      "Resource": ["acs:oss:*:*:humanthread/downloads/local-agent/*"]
    }
  ]
}
```

Use this policy document for the publisher:

```json
{
  "Version": "1",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["oss:PutObject", "oss:HeadObject"],
      "Resource": ["acs:oss:*:*:humanthread/downloads/local-agent/*"]
    }
  ]
}
```

In the OSS console for `humanthread`:

- set Object ACL to `private` and keep Block Public Access enabled;
- enable HTTPS-only access if the account policy supports it;
- enable versioning so a bad package can be restored without changing the key;
- enable OSS access logging to a separate log bucket and set billing/traffic
  alerts for the bucket and RAM users;
- do not configure a browser CORS rule because downloads are navigations and
  the signed URL is not used by client-side XHR.

Create AccessKeys in RAM, then put the Web reader values only on `hk-prod` in
`/data/humanthread/.env.production`. Put the publisher values only in the
local release shell when uploading:

```bash
export HUMANTHREAD_OSS_ENDPOINT="https://humanthread.oss-cn-shanghai.aliyuncs.com"
export HUMANTHREAD_OSS_REGION="oss-cn-shanghai"
export HUMANTHREAD_OSS_BUCKET="humanthread"
export HUMANTHREAD_OSS_ACCESS_KEY_ID="<publisher-access-key-id>"
export HUMANTHREAD_OSS_ACCESS_KEY_SECRET="<publisher-access-key-secret>"
pnpm --filter @humanthread/local-agent publish:macos-download
```

The command prints only the object key, byte size, and SHA256. Verify an
anonymous direct object request returns 403, then verify the Web route returns
a 302 whose signed URL expires after 60 seconds. Never paste either AccessKey
or a signed URL into Git, issue comments, logs, or chat.

注意：密码中的 `#`、`$` 等字符进入 URL 时必须百分号编码。

生产机 `/data/humanthread/.env.production` 的 `DATABASE_URL` 必须使用 `192.0.2.10:3306/humanthread`。DBX 中的数据库公网地址仅用于受控管理和审计，不能写入生产应用配置。2026-07-25 之前使用的阿里云 RDS 只作为迁移后的临时回滚源，生产已经产生香港写入后禁止直接回切。

## 镜像构建和推送

所有环境共用同一镜像仓库和 tag 策略。tag 使用时间戳，构建平台固定为 `linux/amd64`。

```bash
TAG="$(date +%Y%m%d%H%M%S)"
IMAGE="registry.cn-shanghai.aliyuncs.com/luckydata/humanthread-web:${TAG}"

pnpm --filter @humanthread/web test
pnpm --filter @humanthread/web typecheck
pnpm --filter @humanthread/web lint

docker buildx build --platform linux/amd64 -t "${IMAGE}" --push .
docker buildx imagetools inspect "${IMAGE}"
```

`imagetools inspect` 必须确认包含 `linux/amd64` manifest。

## 内部 K8s 发版流程

内部环境发版使用当前开发机的 `kubectl`，不需要 SSH 进入生产机。

### 1. 应用 K8s Secret

`.env.production.local` 默认用于生产域名。内部环境发版前，需要先把站点域名临时覆写成 `https://internal.example.com`，避免把 `humanthread-secrets` 中的 `HUMANTHREAD_SITE_BASE_URL` 误更新成生产站点：

```bash
set -a
source .env.production.local
set +a
export HUMANTHREAD_SITE_BASE_URL="https://internal.example.com"
K8S_NAMESPACE=etl ./scripts/apply-production-secrets.sh
```

如果是在生产机或生产发版流程中执行，则不要做这条覆写，继续保持 `https://www.humanthread.cn`。

```bash
set -a
source .env.production.local
set +a
K8S_NAMESPACE=etl ./scripts/apply-production-secrets.sh
```

脚本会创建或更新 `humanthread-secrets`，包含：

- `DATABASE_URL`
- `HUMANTHREAD_BINDING_CODE_SECRET`
- `HUMANTHREAD_WEB_SESSION_SECRET`
- `HUMANTHREAD_DESKTOP_SESSION_SECRET`
- `HUMANTHREAD_PROJECT_ENVIRONMENT_SECRET_ENCRYPTION_KEY`
- `HUMANTHREAD_PLUGIN_WAIT_ENCRYPTION_KEY`
- `HUMANTHREAD_PRIVATE_GIT_HOST_ALLOWLIST`
- `HUMANTHREAD_INITIAL_USER_PASSWORD`
- `HUMANTHREAD_SITE_BASE_URL`
- `HUMANTHREAD_SMTP_HOST`
- `HUMANTHREAD_SMTP_PORT`
- `HUMANTHREAD_SMTP_USERNAME`
- `HUMANTHREAD_SMTP_PASSWORD`
- `HUMANTHREAD_REDIS_HOST`
- `HUMANTHREAD_REDIS_PORT`
- `HUMANTHREAD_REDIS_PASSWORD`
- `HUMANTHREAD_REDIS_DB`
- `HUMANTHREAD_REDIS_URL`

### 项目仓库校验执行边界

项目仓库向导保存配置和加密凭证后，Web API 只将
`repository.verification.requested` 写入 outbox，并以 HTTP 202 返回
`pending_verification`。实际 `git ls-remote --symref` 和浅拉取由编排 Worker 执行：

- Web 与编排 Worker 都必须配置同一个 `HUMANTHREAD_PROJECT_ENVIRONMENT_SECRET_ENCRYPTION_KEY`；
- Web 与编排 Worker 都必须配置 `HUMANTHREAD_PRIVATE_GIT_HOST_ALLOWLIST`；
- 应用镜像必须包含 `git`；
- Web 进程不得拥有仓库凭证解密后的运行时值，也不得直接启动 Git；
- 项目已配置新仓库向导后，旧项目 PATCH、旧 Worker 资源接口和通用环境凭证接口不能绕过校验状态重置。

### 2. 应用镜像拉取 Secret

首次使用阿里云镜像仓库时需要创建 `aliyun-registry`。该命令会从本机 Docker 登录信息生成 Secret，不要把密码写入 Git。

```bash
kubectl -n etl create secret generic aliyun-registry \
  --from-file=.dockerconfigjson="${HOME}/.docker/config.json" \
  --type=kubernetes.io/dockerconfigjson \
  --dry-run=client -o yaml | kubectl apply -f -
```

### 3. 发布 DB init 和 Web

```bash
kubectl -n etl delete job humanthread-db-init --ignore-not-found
sed "s|__IMAGE__|${IMAGE}|g" k8s/humanthread/db-init-job.yaml | kubectl apply -f -
kubectl -n etl wait --for=condition=complete job/humanthread-db-init --timeout=300s

sed "s|__IMAGE__|${IMAGE}|g" k8s/humanthread/web.yaml | kubectl apply -f -
kubectl -n etl rollout status deployment/humanthread-web --timeout=300s
```

### 4. 内部环境验证

```bash
kubectl -n etl get deploy humanthread-web -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'
kubectl -n etl get pods -l app=humanthread,component=web -o wide
curl -fsS https://internal.example.com/api/health
curl -fsS https://internal.example.com/api/health/db
curl -fsSI https://internal.example.com/downloads/local-agent/macos
```

若新增了 `humanthread-web-downloads` PVC，需要确保客户端包已经写入 PVC：

```bash
kubectl -n etl exec <pod-name> -- ls -lh /app/apps/web/public/downloads/local-agent
```

## 生产 Docker Compose 部署

生产机目录建议：

```bash
mkdir -p /data/humanthread
cd /data/humanthread
```

需要放入：

- `docker-compose.prod.yml`
- `docker-compose.db-init.yml`
- `.env.production`

`.env.production` 至少包含：

```bash
HUMANTHREAD_IMAGE="registry.cn-shanghai.aliyuncs.com/luckydata/humanthread-web:<tag>"
DATABASE_URL="mysql://<user>:<url-encoded-password>@<host>:<port>/humanthread"
HUMANTHREAD_BINDING_CODE_SECRET="<random-secret>"
HUMANTHREAD_WEB_SESSION_SECRET="<random-secret>"
HUMANTHREAD_DESKTOP_SESSION_SECRET="<independent-random-secret>"
HUMANTHREAD_SITE_BASE_URL="https://www.humanthread.cn"
HUMANTHREAD_SMTP_HOST="smtp.qiye.aliyun.com"
HUMANTHREAD_SMTP_PORT="465"
HUMANTHREAD_SMTP_USERNAME="server@humanthread.cn"
HUMANTHREAD_SMTP_PASSWORD="<password>"
HUMANTHREAD_REDIS_HOST="<host>"
HUMANTHREAD_REDIS_PORT="6379"
HUMANTHREAD_REDIS_PASSWORD="<password>"
HUMANTHREAD_REDIS_DB="11"
HUMANTHREAD_REDIS_URL="redis://:<url-encoded-password>@<host>:6379/11"

# Private Alibaba OSS Desktop package delivery. Keep AccessKey values only in
# this production file; do not commit them to Git or bake them into images.
HUMANTHREAD_OSS_ENDPOINT="https://humanthread.oss-cn-shanghai.aliyuncs.com"
HUMANTHREAD_OSS_REGION="oss-cn-shanghai"
HUMANTHREAD_OSS_BUCKET="humanthread"
HUMANTHREAD_OSS_ACCESS_KEY_ID="<web-read-access-key-id>"
HUMANTHREAD_OSS_ACCESS_KEY_SECRET="<web-read-access-key-secret>"
HUMANTHREAD_OSS_DOWNLOAD_TTL_SECONDS="60"
HUMANTHREAD_DOWNLOAD_RATE_LIMIT_MAX="5"
HUMANTHREAD_DOWNLOAD_RATE_LIMIT_WINDOW_SECONDS="60"
```

首次部署或 schema 变更时：

```bash
docker compose -f deploy/docker-compose.db-init.yml --env-file .env.production run --rm db-init
docker compose -f deploy/docker-compose.prod.yml --env-file .env.production up -d
docker compose -f deploy/docker-compose.prod.yml --env-file .env.production ps
curl -fsS http://127.0.0.1:3000/api/health
curl -fsS http://127.0.0.1:3000/api/health/db
```

生产机需要提前创建持久化目录：

```bash
mkdir -p /data/humanthread/uploads
mkdir -p /data/humanthread/downloads/local-agent
chmod 755 /data/humanthread
chown -R 1001:1001 /data/humanthread/uploads
chmod -R u+rwX,g+rwX /data/humanthread/uploads
chmod -R a+rX /data/humanthread/uploads
```

其中：

- `/data/humanthread/uploads`：头像、公司 Logo 等用户上传文件。
- `/data/humanthread/downloads`：客户端安装包下载目录，会挂载到容器内 `/app/apps/web/public/downloads`。
- 生产 Caddy 需要直接托管 `/uploads/*` 到 `/data/humanthread/uploads`。Next standalone 对运行时新增的上传文件可能返回 404；同时 `/data/humanthread` 需要至少 `755` 遍历权限，`/data/humanthread/uploads` 下文件需要对 Caddy 用户可读。
- macOS 当前下载包路径：`/data/humanthread/downloads/local-agent/humanthread-local-agent-macos-arm64.zip`。
- 后续 Windows / Linux 客户端包也放在 `/data/humanthread/downloads/local-agent/` 下，文件名由对应下载路由或页面约定。

更新客户端包时，生产默认从私有 OSS 对象读取，不把 AccessKey 或签名 URL 写入 Git。发布包先在本地完成 SHA-256 校验，再使用发布专用 RAM 凭据上传固定对象 key；Web 下载路由只向登录用户签发短时 URL。若使用旧的本地挂载方案，只能通过临时文件写入后原子替换，避免用户下载到半包：

```bash
PACKAGE="humanthread-local-agent-macos-arm64.zip"
EXPECTED_SHA256="<release-sha256>"
test "$(shasum -a 256 "$PACKAGE" | awk '{print $1}')" = "$EXPECTED_SHA256"
cp "$PACKAGE" "/data/humanthread/downloads/local-agent/.${PACKAGE}.tmp"
mv -f "/data/humanthread/downloads/local-agent/.${PACKAGE}.tmp" \
  "/data/humanthread/downloads/local-agent/${PACKAGE}"
shasum -a 256 "/data/humanthread/downloads/local-agent/${PACKAGE}"
```

OSS 发布命令只输出对象 key、大小和 SHA-256；上传后应确认匿名对象请求为 `403`，再确认生产下载入口返回 `302`，并用下载内容重新计算 SHA-256。Desktop 包验收通过后才算本次发布完整。

### 1. SSH 连接和发布前备份

从开发机通过 SSH 直连 `hk-prod`。发布前先在生产机创建以镜像 tag 命名的备份目录，保存环境文件、Compose 文件和展开后的 Compose 配置：

```bash
RELEASE_TAG="<timestamp>-<commit>"
ssh -i ~/.ssh/hkprod -o IdentitiesOnly=yes root@38.76.202.170

cd /data/humanthread
BACKUP_DIR="/data/humanthread/backups/${RELEASE_TAG}"
mkdir -p "$BACKUP_DIR"
cp -p .env.production "$BACKUP_DIR/.env.production"
cp -p deploy/docker-compose.prod.yml "$BACKUP_DIR/docker-compose.prod.yml"
cp -p deploy/docker-compose.db-init.yml "$BACKUP_DIR/docker-compose.db-init.yml"
docker compose -f deploy/docker-compose.prod.yml --env-file .env.production config > "$BACKUP_DIR/compose.before.yml"
```

### 2. 同步部署文件（需要变更时）

Compose 和客户端包通过 SCP 从开发机同步到生产机；`.env.production` 只在生产机维护，不从 Git 或平台下载：

```bash
scp -i ~/.ssh/hkprod -o IdentitiesOnly=yes \
  deploy/docker-compose.prod.yml deploy/docker-compose.db-init.yml \
  root@38.76.202.170:/data/humanthread/deploy/
```

生产机目录和权限只需首次创建：

```bash
mkdir -p /data/humanthread/deploy /data/humanthread/uploads /data/humanthread/downloads/local-agent
chmod 755 /data/humanthread
chown -R 1001:1001 /data/humanthread/uploads
chmod -R u+rwX,g+rwX /data/humanthread/uploads
chmod -R a+rX /data/humanthread/uploads
```

`.env.production` 必须只存在于生产机或安全的本地忽略文件中，不提交 Git。

### 3. 生产机登录镜像仓库

在 `hk-prod` 上执行：

```bash
docker login registry.cn-shanghai.aliyuncs.com
```

使用项目生产镜像仓库账号登录。不要把登录密码写入仓库文档。

### 4. 生产机发布（固定顺序）

在 `hk-prod` 的 `/data/humanthread` 下执行：

```bash
# 1. 先执行数据库迁移/初始化；失败时立即停止，不切换 Web
docker compose -f deploy/docker-compose.db-init.yml --env-file .env.production run --rm db-init

# 2. 更新 .env.production 中的 HUMANTHREAD_IMAGE 后，仅拉取使用该镜像的服务
docker compose -f deploy/docker-compose.prod.yml --env-file .env.production \
  pull web orchestration-worker live-relay

# 3. 只重建应用服务，不连带拉取或重建 Qdrant、knowledge-indexer
docker compose -f deploy/docker-compose.prod.yml --env-file .env.production \
  up -d --no-deps --force-recreate web orchestration-worker live-relay
docker compose -f deploy/docker-compose.prod.yml --env-file .env.production \
  ps web orchestration-worker live-relay

# 4. 等待容器健康后再进行本机验收
until curl -fsS http://127.0.0.1:3000/api/health >/dev/null; do sleep 2; done
```

发布 tag 必须写入 `.env.production` 的 `HUMANTHREAD_IMAGE`，并在发布记录中保留镜像 digest。禁止直接使用 `latest`。如新容器无法健康启动，立即停止后续验收并按备份回滚。

回滚时恢复发布前的环境和 Compose 文件，然后重新拉取并启动：

```bash
cp -p /data/humanthread/backups/<release-tag>/.env.production /data/humanthread/.env.production
cp -p /data/humanthread/backups/<release-tag>/docker-compose.prod.yml /data/humanthread/deploy/docker-compose.prod.yml
cp -p /data/humanthread/backups/<release-tag>/docker-compose.db-init.yml /data/humanthread/deploy/docker-compose.db-init.yml
docker compose -f deploy/docker-compose.prod.yml --env-file .env.production \
  pull web orchestration-worker live-relay
docker compose -f deploy/docker-compose.prod.yml --env-file .env.production \
  up -d --no-deps --force-recreate web orchestration-worker live-relay
```

### 5. 生产环境验证

在 `hk-prod` 上先验证本机服务：

```bash
curl -fsS http://127.0.0.1:3000/api/health
curl -fsS http://127.0.0.1:3000/api/health/db
curl -fsSI http://127.0.0.1:3000/downloads/local-agent/macos
```

再从开发机验证公网域名：

```bash
curl -fsS https://www.humanthread.cn/api/health
curl -fsS https://www.humanthread.cn/api/health/db
curl -fsSI https://www.humanthread.cn/downloads/local-agent/macos
```

> `internal.example.com` 是内部 K8s Ingress，`www.humanthread.cn` 才是
> `hk-prod` 的生产公网域名。生产发布验收必须同时校验 DNS 解析到
> `38.76.202.170`，不能用内部域名的成功响应代替生产证据。

## 故障排查要点

### K8s Pod 卡在 CreateContainerConfigError

优先看事件：

```bash
kubectl -n etl describe pod <pod-name>
kubectl -n etl get events --sort-by=.lastTimestamp | tail -40
```

常见原因：

- `humanthread-secrets` 缺少 `HUMANTHREAD_WEB_SESSION_SECRET`。
- `humanthread-secrets` 缺少 `HUMANTHREAD_DESKTOP_SESSION_SECRET`。
- `humanthread-secrets` 缺少新增的 SMTP / Redis 键。
- 新增 PVC 尚未创建或未绑定。

处理方式：

```bash
set -a
source .env.production.local
set +a
K8S_NAMESPACE=etl ./scripts/apply-production-secrets.sh
kubectl -n etl rollout restart deployment/humanthread-web
kubectl -n etl rollout status deployment/humanthread-web --timeout=300s
```

### K8s 拉取阿里云镜像失败

确认 `aliyun-registry` 存在且 deployment 引用了该 Secret：

```bash
kubectl -n etl get secret aliyun-registry
kubectl -n etl describe pod <pod-name>
```

### SSH 无法进入 hk-prod

如果执行 `ssh -i ~/.ssh/hkprod -o IdentitiesOnly=yes root@38.76.202.170` 无响应或直接断开：

- 确认私钥权限为 `600`，并确认当前网络允许访问生产机 22 端口。
- 使用 `ssh -vvv` 仅在本地排障，输出中不得包含私钥内容。
- 先完成镜像构建和推送。
- 不执行生产 Compose 发布。
- 记录阻塞点，等 SSH 通路恢复后从“生产 Docker Compose 部署”继续。

### 登录页返回 This page couldn’t load

如果 `/login` 显示 `This page couldn’t load`，优先检查是否存在旧的 `ht_workbench_session` Cookie：

```bash
curl -sS -D /tmp/login.headers -o /tmp/login.html 'https://internal.example.com/login?redirectTo=%2Fdashboard' \
  -H 'Cookie: ht_workbench_session=invalid-session-cookie'
sed -n '1,20p' /tmp/login.headers
```

已修复的行为是：

- 无效或过期的 `ht_workbench_session` 不再让页面 500。
- 登录页会自动退回到可渲染状态。
- 受保护页面会直接重定向到 `/login`。

如果再次出现 500，查看内部 K8s 日志：

```bash
kubectl -n etl logs deploy/humanthread-web --since=5m | rg 'Workbench session cookie is invalid|Workbench session cookie has expired'
```

### 客户端下载包为空或 404

内部 K8s：

```bash
kubectl -n etl get pvc humanthread-web-downloads
kubectl -n etl exec <web-pod> -- ls -lh /app/apps/web/public/downloads/local-agent
```

生产 Docker Compose：

```bash
ls -lh /data/humanthread/downloads/local-agent
```
