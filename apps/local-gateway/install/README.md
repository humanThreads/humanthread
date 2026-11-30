# 本地网关安装矩阵（HT100146）

对应设计：《需求文档/2026-11-04-本地网关Web重设计与Worker基础镜像挂载架构》§8.3/§8.4。

| 方式 | 目录 | 交付物 | 状态 |
| --- | --- | --- | --- |
| Linux 原生 | `linux/install.sh` | 原生 systemd 服务（Node.js 进程，不依赖 docker.sock） | 已实现，脚本级测试覆盖；真实 systemd 目标机 **待验证** |
| Kubernetes | `kubernetes/install.sh` | 仅生成资源清单（Ingress `lucky37`），人工 `kubectl apply -k` | 已实现，脚本级测试覆盖；真实集群 **待验证** |
| 离线包 | `offline/` | bundle tar.gz + manifest sha256 + 签名，无外网安装 | 已实现，脚本级测试覆盖；真实 cosign/notation **待验证** |
| Docker | `apps/local-gateway/Dockerfile`、`deploy/local-gateway/` | 固定 digest 镜像 + 命名卷 + 只读根文件系统 | 复用既有 Docker 交付物；本次未新增 Docker 安装脚本 |

## 统一安装约定

1. **一次性绑定 token 只经标准输入投递**：`printf '%s' "$TOKEN" | ... install.sh`。
   token 不进入 argv、env、日志；落 0600 临时文件（Linux 为
   `/run/humanthread-gateway-input/binding-token`），只读路径供网关读取，注册成功后
   由网关进程删除（`src/onboarding/token-delivery.ts`）。
2. **安装前不改变宿主**：Linux 安装器先校验发布物摘要、签名、包结构、依赖与 8 步
   就绪门禁，全部通过后才创建用户/目录、解包与 enable/start。
3. **8 步就绪门禁**（`linux/onboard-gate.mjs`，可单独运行）：
   `bind → environment → state-storage → worker-mounts → capacity-slots →
   model-credentials → probes → ready`。任何一步失败输出 `gateway_not_ready` 且非零退出；
   「容器 Running / 页面可打开」不构成就绪证据（平台/Worker/模型/存储四项探针都必须通过）。
4. **Kubernetes 只生成不接管**：不执行 `kubectl apply/create/delete/rollout`；
   `--verify-cluster` 只做只读 `kubectl get` 回读 ConfigMap/Secret，不一致或读不到即
   fail closed。
5. **不可变发布物**：Linux 用 `--release-bundle` + `--release-digest sha256:...`；
   K8s 镜像必须 `@sha256:` 固定 digest 且与 `--image-digest` 一致。

## 退出码

| 退出码 | 含义 |
| --- | --- |
| 0 | 成功（Linux 服务 active / K8s 清单已生成 / 离线包校验通过） |
| 2 | 参数、依赖或发布物校验失败（宿主未被改动、未生成清单） |
| 3 | 就绪门禁 `gateway_not_ready`，或 ConfigMap/Secret 回读失败（fail closed） |
| 4 | Linux 服务启动后未处于 active |

## 测试

```bash
node --test apps/local-gateway/install/linux/install.test.mjs \
  apps/local-gateway/install/kubernetes/install.test.mjs
node --test apps/local-gateway/install/linux/onboard-gate.test.mjs \
  apps/local-gateway/install/offline/verify-offline-bundle.test.mjs
```

测试通过 `--prefix <临时目录>` + 伪 systemd/cosign/kubectl 命令模拟目标机，
不会真的创建用户、写 `/etc` 或触碰集群。

## 已知限制（需目标机复验）

- 真实 systemd：`systemctl enable --now`、`systemd-analyze verify` 与
  `ProtectSystem=strict`/`PrivateDevices` 等加固项仅做脚本级验证，**待目标 Linux 机验证**。
- 真实签名：cosign keyless、notation trust store 未验证，**待目标机验证**。
- Kubernetes 真实集群的 Ingress `lucky37` class、RBAC 与 PVC 存储类能力未验证，**待验证**。
- shellcheck 未在开发环境安装，未执行静态 shell lint（脚本以 `bash -n` 语法检查与
  node:test 运行时用例替代）。

## 目录与卷合同

- `/var/lib/humanthread-gateway`：网关状态目录（SQLite、`master.key`、注册信息），0700。
- `/data`：Worker 共享数据根（项目挂载、任务工作目录），Worker 与网关共同访问；
  Docker 方式用命名卷，K8s 方式用 `ReadWriteMany` PVC，Linux 原生方式建
  `<prefix>/data` 并写入 `HUMANTHREAD_GATEWAY_WORKER_DATA_ROOT`。
- `/logs`：集中历史日志根，网关与 Worker 都写入；可用
  `HUMANTHREAD_GATEWAY_LOGS_DIR` 覆盖（必须绝对路径）。Docker 方式挂命名卷，
  K8s 方式挂 `humanthread-gateway-logs-<ha-group>` RWO PVC，Linux 原生方式建
  `<prefix>/logs` 并加入 systemd `ReadWritePaths`。

## HA 主备运行配置（U8）

同一 HA 组的主备节点共享一份状态目录，并通过 Redis 租约选出唯一 leader：

- `HUMANTHREAD_GATEWAY_HA_GROUP_REF`：HA 组标识（与安装命令中的组 ID 一致）。
- `HUMANTHREAD_GATEWAY_HA_SHARED_STATE_PATH`：组级共享卷中的 SQLite 状态文件路径
  （必须是所有节点可见的 RWX 路径）。
- `HUMANTHREAD_GATEWAY_HA_REDIS_URL`：租约用 Redis 地址；密码只通过
  `HUMANTHREAD_GATEWAY_HA_REDIS_PASSWORD`（Secret 注入）提供，不写入仓库。
- 可选：`HUMANTHREAD_GATEWAY_HA_REDIS_DB`（默认 0）、`HUMANTHREAD_GATEWAY_HA_LEASE_TTL_MS`
  （默认 15000）、`HUMANTHREAD_GATEWAY_HA_RENEW_MS`（默认 5000）、
  `HUMANTHREAD_GATEWAY_HA_CONFIRM_WINDOW_MS`（默认 30000）。

共享状态路径与 Redis 地址同时配置才启用 HA；只配置其一保持单机模式。主备清单模板见
`deploy/local-gateway/k8s/ha.yaml`（仅模板，未经集群 apply 验证）。

**已验证**：租约/fencing/选派/旧主拒绝/Redis 不可用不选主的单测与本地 `failover-smoke --dry-run`。
**待验证**：真实 Redis（含网络分区、主从切换、TLS）、真实 K8s RWX 卷上的杀主/切换、
管理页面 leader hint 展示。

## 挂载后端适配器（U6/U8 扩展）

网关内置以下真实适配器（库层，按注入的挂载配置选择；运行时接线仍在后续单元）：

- `webdav`：`createWebdavBackendAdapter`，PROPFIND 校验/配额、写探针、只读根拒绝；
  测试环境真实 WebDAV 已烟测通过（根只读、`/home` 可写）。
- `nfs` / `pvc`：`createHostPathBackendAdapter`，校验宿主机挂载路径与
  `expectedMountPath` 一致，避免 NFS 未挂载时静默写本地盘。
- `minio-csi`：只接受已经 CSI/缓存物化为绝对路径的卷；对象存储直挂继续拒绝。
- 宿主机挂载发现、WebDAV 同步缓存、MinIO 卷绑定尚未实现，**待后续接线验证**。
