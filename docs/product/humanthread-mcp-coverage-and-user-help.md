# HumanThread MCP 覆盖范围审计与用户帮助文档

状态：待用户审阅

审计日期：2026-10-11

审计对象：`/api/mcp` 个人账号 MCP、设置页 MCP 凭据、帮助中心 MCP 接入说明

## 一、结论摘要

本次审计从用户任务出发核对 MCP，而不是只看接口数量。结论如下：

1. **注册工具清单是完整的。** 当前 MCP Server 源代码共注册 64 个工具，其中 63 个为通用工具，`assign_task_branch` 只在 `HUMANTHREAD_DEVELOPMENT_MODES=true` 时注册。现有帮助中心已经逐个覆盖这 64 个工具名，没有工具名遗漏。
2. **产品能力覆盖不完整。** 用户能在 Web 工作台完成的 Loop 定义与运行、任务关系与文档关联、项目配置、定时任务、通知、审批、报表、模板、公司/Worker/账号设置等，仍有大量能力无法通过个人 MCP 完成。
3. **现有接入说明不完全可用。** 设置页和帮助中心展示的是伪 YAML 片段，字段并非客户端可直接接受的配置；设置页写 `transport: http`，帮助中心写 `transport: streamable-http`，与实际 Streamable HTTP 传输协议和客户端字段也不一致。
4. **部分描述会误导用户。** 例如“读写空间”实际只有空间读取；“写操作需要版本号”并不适用于创建项目、创建任务、创建文档和知识批次提交；`assign_task_branch` 并非所有部署都可用；项目环境凭证读取返回的是加密信封，不是可直接使用的明文。
5. **建议将“MCP 能做什么/不能做什么”作为帮助文档的第一层信息。** 用户配置成功后，最关键的问题不是记住 64 个工具名，而是能判断自己的目标能否由 MCP 完成，以及何时必须回到 Web 工作台。

## 二、用户任务覆盖矩阵

状态定义：

- **已覆盖**：用户可以通过 `/api/mcp` 完成主要动作。
- **部分覆盖**：只能完成一部分，或必须结合 Web、Worker、Agent 等其他入口。
- **未覆盖**：当前个人 MCP 没有对应工具，应明确引导用户到 Web 工作台。
- **需纠正**：能力存在，但当前文档、字段、可用条件或行为说明不准确。

| 用户任务 | MCP 覆盖 | 用户可做什么 | 主要缺口或风险 |
| --- | --- | --- | --- |
| 查看个人空间与公司空间 | 部分覆盖 | `list_spaces` | 只能读取空间，不能创建、修改或管理空间成员，文档不应写成“读写空间” |
| 查看项目、创建项目、写项目目标 | 部分覆盖 | `list_projects`、`create_project` | 不能修改项目名称、目标、可见范围、归档状态等完整基础信息 |
| 项目成员与角色管理 | 未覆盖 | `list_project_members` 只能读取 | 添加、移除、改角色仍必须使用 Web 项目设置 |
| 项目路线图与里程碑 | 已覆盖 | `get_project_roadmap`、`create_project_roadmap`、`update_project_roadmap` | 应先读取最新 `project.version` 和节点版本，再更新 |
| 项目环境变量管理 | 部分覆盖 | `get_project_environment_secrets` 可按名称读取白名单凭证 | 没有变量清单、创建、更新、删除工具；返回值为加密信封，通用聊天客户端通常无法直接解密使用 |
| 仓库、分支、Worker 池、Loop 绑定 | 未覆盖 | 无 | 仍使用 Web 项目设置和 `ht` 同步 |
| 项目定时任务 | 未覆盖 | 无 | 创建、编辑、启停、手动运行、查看运行历史仍使用 Web |
| 查看、创建、编辑、排期、指派单个任务 | 已覆盖 | `list_tasks`、`get_task`、`create_task`、`update_task`、`update_task_schedule`、`assign_task` 等 | 写入需要最新 `expectedVersion`；创建需要 `commandId` |
| 任务评论、参与人、阻塞、提醒、标签、归档 | 已覆盖 | `add_task_comment`、`manage_task_member`、`manage_task_blocker`、`manage_task_reminder`、`manage_task_label`、`set_task_archived` | 操作对象仍是单个任务，没有批量工具 |
| 任务状态流转与验收证据 | 已覆盖 | `submit_task_acceptance_evidence`、`change_task_status` | 状态仍受 TaskPolicy 和验收规则约束，不能绕过规则直接关闭 |
| 任务关系、子任务、任务文档与附件关联 | 未覆盖 | 无 | 依赖、相关任务、子任务、任务关联文档和附件预览仍使用 Web 任务详情 |
| 任务级 Loop 选择、启动运行 | 部分覆盖 | `start_task_loop` 可按 `bindingId` 选择已发布 Loop，并显式指定 Local Agent 或 Linux Worker Pool 启动运行；新命令会先取消同任务的活动 Loop，同一 `commandId` 重放返回原 Run | 模型配置仍在项目中维护；不传执行目标或目标不可用时启动失败 |
| Loop 定义、版本、发布、绑定 | 未覆盖 | 无 | 必须使用 Web Loop 页面 |
| Loop 运行状态、日志、输入快照、导出 | 未覆盖 | 无 | 必须使用 Web 运行记录页 |
| Loop 人工交互 | 部分覆盖 | `open_workflow_interaction`、`append_workflow_interaction_message`、`confirm_workflow_interaction`、`get_workflow_interaction`、`request_workflow_intervention` | 主要服务于活跃 Attempt 的对话和介入，不是通用审批箱，也不提供完整运行管理 |
| Agent Profile 与 Worker 管理 | 部分覆盖 | `list_task_agent_profiles`、`dispatch_task_to_agent` | 创建、修改、启停 Profile，Worker Pool、Worker 部署和模型站点仍使用 Web |
| 通知与站内信 | 未覆盖 | 无 | 未读、标记已读、归档、批量处理仍使用 Web |
| 通用审批箱 | 未覆盖 | 无 | 工作流交互可处理特定人工门禁，但不覆盖全部 Approval |
| 在线会话 | 未覆盖 | 无 | 查看和控制会话仍使用 Web 或客户端 |
| 文档目录、搜索、读取、创建、修改、移动、附件上传 | 已覆盖 | `list_documents`、`list_document_tree`、`search_documents`、`get_document`、`create_document`、`update_document`、`append_document`、`move_document`、`upload_document_attachment` | 即使传 `projectId`，文档工具仍要求 `spaceId`；更新和追加需要最新文档版本 |
| 文档修订历史、目录管理、权限、回收站、删除恢复 | 未覆盖 | 无 | 仍使用 Web 文档中心 |
| 项目知识检索与架构视图 | 已覆盖 | `search_knowledge`、`get_knowledge_entry`、`get_knowledge_neighborhood`、`get_architecture_view` | 只读取已发布知识 |
| 知识批次准备、提交与进度 | 已覆盖 | `prepare_knowledge_job`、`submit_knowledge_batch`、`get_knowledge_job`、`get_knowledge_batch_progress` | 需要 `jobId`、`templateDigest`、`submissionId`，并受批次大小限制 |
| 知识候选审核、策略与自动发布配置 | 未覆盖 | 无 | 审核和策略配置仍使用 Web 项目知识页 |
| 报表与行动建议 | 未覆盖 | 无 | 必须使用 Web 报表页 |
| 模板浏览、星标、复制、发布、弃用、删除 | 未覆盖 | 无 | 必须使用 Web 模板页 |
| 全局搜索 | 部分覆盖 | 项目、任务、文档、知识各有独立查询工具 | 没有与 Web 全局搜索完全一致的跨对象聚合工具 |
| 账号、安全、设备、MCP 凭据、公司管理、平台设置 | 未覆盖，建议保持 Web 专属 | 无 | 这些是账号安全和高风险管理能力，不应为了方便 AI 自动调用而默认开放到 MCP |

## 三、现有说明中需要纠正的内容

### 3.1 设置页和帮助中心的配置片段不可直接使用

当前设置页展示：

```yaml
server: humanthread
url: https://www.humanthread.cn/api/mcp
transport: http
auth: bearer
```

问题如下：

- `server`、`transport`、`auth` 不是统一的 MCP 客户端配置字段，不能直接粘贴到 Codex、Claude、Cursor 等客户端。
- `transport: http` 容易被理解为普通 HTTP 或旧版 SSE；实际部署使用 Streamable HTTP，并采用无状态 POST JSON-RPC。
- Bearer Token 的传递方式没有被说明。实际需要 HTTP 请求头 `Authorization: Bearer <token>`，或由客户端支持的等价环境变量机制。
- 帮助中心写 `transport: streamable-http`，与设置页的 `transport: http` 不一致。
- 官方默认地址是 `https://www.humanthread.cn/api/mcp`，帮助中心写成了不带 `www` 的地址。私有化部署时两者都可能不同，应以“设置 -> MCP 凭据”页面显示的 URL 为准。

### 3.2 写操作并非全部需要 `expectedVersion`

需要按操作类型说明，不能统一写成“所有写操作都需要版本号”：

| 操作类型 | 版本或幂等字段 |
| --- | --- |
| 创建项目、创建任务、创建文档 | 通常不需要 `expectedVersion`；部分创建命令需要 `commandId` |
| 更新项目路线图、项目状态、项目简称 | 使用项目最新 `version` 作为 `expectedVersion` |
| 更新任务字段、排期、负责人、参与人、阻塞、状态、验收证据、派发 Agent | 使用任务最新 `version` 作为 `expectedVersion` |
| 更新或追加文档 | 使用文档最新 `version` 作为 `expectedVersion` |
| 移动或重命名文档 | 当前接口不使用 `expectedVersion`，且不创建新修订 |
| 准备和提交知识批次 | 使用 `jobId`、`templateDigest`、`submissionId` 等业务键，不使用文档或任务版本号 |

### 3.3 工具可用条件需要写清

- `/api/mcp` 需要有效、未撤销的个人 Bearer Token。
- `assign_task_branch` 只在部署启用开发模式时注册。帮助中心目前把它列为始终可用工具，会误导普通部署用户。
- Worker Checklist MCP 是另一条面向执行租约的内部 MCP，不属于设置页个人 MCP，也不应要求普通用户配置。
- 项目、任务、文档和知识工具都复用账号权限，但 MCP 凭据本身没有项目级作用域。一个有效 Token 可以使用当前账号在所有可访问空间和项目中的权限。

### 3.4 项目环境凭证不是普通明文读取

`get_project_environment_secrets` 返回带算法说明的加密信封，密钥派生依赖本次请求使用的 Bearer Token。普通聊天客户端如果不实现 HumanThread 信封解码，就不能直接使用返回值。帮助文档必须明确：

- 该工具是高级集成能力，不是普通用户查看环境变量的入口。
- 不要把加密信封、Token 或解密结果粘贴到提示词、任务、文档或截图。
- 需要在本地代码或受信任执行器中使用时，应实现明确的解密和日志脱敏流程。

### 3.5 “Loop 与人工交互”不能代表完整 Loop 能力

当前 5 个交互工具解决的是 Loop 运行中的人工对话、确认和介入，用户不能通过它们：

- 创建、编辑或发布 Loop 定义；
- 查看 Loop 版本和图结构；
- 给项目或里程碑绑定 Loop；
- 启动、停止或重试 Loop 运行；
- 查看运行日志、输入快照或导出记录。

因此帮助文档必须把“Loop 人工交互”与“Loop 管理”分开，不能给用户“MCP 已覆盖 Loop”的错误预期。

## 四、用户帮助文档

### 4.1 MCP 适合做什么

HumanThread MCP 适合让受信任的 AI 客户端在用户已有权限范围内：

- 查看空间和项目；
- 创建项目路线图和里程碑；
- 查询、创建、更新和协作处理单个任务；
- 提交任务验收证据并推动状态流转；
- 搜索、读取、创建和修改项目文档；
- 上传文档附件；
- 检索已发布知识并读取架构视图；
- 准备和提交项目知识批次；
- 参与活跃 Loop 的人工对话、确认和介入。

如果任务涉及 Loop 定义与运行、项目完整配置、通知、报表、模板、未经确认的批量数据导出或账号安全管理，应回到 Web 工作台或专门客户端。

### 4.2 前提条件

开始前确认：

1. 账号处于可用状态，并且仍然拥有目标空间或项目权限。
2. 已登录 Web 工作台，可以打开“设置 -> MCP 凭据”。
3. 客户端支持 Streamable HTTP MCP，并允许配置 HTTP Bearer 头。
4. 客户端可以读取环境变量或操作系统密钥存储，用于保存 Token。
5. 客户端版本支持当前 MCP 协议工具列表；客户端过旧时可能出现工具发现失败。

### 4.3 第一步：创建个人凭据

1. 打开 Web 工作台，进入“设置 -> MCP 凭据”。
2. 填写一个能识别设备和用途的名称，例如 `Codex-macbook` 或 `Claude-work`。
3. 点击“生成凭据”。
4. 完整 Token 只显示一次。立即复制到客户端的密钥存储或环境变量中。
5. 不要把 Token 写入 Markdown、任务描述、代码仓库、截图、聊天记录或 MCP 配置文件。
6. 不再使用该客户端时，回到凭据列表点击“撤销”。撤销后所有请求立即返回未授权错误。

### 4.4 第二步：配置 Codex

以下命令已经使用隔离的 Codex 配置目录验证，`codex-cli 0.160.0` 生成的配置只保存环境变量名，不把 Token 写入 `config.toml`。

先为当前终端设置 Token：

```bash
export HUMANTHREAD_MCP_TOKEN='<从设置页复制的 Token>'
```

推荐使用官方部署地址：

```bash
codex mcp add humanthread \
  --url https://www.humanthread.cn/api/mcp \
  --bearer-token-env-var HUMANTHREAD_MCP_TOKEN
```

私有化部署请把 URL 替换为“设置 -> MCP 凭据”页面实际显示的 MCP 地址。

检查配置：

```bash
codex mcp get humanthread --json
```

预期能看到：

```json
{
  "name": "humanthread",
  "enabled": true,
  "transport": {
    "type": "streamable_http",
    "url": "https://www.humanthread.cn/api/mcp",
    "bearer_token_env_var": "HUMANTHREAD_MCP_TOKEN"
  }
}
```

配置完成后重新启动 Codex 会话。MCP Server 在会话启动时加载，已经打开的旧会话不保证立即看到新配置。删除本地配置时执行：

```bash
codex mcp remove humanthread
```

删除本地配置不等同于撤销服务端凭据；不再使用时仍要回到 Web 设置页撤销 Token。

### 4.5 第三步：其他 MCP 客户端如何填写

不同客户端的配置语法不同，但都应映射到同一组字段：

| 字段 | 值 |
| --- | --- |
| 名称 | `humanthread` |
| 传输 | Streamable HTTP |
| 地址 | 设置页显示的 `<站点地址>/api/mcp` |
| 认证头 | `Authorization: Bearer <Token>` |
| 协议请求 | 以 `POST` 发送 JSON-RPC，无状态、无持久 SSE 会话 |
| 其他 HTTP 方法 | 当前个人 MCP 不接受 `GET` 和 `DELETE`，会返回 `405` |

如果客户端只支持 stdio 或仅支持旧版 SSE，不能直接接入当前个人 MCP，需要客户端自行提供 Streamable HTTP 适配层。不要使用设置页旧的 `transport: http` 或 `auth: bearer` 伪配置。

### 4.6 第四步：验证连接

配置完成后，先用只读调用验证。向 AI 客户端发送：

```text
使用 humanthread MCP，调用 list_spaces 和 list_projects。
只展示当前账号可访问的空间与项目，不要修改任何数据。
最后报告每个项目的 projectId、version 和当前状态。
```

判断标准：

- 客户端能发现 `humanthread` Server；
- `list_spaces` 返回当前账号的真实空间；
- `list_projects` 返回的范围与 Web 工作台一致；
- 不应出现登录页、未授权 Token 或其他账号的数据；
- 如果客户端要求确认工具调用，只批准 `humanthread` Server 下的预期工具。

确认只读连接成功后，建议在一个测试项目或测试文档中验证一次写入，再用于正式数据。

### 4.7 常用任务怎么调用

#### 查看可用范围

调用顺序：

1. `list_spaces`
2. `list_projects`
3. 对目标项目调用 `get_project_roadmap`

先取得 `spaceId`、`projectId`、`project.version`，不要自行拼接或猜测 ID。

#### 创建项目并写入初始路线图

调用顺序：

1. `list_spaces`，取得 `spaceId`；
2. `create_project`，提交名称、目标、负责人和时间范围；
3. `create_project_roadmap`，使用返回的 `projectId` 和 `version`，写入阶段、里程碑；
4. `get_project_roadmap`，回读确认。

#### 创建和处理任务

调用顺序：

1. `list_tasks` 或 `get_task`，取得 `taskId`、`shortId` 和最新 `version`；
2. `create_task`，需要 `commandId`、`spaceId` 和标题；
3. `update_task` 或 `update_task_schedule`，使用最新 `expectedVersion`；
4. `add_task_comment`、`manage_task_member`、`manage_task_blocker` 等处理协作信息；
5. `submit_task_acceptance_evidence` 逐项提交验收证据；
6. 在规则允许时调用 `change_task_status` 完成状态流转。

不要在同一轮里复用旧版本号连续修改。发生版本冲突后，应重新读取任务，合并最新内容，再产生新的命令。

#### 创建和修改文档

调用顺序：

1. `list_spaces`；
2. `list_document_tree` 或 `search_documents`，同时传 `spaceId`，项目文档再传 `projectId`；
3. `get_document` 读取正文和最新 `version`；
4. `create_document` 创建 Markdown，路径会自动解析父目录；
5. `update_document` 替换正文，或 `append_document` 追加正文，二者都必须带最新 `expectedVersion`；
6. `move_document` 移动或重命名，不产生新修订；
7. `upload_document_attachment` 上传图片或附件，并把返回的 Markdown URL 写入正文。

#### 查询和提交项目知识

调用顺序：

1. `search_knowledge` 搜索已发布知识；
2. `get_knowledge_entry` 或 `get_architecture_view` 读取完整内容；
3. `prepare_knowledge_job` 获取可提交的 `jobId` 和 `templateDigest`；
4. `submit_knowledge_batch` 提交候选批次；
5. `get_knowledge_batch_progress` 查询平台接收和处理进度。

审核候选、修改知识策略和决定是否发布，仍必须回到 Web 项目知识页。

#### 处理活跃 Loop 的人工交互

先通过 `get_workflow_interaction` 读取交互状态，再按需要调用：

- `append_workflow_interaction_message` 追加对话；
- `confirm_workflow_interaction` 以人类身份确认；
- `request_workflow_intervention` 请求一次运行介入。

这些工具依赖活跃 Attempt 或交互 ID，通常由 Loop 执行上下文提供，不是普通用户浏览 Loop 记录的入口。

### 4.8 关键字段和失败恢复

| 字段 | 来源 | 使用原则 |
| --- | --- | --- |
| `spaceId` | `list_spaces` | 空间边界，文档工具即使传项目也仍需要它 |
| `projectId` | `list_projects` 或创建结果 | 项目操作的主键 |
| `taskId` / `shortId` | `list_tasks`、`get_task` | 两者通常二选一，不能同时提供 |
| `expectedVersion` | 最近一次读取结果 | 并发修改保护，不要猜版本号 |
| `commandId` | 调用方生成 | 同一次重试复用相同值，避免重复写入 |
| `jobId` / `templateDigest` | `prepare_knowledge_job` | 知识批次提交的必需上下文 |

常见错误：

| 现象 | 可能原因 | 用户处理 |
| --- | --- | --- |
| `401` | Token 缺失、写错或已撤销 | 重新复制或创建凭据；不要反复重试旧 Token |
| `403` 或授权错误 | 账号没有目标项目权限 | 回 Web 检查项目或公司权限 |
| `404` | ID 不存在，或项目不在当前账号可见范围 | 先调用列表工具重新取得 ID |
| `405` | 客户端使用 `GET` 或旧 SSE 探测 | 改用 Streamable HTTP POST 客户端或适配器 |
| `version_conflict` | 数据已被其他人更新 | 重新读取最新版本，合并后重试 |
| 工具列表没有 `humanthread` | 客户端未重新加载配置，或 Server 添加失败 | 退出并重开客户端，运行客户端的 MCP 列表命令 |
| 找不到 `assign_task_branch` | 当前部署未启用开发模式 | 使用 Web 开发流程，不要按普通工具排查 |
| 环境变量读取结果是长字符串 | 返回的是加密信封 | 不要当明文使用；确认是否有本地解码实现 |

### 4.9 权限、安全和审计

- MCP 凭据属于个人账号，不是项目 Token，也没有项目级 scope 选择器。
- 凭据能访问的范围等于该账号在 Web 中的可访问范围。
- 凭据只在数据库保存哈希；服务端可记录创建、最近使用和撤销状态。
- 撤销后立即失效；轮换时应先创建新凭据，再迁移客户端，最后撤销旧凭据。
- 创建、更新、追加、移动文档会复用平台权限和审计规则，文档写入来源标记为 `mcp`。
- 不要把 Token、Cookie、DSN、数据库连接参数、环境变量明文或私钥放进提示词。
- AI 生成的批量导出、删除和状态变更应先做范围确认；当前 MCP 没有内置项目级只读 Token。

## 五、用户视角审阅

### 5.1 第一次配置 MCP 的用户

**能完成：** 用户可以在设置页生成 Token，Token 只显示一次，撤销入口明确。

**主要阻力：** 设置页给出的片段不是客户端配置，用户复制后不会连接成功；帮助中心没有区分 Codex 命令、通用 Header 配置和不可用的旧 SSE 方式。文档需要从“看懂字段”改成“照做能连通”。

**建议：** 设置页增加客户端选择或至少提供已验证的 Codex 命令、环境变量名和“重启会话后验证”的步骤。

### 5.2 使用 AI 自动处理任务的用户

**能完成：** 任务、文档、项目路线图、知识检索等单对象操作由结构化工具覆盖，工具返回可继续读取的 ID 和版本号。

**主要阻力：** 用户会自然期待“让 AI 跑一条 Loop”“把任务关联到文档”“把项目定时任务改一下”，但这些当前都不能通过个人 MCP 完成。没有明确的“不能做什么”会让 AI 反复尝试错误工具。

**建议：** 在帮助中心顶部提供“可用/不可用清单”，并让客户端在缺少工具时引导用户回 Web，而不是错误地调用相似工具。

### 5.3 项目经理视角

**能完成：** 项目初始路线图和任务闭环可以在 MCP 中完成，适合把外部模型接入项目日常工作。

**主要阻力：** 项目基础信息、成员、仓库、Worker、Loop 绑定和定时任务缺失，使 MCP 更适合作为“任务与文档助手”，还不能作为完整项目控制面。

**建议：** 明确产品定位为“AI 工作入口”，还是继续扩展为“项目完整控制面”。两者对应不同的工具优先级和权限设计。

### 5.4 安全审阅视角

**能完成：** Token 哈希存储、撤销即时生效、项目权限复用、传输层 Bearer 认证。

**主要阻力：** 个人 Token 没有项目级作用域；环境凭证工具返回加密信封但帮助没有解释；用户可能把 Token 写进客户端配置文件或提示词。

**建议：** 增加凭据作用域设计或明确“一个 Token 覆盖账号全部可访问项目”；在文档中把环境凭证工具标为高级能力；设置页提供敏感信息提示和轮换流程。

### 5.5 用户验收标准

用户能够完成以下全部动作，才认为 MCP 帮助文档可用：

1. 从设置页生成凭据并安全保存；
2. 按文档完成 Codex 或其他客户端的真实配置；
3. 重启客户端后能发现 `humanthread` Server；
4. 成功调用 `list_spaces` 和 `list_projects`；
5. 能解释 Token 的账号级范围、撤销行为和轮换方式；
6. 能判断 Loop 管理、通知、报表、模板、项目完整设置等需要回 Web；
7. 能处理 `401`、`403`、`405` 和 `version_conflict` 四类常见故障；
8. 不会把 Token、环境变量明文或加密信封粘贴到公开内容中。

## 六、建议的产品修订顺序

### P0：先修正会阻断首次接入的文档和界面

1. 统一设置页与帮助中心的 MCP URL、传输名称和认证字段。
2. 把伪 YAML 替换为可执行的 Codex 命令或客户端专用配置。
3. 增加连接验证步骤：重启客户端、调用 `list_spaces`、调用 `list_projects`。
4. 明确个人 MCP 使用 Streamable HTTP、无状态 POST，`GET`/`DELETE` 返回 `405`。

### P1：修正行为描述和权限边界

1. 将“读写空间”改为“查看空间”。
2. 按操作类型说明版本号规则，不再统一写成“所有写操作需要版本号”。
3. 标注 `assign_task_branch` 的开发模式条件。
4. 说明环境凭证读取返回加密信封，不面向普通用户。
5. 增加“必须回 Web 工作台的能力”表。

### P2：根据产品定位决定是否补齐 MCP 工具

优先级建议：

| 优先级 | 用户价值 | 建议能力 |
| --- | --- | --- |
| 高 | 补全项目交付闭环 | Loop 定义/版本/运行状态只读，任务关系与任务文档关联 |
| 高 | 降低操作切换 | 项目基础信息更新、项目成员读取之外的受控管理 |
| 中 | 提升自动化程度 | 通知未读查询、指定交互审批、定时任务只读或受控更新 |
| 中 | 提升复用效率 | 模板浏览、Loop 运行日志与导出 |
| 低或保持 Web 专属 | 高安全风险 | 凭据创建撤销、密码安全、公司管理员、平台设置、环境变量明文读取 |

## 附录 A：当前注册的工具目录

以下目录以当前 MCP Server 注册代码为准。标准部署注册 63 个工具；启用开发模式时额外注册 `assign_task_branch`。

| 分组 | 工具 |
| --- | --- |
| 空间与项目 | `list_spaces`、`list_projects`、`create_project`、`list_project_members`、`get_project_roadmap`、`create_project_roadmap`、`update_project_roadmap`、`update_project`、`change_project_status`、`get_project_environment_secrets` |
| 项目任务字段 | `list_project_task_fields`、`upsert_project_task_field`、`delete_project_task_field` |
| 任务读取与主流程 | `list_tasks`、`get_task`、`create_task`、`update_task`、`update_task_schedule`、`assign_task`、`set_task_archived`、`change_task_status`、`cancel_task` |
| 任务协作与验收 | `list_task_labels`、`list_task_agent_profiles`、`manage_task_member`、`manage_task_blocker`、`manage_task_reminder`、`manage_task_label`、`add_task_comment`、`submit_task_acceptance_evidence`、`dispatch_task_to_agent` |
| 任务 Loop 启动 | `start_task_loop` |
| 任务设置与视图 | `create_task_label_definition`、`delete_task_label_definition`、`list_task_status_definitions`、`create_task_status_definition`、`delete_task_status_definition`、`list_task_saved_views`、`create_task_saved_view`、`update_task_saved_view`、`delete_task_saved_view` |
| 文档 | `list_documents`、`list_document_tree`、`search_documents`、`get_document`、`create_document`、`move_document`、`update_document`、`append_document`、`upload_document_attachment` |
| 项目知识 | `prepare_knowledge_job`、`submit_knowledge_batch`、`get_knowledge_job`、`get_knowledge_batch_progress`、`search_knowledge`、`get_knowledge_entry`、`get_knowledge_neighborhood`、`get_architecture_view` |
| Loop 人工交互 | `open_workflow_interaction`、`append_workflow_interaction_message`、`request_workflow_intervention`、`confirm_workflow_interaction`、`get_workflow_interaction` |
| 开发模式扩展 | `assign_task_branch` |

该目录验证的是“工具是否注册”，不代表每项能力都适合普通用户直接调用。`get_project_environment_secrets` 和 `assign_task_branch` 在帮助文档中必须按高级或条件能力标注。

## 七、审计证据

### 代码事实

- MCP 工具注册：`apps/web/src/lib/mcp/mcp-server.ts`
- MCP 鉴权与凭据哈希：`apps/web/src/lib/mcp/mcp-auth.ts`
- Streamable HTTP 路由：`apps/web/src/app/api/mcp/route.ts`
- 个人凭据页面：`apps/web/src/app/settings/mcp/page.tsx`
- 现有帮助中心 MCP 内容：`apps/web/src/app/help/help-manual-data.ts`
- Worker 专用 MCP：`apps/web/src/lib/mcp/worker-checklist-mcp.ts`
- 项目、任务、文档、知识前端入口：`apps/web/src/app` 下对应页面和组件

### 已验证命令

```bash
pnpm --filter @humanthread/web exec vitest run \
  src/lib/mcp/mcp-protocol.integration.test.ts \
  src/app/api/mcp/route.test.ts \
  src/lib/mcp/mcp-server.test.ts
```

结果：3 个测试文件通过，28 个测试通过。覆盖标准 MCP 初始化、工具发现、工具调用、Bearer 鉴权错误、JSON-only 客户端兼容和任务/文档/知识等工具注册行为。

隔离 `CODEX_HOME` 后验证 `codex mcp add`，生成的配置为：

```toml
[mcp_servers.humanthread]
url = "https://www.humanthread.cn/api/mcp"
bearer_token_env_var = "HUMANTHREAD_MCP_TOKEN"
```

验证环境：`codex-cli 0.160.0`。配置文件未写入 Token。

### 本次审计未完成的事项

- 未使用真实个人 Token 对生产环境的每个写工具执行破坏性烟测。
- 未验证所有第三方 MCP 客户端；通用客户端只能按 Streamable HTTP 字段要求接入。
- 未补齐缺失工具，只完成覆盖审计和帮助文档整理。

## 八、审阅确认

最终状态：已确认（2026-10-11）

用户已确认本文档，包括覆盖范围结论、用户帮助内容、权限边界和 P0、P1、P2 修订建议。后续产品修订以本文档为输入，具体实施范围与排期另行拆解。

## 九、P0/P1 实施进展（2026-10-11）

已创建并进入验收的任务：`HT100053 修正 MCP 首次接入帮助与能力边界说明`。任务已关联本文档，任务关联页可查到 `doc_4a868c91-f490-46c0-86ae-46d702e84410`。

本轮代码已完成：

- `apps/web/src/app/settings/mcp/page.tsx`：设置页改为有效的 Codex TOML 与环境变量说明，增加 Streamable HTTP、重启会话和只读验证步骤。
- `apps/web/src/app/help/help-manual.ts`：以产品覆盖层修正帮助中心 MCP 内容，避免外部样例重新生成时覆盖修订。
- `apps/web/src/app/help/help-center.tsx`：新增“必须回到 Web 工作台”的子目录入口。
- `apps/web/src/lib/tasks/task-document-links.ts`：修复关联文档时活动日志仍使用旧 `actorId` 字段的问题，改为 `actorUserId`。

验证结果：

- 测试驱动失败阶段：设置页和帮助中心新增断言后，4 项失败。
- 定向测试：3 个测试文件、17 项通过。
- Web 全量测试：512 个测试文件、2494 项通过。
- Web 类型检查：`next typegen` 与 `tsc --noEmit` 通过。
- Web lint：无错误，保留仓库既有的 39 条警告。
- 真实任务关联：`HT100053` 的关联页已显示本文档，任务读取结果 `documentLinks` 已包含本文档。

当前边界：代码修复尚未部署到生产，线上设置页和帮助中心在本轮发布前仍展示旧内容；任务文档关联已经真实生效。
