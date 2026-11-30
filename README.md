# HumanThread

HumanThread 是一个 self-hosted 的 AI 交付平台。任务、文档、执行、审批都在同一个工作区里，谁改了什么、卡在哪一步、结果有没有人确认，都能在任务页上翻到。

- 官网：<https://www.humanthread.cn>
- 开源仓库：<https://github.com/humanThreads/humanthread>
- 默认分支：`main`

## 它解决的是什么

用 AI 干活时，真正麻烦的不是生成，而是生成之后的事情：这段代码是谁让写的、跑完没有、结果谁看过、要不要重跑。这些信息通常散在聊天窗口、终端滚动历史和某个人电脑上的临时脚本里，过两周就拼不回来了。

HumanThread 的做法是把这些动作都挂到同一个 Task 上。Agent 跑完不等于交付完成，得有人看、有人点确认，状态才会往前走。中途卡住时，卡在哪一环、缺什么，也写在任务里，而不是靠人脑记。

## 主要概念

| 概念 | 是什么 |
| --- | --- |
| Space | 公司空间或个人空间，决定数据归谁、谁能看 |
| Project | 装目标、里程碑、成员、任务和文档的容器 |
| Task | 实际干活的单位。派发、阻塞、验收、跟进都在它身上 |
| Document | Markdown 文档，带版本历史，挂在项目或交付上下文下 |
| Agent Profile | 绑在 Space 上的 Agent 配置，任务派发和 Loop 节点会用到 |
| Loop | 图结构的工作流，可以带人工门禁、子 Loop，作用域分项目和任务 |
| Knowledge | 项目知识库，含候选批次、审核、不可变版本、向量索引 |
| Scheduled Task | 定时任务，绑一个 Loop，按 cron 触发 |

## 设计上坚持的几件事

1. 公司所有权、个人身份、项目成员关系始终写明，不做隐式推断。
2. 人工执行和自动执行共用同一个 Task，Agent 和 Loop 不能自己宣布交付完成。
3. 下一步该做什么、为什么卡住、等谁审批，页面上要能直接看到。
4. 文档和决策留在产生它们的地方，不搬到别处归档。
5. Web、Desktop、Agent、MCP 走同一套权限和审计，没有后门入口。

## 代码结构

```text
apps/
  web/                      Web 工作台与服务端 API（Next.js）
  local-agent/              Desktop 客户端与本地 Agent（Electron）
  orchestration-worker/     编排 Worker：Loop 调度、索引派发、定时任务
  knowledge-indexer/        知识索引服务（本地中文 Embedding + Qdrant）
  local-gateway/            公司内网执行网关（Node + SQLite）
  mobile-android/           Android 客户端
  desktop-design-preview/   桌面端设计预览
packages/
  db/                       Prisma schema、领域服务与数据访问
  shared/                   Web 与客户端共享的类型和契约
  orchestration-core/       Loop 图、调度与门禁
  workflow-core/            工作流核心模型
  cli-wrapper/              CLI 回调包装器
  project-loop-sync/        项目 Loop 同步
  workbench-client/         工作台客户端
  knowledge-indexer/        分块、Embedding 与向量库适配
prisma/                     schema、seed 与运维脚本
deploy/                     Docker Compose 生产编排
k8s/                        Kubernetes 清单
docs/                       产品、架构、路线图、发布与验收记录
```

## 技术选型

- Web 与服务端：Next.js、React、TypeScript
- 数据库：MySQL + Prisma
- Desktop：Electron + React，内置 Codex TUI 代理
- 移动端：Android 原生
- 编排：自研 Loop 引擎，支持图执行、人工门禁、子 Loop、失败分支
- 知识检索：Qdrant，配本地中文 Embedding `bge-small-zh-v1.5`（512 维）
- 部署：Docker / Docker Compose / Kubernetes，Jenkins 负责出镜像
- 工具链：pnpm workspace、Vitest、TypeScript

## 线上服务

| 用途 | 地址 |
| --- | --- |
| 官网 / Web 工作台 | <https://www.humanthread.cn> |
| 健康检查 | <https://www.humanthread.cn/api/health> |
| 数据库健康检查 | <https://www.humanthread.cn/api/health/db> |
| MCP 入口（POST） | `https://www.humanthread.cn/api/mcp` |

## 镜像

Web 和编排 Worker 共用一个镜像，由 Docker Compose 拉起。

```text
registry.cn-shanghai.aliyuncs.com/luckydata/humanthread-web:<tag>
```

标签格式是 `YYYYMMDDHHmmss-<short-sha>`，例如 `20261130143110-cb3d43a4`。生产 Compose 定义在 [`deploy/docker-compose.prod.yml`](deploy/docker-compose.prod.yml)。

同一套服务还包括：

- `humanthread-orchestration-worker`：与 Web 同镜像，跑 Loop 调度、知识索引派发、定时任务扫描
- `humanthread-knowledge-indexer`：本地源码构建的索引服务
- `humanthread-qdrant`：向量库

### 客户端下载

Desktop 产物按平台发布，清单在 `downloads/releases/latest.json`。

| 平台 | 版本 | 产物 |
| --- | --- | --- |
| macOS arm64 | 0.1.6 | `HumanThread.dmg` |
| Linux x64 | 0.1.6 | `HumanThread.AppImage` |

## 本地跑起来

需要 Node.js 24 和 pnpm 10，与生产镜像保持一致。

```bash
pnpm install
pnpm --filter @humanthread/web dev
```

常用命令：

```bash
pnpm test          # 全工作区测试
pnpm typecheck     # 全工作区类型检查
pnpm build         # 全工作区构建
pnpm lint          # 全工作区 lint
```

只跑某个包：

```bash
pnpm --filter @humanthread/web test
pnpm --filter @humanthread/db test
pnpm --filter @humanthread/local-agent test
```

### Desktop

```bash
pnpm --filter @humanthread/local-agent electron:dev
pnpm --filter @humanthread/local-agent package:macos-dmg
pnpm --filter @humanthread/local-agent electron:build -- --win msi
```

### 数据库

```bash
pnpm db:generate
pnpm db:push
pnpm db:seed
```

## 配置与凭据

配置模板见 [`.env.example`](.env.example)。

真实的数据库口令、Token、SSH 私钥、kubeconfig 一律放 Git 忽略的 `.env.production.local` 或部署平台的 Secret，不要进仓库。新增的标识字段统一用 32 位小写十六进制 MD5，存 `CHAR(32)`。

## 发布

生产发布走 Jenkins Job `humanthread-image-release`。镜像先推 Harbor，由 Harbor 同步 Web 和标准 Linux Worker 到阿里云，Jenkins 校验两边 Digest 一致之后，`DEPLOY=true` 才滚动更新。

- 发布流程：[`docs/architecture/jenkins-humanthread-image-release.md`](docs/architecture/jenkins-humanthread-image-release.md)
- 客户端产物上传：[`scripts/releases/README.md`](scripts/releases/README.md)
- 发布历史：[`docs/releases/release-notes.md`](docs/releases/release-notes.md)

## 文档

- [总体设计](docs/product/humanthread-overall-design.md)
- [路线图](docs/roadmap/humanthread-roadmap.md)
- [技术架构](docs/architecture/humanthread-technical-architecture.md)
- [Jenkins 发版平台接入规范](docs/architecture/jenkins-release-platform.md)
- [插件开发指南](docs/guides/plugin-development.md)
- [发布历史](docs/releases/release-notes.md)

## 许可证

Copyright (C) 2026 humanthread · caoty@luckydcms.com

AGPL-3.0 与商业授权双许可，完整条款见 [LICENSE](LICENSE)。

### 开源使用

按 AGPL-3.0，你可以自由使用、修改、分发本项目。需要承担的主要是这几项：

- 分发本项目或修改版时，附上完整源代码，保留许可证和版权声明。
- 通过网络向用户提供修改版服务，也要给这些用户提供对应的完整源代码（AGPL 第 13 条）。这是 AGPL 和 GPL 的关键差别，也是本项目选它的原因。
- 修改版继续以 AGPL-3.0 授权。

自部署、内部使用、私有化交付不受"提供源代码"这一条约束。

### 商业授权

如果你的用法满足不了 AGPL-3.0，比如改完之后作为闭源 SaaS 对外卖，或者嵌进闭源产品分发，可以写信到 **caoty@luckydcms.com** 谈商业授权。

### 贡献

双许可模式下，外部贡献需要先签贡献者许可协议（CLA），授权方才能把贡献同时以 AGPL-3.0 和商业许可发布。流程同样走上面那个邮箱。

开发和提交约定见 [`CONTRIBUTING.md`](CONTRIBUTING.md)，漏洞报告见 [`SECURITY.md`](SECURITY.md)。写插件的话从 [`docs/guides/plugin-development.md`](docs/guides/plugin-development.md) 开始，不用改主仓库。

## 更新记录

见 [`CHANGELOG.md`](CHANGELOG.md)。更早的逐次明细在 [`docs/releases/release-notes.md`](docs/releases/release-notes.md)。
