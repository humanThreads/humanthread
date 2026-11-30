# 环境配置与凭据保管

本指南规定 HumanThread 测试与生产环境的配置边界。它只说明变量名、文件位置和操作约束，不记录任何真实密码、私钥或可直接连接生产环境的地址。

## 文件与责任边界

| 环境 | 保存位置 | 是否提交 | 内容 |
| --- | --- | --- | --- |
| 测试数据库与开发 Jenkins | `.env.dev.local` | 是，受控例外 | `HUMANTHREAD_TEST_DATABASE_*`、测试集群标识与 `HUMANTHREAD_DEV_JENKINS_*` |
| 测试 Kubernetes 凭据 | 本机忽略的 kubeconfig 或 Kubernetes Secret | 否 | API 地址、证书、Token、context |
| 生产 Web / 数据库管理入口 | `.env.production.local` | 否 | `HUMANTHREAD_PROD_*` 连接元数据与数据库凭据 |
| 生产 SSH 私钥 | 本机 SSH 文件 | 否 | 私钥文件本身；环境文件只保存路径 |

`.env.example` 只保留变量名和空值示例。不要把任何真实密码、Token、私钥内容或 kubeconfig 内容写入模板、文档、源码、日志或评审消息。

## 测试环境

测试环境使用仓库根目录的 `.env.dev.local`。该文件是仓库所有者明确授权的受控例外：可以提交测试数据库的主机、用户名和密码，以及开发 Jenkins 的地址和令牌；不得扩展为生产凭据或其他系统的凭据存放处。

当前变量如下：

```dotenv
HUMANTHREAD_TEST_K8S_CLUSTER="internal"
HUMANTHREAD_TEST_DATABASE_HOST="<test-db-host>"
HUMANTHREAD_TEST_DATABASE_PORT="3306"
HUMANTHREAD_TEST_DATABASE_NAME="humanthread"
HUMANTHREAD_TEST_DATABASE_USERNAME="<test-db-user>"
HUMANTHREAD_TEST_DATABASE_PASSWORD="<test-db-password>"
HUMANTHREAD_DEV_JENKINS_URL="<development-jenkins-url>"
HUMANTHREAD_DEV_JENKINS_TOKEN="<development-jenkins-token>"
```

内网测试数据库名固定为 `humanthread`。Kubernetes API 地址、context 和认证材料仍不得写入本文件或仓库；内网应用连接串由发布操作按上述变量构造并写入 Kubernetes Secret，不得记录完整 `DATABASE_URL`。

## 生产环境

生产连接信息只写入根目录 `.env.production.local`，该文件被 Git 忽略。使用以下变量描述两台 SSH 管理主机及数据库凭据：

```dotenv
HUMANTHREAD_PROD_WEB_SSH_HOST="<production-web-ssh-host>"
HUMANTHREAD_PROD_WEB_SSH_USERNAME="root"
HUMANTHREAD_PROD_WEB_SSH_IDENTITY_FILE="~/.ssh/<production-key>"
HUMANTHREAD_PROD_DATABASE_SSH_HOST="<production-db-ssh-host>"
HUMANTHREAD_PROD_DATABASE_SSH_USERNAME="root"
HUMANTHREAD_PROD_DATABASE_SSH_IDENTITY_FILE="~/.ssh/<production-key>"
HUMANTHREAD_PROD_DATABASE_USERNAME="<production-db-administrator-user>"
HUMANTHREAD_PROD_DATABASE_PASSWORD="<production-db-administrator-password>"
HUMANTHREAD_PROD_APPLICATION_DATABASE_HOST="<production-application-db-host>"
HUMANTHREAD_PROD_APPLICATION_DATABASE_PORT="3306"
HUMANTHREAD_PROD_APPLICATION_DATABASE_USERNAME="<production-application-db-user>"
HUMANTHREAD_PROD_JENKINS_URL="<production-jenkins-url>"
HUMANTHREAD_PROD_JENKINS_TOKEN="<production-jenkins-token>"
```

生产配置经只读核对后确认：运行中的 Web 与 Worker 容器使用同一内网 MySQL 路由 `192.0.2.10:3306`，并使用独立的应用账号。`HUMANTHREAD_PROD_DATABASE_SSH_*` 与 `HUMANTHREAD_PROD_DATABASE_USERNAME` / `HUMANTHREAD_PROD_DATABASE_PASSWORD` 仅用于数据库主机管理，不能替代应用 `DATABASE_URL` 的账号或地址。生产 `DATABASE_URL` 保留部署端已验证的完整连接串，且不得写入本文档或任何已提交文件。

SSH 私钥必须继续保存在本机的 SSH 文件路径中，禁止复制到 `.env.production.local`、Docker 镜像、Kubernetes 清单或仓库。公网 SSH 管理入口不能作为生产应用数据库地址。

生产 Jenkins 地址与令牌只保存在 `.env.production.local` 或部署 Secret 中。即使开发与生产临时使用同一 Jenkins 服务，也必须使用独立的 `HUMANTHREAD_DEV_JENKINS_*` 和 `HUMANTHREAD_PROD_JENKINS_*` 变量，避免生产配置被提交到仓库。

## Worker 凭据加密密钥

Worker Pool 引导令牌与 Worker 模型站点 API Key 使用两把独立密钥加密落库：

```dotenv
HUMANTHREAD_WORKER_POOL_TOKEN_ENCRYPTION_KEY=""
HUMANTHREAD_WORKER_MODEL_SITE_ENCRYPTION_KEY=""
```

约束：

- 两者都必须是 32 字节密钥，使用 64 位十六进制或 Base64 表示。
- 只在创建集群 Secret 时生成一次。已存在数据的集群丢失密钥后不得重新生成，
  否则所有已加密的令牌和 API Key 都无法解密，平台只会返回
  “Worker Pool 注册凭据不可用 / Worker model site decryption is unavailable”。
- 丢失后必须从原密钥保管处恢复，或由管理员重新录入对应的 Pool 令牌与模型站点
  API Key；两条路径都不得把明文写入仓库、文档、日志或评审消息。
- 内网发布脚本会在 Secret 不存在时为全新集群创建这两把密钥；如果 Secret 已存在
  但缺少其中一把，发布会直接失败，避免静默覆盖。

## 插件等待恢复密钥

插件等待恢复票据使用 AES-256-GCM 加密，并由 SHA-256 摘要再次校验：

```dotenv
HUMANTHREAD_PLUGIN_WAIT_ENCRYPTION_KEY=""
```

约束：

- Web 与 orchestration Worker 必须配置完全相同的值；Web 加密并解密后交给
  Worker，orchestration Worker 在到期时解密并重新排期同一 Attempt。
- 密钥必须是 32 字节值，使用 64 位十六进制或 Base64 表示。
- 密钥只保存在部署 Secret 或 Git 忽略的生产配置中，不得写入仓库、日志、
  任务证据或评审消息。
- 已存在等待票据的集群丢失该键时，不得自动生成替代值。恢复原键后再继续；
  否则历史等待票据无法通过认证，相关节点会安全失败而不会恢复执行。

## 操作检查清单

1. 测试数据库操作前，确认命令显式加载 `.env.dev.local`，并确认目标、数据库名和权限范围。
2. Kubernetes 操作前，使用本机受控 kubeconfig 或由平台注入的 Secret；不得把认证材料加入 Git。
3. 生产操作前，确认 `.env.production.local` 存在且未被 Git 跟踪，SSH 私钥文件权限受限。
4. 发版与评审时，执行 `git status --ignored` 和凭据扫描，确认除了受控的 `.env.dev.local` 外没有环境文件或密钥进入提交。
