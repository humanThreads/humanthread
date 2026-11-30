# 更新记录

## 2026-10-13 — 全仓库版本统一到 0.1.6

- 根包 `humanthread` 与全部工作区包统一为 `0.1.6`：客户端
  （`local-agent`、`mobile-android`、`desktop-design-preview`）、Web、
  Worker、知识索引器、实时中继、`ht` CLI 及所有 `packages/*`。
- Android `versionName` 与 Desktop 打包版本均从根包读取，因此客户端制品版本
  随根包同步为 `0.1.6`。
  `apps/desktop-design-preview` 为内部预览包，本次一并统一版本号，但仍不参与发布。
- 私有化部署不再渲染本地客户端下载目录：工作台下载入口与 `/downloads`
  直接跳转到官网 `https://www.humanthread.cn/downloads`。

## 2026-09-23 — 初始化

首次建立更新记录，记录仓库当前状态。本文件从本次初始化开始维护，此前的逐次发布明细保留在 `docs/releases/release-notes.md`。

### 版本

| 组件 | 版本 |
| --- | --- |
| 根包 `humanthread` | 0.1.5 |
| `@humanthread/web` | 0.1.5 |
| `@humanthread/local-agent` | 0.1.6 |
| `@humanthread/mobile-android` | 0.1.6 |
| `@humanthread/desktop-design-preview` | 0.0.0（内部预览，不参与发布） |
| `@humanthread/orchestration-worker` | 0.1.2 |
| `@humanthread/knowledge-indexer-service` | 0.1.2 |
| 其余 `packages/*` | 0.1.2 |

### 当前能力

- **交付工作台**：公司 / 个人空间、项目、统一任务、文档、站内信与搜索。
- **Loop 编排**：图执行引擎、项目级与任务级作用域、人工门禁、子 Loop、失败分类与事务化重试、不可变运行快照。
- **Agent 与执行环境**：Space 级 Agent Profile、本地 Agent（Electron）、Linux Worker 池、Docker 与 Kubernetes 部署形态。
- **MCP 接入**：文档、项目、任务、知识与工作流交互工具，按项目访问边界鉴权。
- **项目知识库**：候选批次提交与审核、不可变版本、混合检索、架构视图、自动审核策略配置。
- **项目定时任务**：定时任务清单、历史运行日志与运行报告，支持手动执行、状态筛选、worker 与 local agent 两种执行方式，内容支持平台托管与 Loop 自管。

### 交付形态

- Web 与编排 Worker：`registry.cn-shanghai.aliyuncs.com/luckydata/humanthread-web:20260923094656-1d61a2e0`
- 知识索引服务与 Qdrant：由 Docker Compose 在本机编排。
- Desktop 0.1.5：macOS arm64 `.dmg`、Linux x64 `.AppImage`。
- Android 0.1.5：universal APK。构建脚本默认产出 release 变体，并提供正式 keystore 注入能力；0.1.4 首版使用测试签名（debug keystore），正式签名需由 Jenkins 凭据库提供。

### 已知边界

- macOS DMG 为 ad-hoc 签名，未做 Apple 公证，首次打开可能提示"无法验证开发者"。
- Linux AppImage 已完成构建与哈希校验，但未在真实 Linux 桌面会话做 GUI 启动验收。
- Android 正式签名依赖 `HUMANTHREAD_ANDROID_KEYSTORE_*` 注入；0.1.4 首次发布使用的是测试签名 APK。
- Windows Desktop 产物未签名。
- 生产发布流水线依赖外部镜像拉取；镜像拉取失败时需按 `docs/releases/` 中的记录做局部重建。
