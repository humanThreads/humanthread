# 网关 HA 真实 Redis 切主烟测（U8）

本文记录 `scripts/local-gateway/failover-smoke.mjs --live` 的真实环境用法与 2026-11-04 的内网验证结果。默认 `--dry-run` 使用内存 Redis 与内存共享状态，不访问任何外部依赖；`--live` 连接真实 Redis，并用 SQLite 共享卷执行真实租约、切主、fencing 与共享卷写入校验。

## 前置条件

- 网关已构建：`pnpm --filter @humanthread/local-gateway build`
- 可访问的真实 Redis（`redis://host:port`），生产环境建议专用实例或独立 DB，避免与业务键混用。
- 共享状态卷路径可选：默认在系统临时目录创建 SQLite 文件并在结束后删除；指定 `HUMANTHREAD_GATEWAY_HA_SHARED_STATE_PATH` 时该文件保留，便于检查。
- 可选变量：
  - `HUMANTHREAD_GATEWAY_HA_REDIS_PASSWORD`：Redis 密码，不落盘、不写入文档。
  - `HUMANTHREAD_GATEWAY_HA_REDIS_DB`：Redis DB 编号（0-15）。
  - `HUMANTHREAD_GATEWAY_HA_LEASE_TTL_MS`：实跑租约 TTL，默认 6000ms；真实 Redis 的 TTL 按真实时间过期，脚本会等待 `TTL + 500ms` 再验证切主。

## 执行

```bash
kubectl -n <namespace> port-forward svc/<redis-service> 16379:6379 &
HUMANTHREAD_GATEWAY_HA_REDIS_URL=redis://127.0.0.1:16379 \
  node scripts/local-gateway/failover-smoke.mjs --live
```

脚本使用随机 HA 组标识（`live-<16位hex>`），只写入 `humanthread:gateway:ha:*` 前缀键，结束时删除租约、epoch 与共享卷测试键。

## 覆盖的检查（9 项）

1. 真实 Redis `PING` 与共享卷可创建；
2. 主节点取得租约并发布组级 leadership；
3. 续租保持同一 epoch；
4. 租约有效时备节点不选主（`lease_held`）；
5. 真实 TTL 过期 + 确认窗口后备节点切主并提升 epoch；
6. 旧主全部关键操作（dispatch / sign-session / credential-write / budget-settle）返回 `gateway_fenced`；
7. 共享卷拒绝旧 epoch 写入；
8. 新主写入共享卷并回读一致；
9. 租约、epoch 与共享卷测试键清理完成。

## 2026-11-04 内网实跑结果

- 环境：内网 K8s 集群内 Redis 服务（只读端口转发到本机 `127.0.0.1:16379`，未使用生产业务键）。
- 命令：`HUMANTHREAD_GATEWAY_HA_REDIS_URL=redis://127.0.0.1:16379 node scripts/local-gateway/failover-smoke.mjs --live`
- 结果：`HA live smoke passed: 9 checks`，9 项全部 `ok`。
- 配套单测：`node --test scripts/local-gateway/failover-smoke.test.mjs` → 3/3 通过（dry-run 8 项、`--live` 缺 Redis 时以退出码 2 失败关闭、未知参数拒绝）。

## 未覆盖边界（如实标注）

- 仅在单个真实 Redis 实例上验证租约语义，未验证 Redis 主从切换、哨兵/集群故障转移或网络分区。
- 未在真实双网关 Pod 上执行杀主/暂停容器故障注入；`deploy/local-gateway/k8s/ha.yaml` 仍未 apply。
- 真实 NFS/PVC 共享卷仅以本机 SQLite 文件模拟卷路径，未在两个 Pod 同时挂载同一 RWX PVC 上验证并发写。
- 真实企业 Redis 的 TLS、ACL、密码策略未在内网实例上验证。
