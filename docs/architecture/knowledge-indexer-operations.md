# 知识索引服务运维说明

## 部署边界

`knowledge-indexer` 与 Qdrant 部署在 `hk-prod`，使用独立容器、独立数据卷和独立健康检查。Qdrant 只绑定 `127.0.0.1:6333` 与 `127.0.0.1:6334`，不经过 Caddy，不暴露公网。

## 数据与模型

- Qdrant 数据目录：`/data/humanthread/qdrant`。
- 本地模型目录：`/data/humanthread/models/bge-small-zh-v1.5`，容器内只读挂载到 `/models/bge-small-zh-v1.5`。
- 模型摘要、维度、tokenizer 版本和量化信息通过环境变量固定；模型升级必须创建新 Embedding Profile 并重建索引。

## 启动顺序

1. 启动 Qdrant，确认健康检查通过。
2. 通过 SSH 本地端口转发或同网 DBX Web 连接检查 collection、alias 和 payload index。
3. 启动 `knowledge-indexer`，确认 `/health` 返回 `qdrant: true`。
4. 通过平台创建索引 Job，观察 `chunking -> embedding -> indexing -> activating -> active`。
5. 只有 alias 切换完成后，知识条目才会标记为可检索。

## DBX 连接

DBX 使用 `qdrant` 连接类型。生产环境不应为 DBX 开放公网端口；优先使用 SSH 本地端口转发到 `127.0.0.1:6333`，或使用与 `hk-prod` 同网可达的 DBX Web 后端。DBX 凭据不写入仓库、文档或验收证据。

## 回滚与故障

- Qdrant 不可用时，索引 Job 进入失败或等待状态，旧 alias 继续提供检索。
- 新 collection 构建失败时不得切换 alias，也不得删除旧 collection。
- 升级前创建 snapshot；恢复验证通过后再删除旧索引版本。
- 真实双连接 MySQL、真实数据库回填、真实 Qdrant 索引和 `hk-prod` 容量基准仍需在部署环境执行并记录证据。
