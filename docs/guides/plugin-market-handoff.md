# 插件市场改造：交接说明

> 本文件用于新会话快速接手 HT100203 目标。

## 目标与当前状态

**目标**：把插件市场从技术基础库升级为业务场景能力市场。

| 阶段 | 任务 | 状态 |
|---|---|---|
| 1 | HT100204 种子数据与市场可用 | ✅ in_review |
| 2 | HT100205 remote_connector 端到端 | ✅ in_review，真机验证通过 |
| 3 | HT100206 首批业务场景插件 | ✅ in_review，四条场景已交付（见下） |
| 4 | HT100207 开发者生态 | 🔄 上架闭环完成 |

## 已完成的能力（均经真机验证）

```
开发 → 打包 → 签名 → 登记信任根 → 注册 → 上架 → 安装 → 执行器真实调用外部 API
```

- CLI：`ht-plugin init / validate / pack / inspect / keygen / sign / dev`
- 市场：种子数据（11 条基础依赖）+ 上架流程 + 信任根管理界面
- 执行：remote_connector 三种安全约束（端点策略 / 权限 / 资源）

## 关键文件

| 文件 | 作用 |
|---|---|
| `packages/cli-wrapper/src/worker/plugin-remote-connector.ts` | remote_connector 执行器 + 安全校验 |
| `packages/db/src/marketplace-publish.ts` | 上架服务 |
| `packages/db/src/plugin-installations.ts` | 授权与执行 facts |
| `packages/plugin-sdk/src/{signing,dev-runner}.ts` | 签名工具、本地调试 |
| `apps/web/src/app/components/plugins/plugin-trust-roots.tsx` | 信任根界面 |
| `apps/web/src/app/api/plugins/marketplace-publish/route.ts` | 上架 API |

## 重要经验（踩过的坑）

1. **dist 过期会让验证失真**
   改源码后必须重建。用 `node scripts/check-workspace-builds.mjs` 预检。
   曾出现「测试全绿但 web 跑旧代码」，导致多轮验证结论不可信。

2. **remote_connector 端点只能来自公司策略**
   manifest 禁止声明 `baseUrl`，否则插件可把数据发往任意地址。

3. **凭据只能取插件声明的**
   早期误用模型密钥，会把平台密钥发给第三方。

4. **链路有多处逐字段重建**
   端点透传需同时改 3 处：resolver、snapshot 构造、Worker 解析。
   任何一处漏掉都会让端点变成 undefined。

5. **信任根 publisherId 必须匹配 manifest**
   这不是缺陷，是正确校验。

## 阶段3 已交付（2026-11-30）

用户确认：**四条场景全做**，形态为 `remote_connector + 自建适配服务`。

新增包：

| 路径 | 作用 |
|---|---|
| `apps/plugin-connector/` | 适配服务：四个连接器 + 最小 HTTP 外壳（`POST /invoke`） |
| `examples/plugins/scenarios/gitlab/` | 项目 / 分支 / CI 状态 / 触发流水线（4 节点） |
| `examples/plugins/scenarios/feishu/` | 发消息 / 查日程 / 审批状态（3 节点） |
| `examples/plugins/scenarios/document/` | PDF 解析 / OCR / Word / Excel（4 节点） |
| `examples/plugins/scenarios/database/` | 只读查询 / 报表导出（2 节点） |

三条真机冒烟已验证：真实 MySQL 只读会话、真实内网 GitLab 401、真实飞书开放平台鉴权拒绝。

**未完成**：OCR 执行器（`executor_not_configured`）、飞书/GitLab 业务成功路径、市场真机安装、PostgreSQL 执行器、病毒扫描（`pending_scan`）。

实施计划：`需求文档/2026-11-30-HT100206-插件市场阶段3实施计划.md`
验收记录：`需求文档/2026-11-30-HT100206-插件市场阶段3业务场景插件验收记录.md`

## 接手必读：两条当前阻塞

1. **内网 GitLab TLS 证书已过期**（`CN=*.luckydcms.com`，2026-11-29 23:59:59 GMT 到期）。
   `git fetch/push` 与 `pnpm git:verify-sync` 默认失败，需 `GIT_SSL_NO_VERIFY=1` 临时绕过，
   根因须由运维续签证书解决。
2. **`scripts/smart-team-schema-runner.test.mjs` 回滚基线不符**：在 `445d01b5` 即失败，
   与插件市场无关；修改 pin 属 schema 评审事项，勿顺手改。
3. **`apps/web` lint 缺 `eslint-plugin-import`**：环境性缺依赖，非代码问题。

## 环境

- 内网 GitLab：`https://internal.example.com/openclaw/humanthread.git`
- 平台：`https://internal.example.com`
- 仓库路径：`/Users/caoty/IdeaProjects/humanThread-internal-main-20261122`
- 最新提交：`63162391`

## 验证命令

```bash
node scripts/check-workspace-builds.mjs              # 构建一致性（11 个包，含 apps/plugin-connector）
pnpm --filter @humanthread/plugin-connector test     # 适配服务 77 条（含 3 条真机冒烟）
pnpm --filter @humanthread/ht-cli test               # Worker 598 条
pnpm --filter @humanthread/db test                   # db（2 条既有失败与环境相关）
pnpm test:scripts                                    # 脚本 161 条（1 条既有 smart-team 失败）
GIT_SSL_NO_VERIFY=1 pnpm git:verify-sync             # 同步校验（证书过期期间需绕过）
```

## 关键设计约束（新增，勿违背）

- **manifest 禁止声明 `baseUrl`**：端点只能由公司策略下发（`9fafcf18` 起强制）。
  `examples/plugins/remote-health/test.mjs` 曾反向断言，已于 `63162391` 修正。
- **适配服务不是通用代理**：未注册的 `nodeType` 一律 404，必须先 `findNode` 再分发。
- **上游失败只回报状态码**：绝不回传响应体（可能含内部地址或回显凭据）。
- **数据查询三重只读**：SQL 闸门 → 会话/事务只读 → 数据库只读账号，缺一不可。
- **未实现的能力必须显式标记**：OCR 返回 `executor_not_configured`，不返回空文本冒充成功。
