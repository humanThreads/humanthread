# 迁移事件存储真实数据库回读（U12.2）

本文记录 `scripts/local-gateway/verify-migration-db-live.mjs` 的真实数据库校验用法与 2026-11-04 内网测试库结果。平台迁移批次状态以 `OrchestrationEvent`（`aggregateType=gateway_migration_batch`）承载，本脚本验证真实数据库写入、按公司摘要查询、事件回放、跨公司隔离与清理。

## 前置条件

- `packages/db` 已构建：`DATABASE_URL=mysql://placeholder:placeholder@localhost:3306/placeholder pnpm --filter @humanthread/db build`
- 连接真实测试数据库：设置 `DATABASE_URL`，或提供 `HUMANTHREAD_TEST_DATABASE_{HOST,PORT,NAME,USERNAME,PASSWORD}`。
- 脚本不会打印连接串或凭据；只使用随机生成的公司/项目/批次标识。

## 执行

```bash
node scripts/local-gateway/verify-migration-db-live.mjs --live
```

不带 `--live` 时只输出“待验证”并以 0 退出，不会访问数据库。

## 覆盖的检查（5 项）

1. 合成 `created`/`dispatched` 事件写入真实数据库；
2. `listGatewayMigrationBatches` 按公司摘要过滤并回放为 `dispatched`；
3. `loadGatewayMigrationBatch` 单批次回读字段与写入一致（项目、HA 组、绑定版本、操作者摘要、清单计数）；
4. 其他公司标识查询不可见（公司摘要隔离）；
5. 本次插入的事件与聚合序列已删除（`finally` 中清理，失败也会执行）。

## 2026-11-04 内网测试库结果

- 环境：内网测试数据库（`HUMANTHREAD_TEST_DATABASE_*`，凭据只从环境读取，未落盘）。
- 命令：`node scripts/local-gateway/verify-migration-db-live.mjs --live`
- 结果：`migration db live check passed: 5 checks`，5 项全部 `ok`。
- 配套单测：`node --test scripts/local-gateway/verify-migration-db-live.test.mjs` → 2/2 通过（默认待验证、未知参数拒绝）。

## 未覆盖边界（如实标注）

- 未通过真实平台 HTTP API/登录会话执行“创建批次→下发→网关回执→清理”，仅验证事件存储与回放的真实数据库读写。
- 未连接真实网关进程消费一次性交换包；回执签名校验仍为单元/集成测试覆盖。
- 未在真实项目上执行清理与回滚（需要真实模型站点、环境凭证与网关绑定数据）。
- 脚本写入的是合成事件而非真实迁移数据，清理后不保留批次历史。
