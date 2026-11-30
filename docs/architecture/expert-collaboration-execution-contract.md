# 专家协作执行合同决策

2026-11-22 · HT100174 · Gelsang / HUMANTHREAD

- 代码基线：内网 GitLab `main` `e9fdd50a` 的干净检出（集成分支 `feat/expert-collaboration-loop-retirement`）
- 事实来源：Prisma 模型、网关创建/认领/回报路径、Worker 恢复路径、内网测试库只读计数
- 本文只冻结合同与迁移边界，不执行 DDL；具体表结构在下一单元以增量迁移实现

## 1. 结论

**专家协作不把 `AgentRun` 当作业务尝试身份。** 新链路用独立的协作请求/尝试记录承载业务语义；`AgentRun` 只在执行端需要时作为一次执行的租约记录，通过显式摘要关联。旧 Loop 的 `GatewayTaskIntent`、网关 SQLite 任务键、`run.recover` 恢复路径原样保留给旧运行，新链路使用独立的尝试键、意图表和恢复主题，避免新旧所有权互相接管。

## 2. 已核对的现有约束

### 2.1 `AgentRun`

- 唯一约束：`@@unique([taskId, attempt])` 与 `@@unique([loopNodeRunId, attempt])`。
- 图执行要求 `taskId` 为空、通过 `LoopRun` 解析 Task；旧尝试要求 `loopNodeRunId` 为空。
- 网关执行使用确定性 `AgentRun`：`buildGatewayExecutionAgentRunId(nodeRunId, attemptNo)`；同一节点同一尝试重派不能生成第二个。
- 结论：直接给 `AgentRun` 增加“协作请求 ID + 尝试序号”会与两套现有唯一键和恢复语义冲突；复用会迫使新请求伪装成 Loop 节点。

### 2.2 `GatewayTaskIntent`

- 唯一键 `@@unique([taskDigest, haGroupId])`；同一 Task 在同一 HA 组只能有一个意图。
- `createGatewayTaskIntent` 冻结 `loopRunId`；`readGatewayExecutionAssignment` 必须找到该 `LoopRun` 的首个运行节点、`LoopNodeAttempt` 和 `AgentRun`，否则返回 `gateway_execution_assignment_pending`。
- 结论：同一 Task 的两个并行专家请求不能共用该表；新增请求会在 `gateway_intent_conflict` 处被拒，或让第二个请求拿到第一个请求的节点。

### 2.3 网关 SQLite 队列

- `gateway_scheduler_tasks` 以 `task_id` 为主键，`ON CONFLICT(task_id)` 更新；`attempt_id` 只是字段，不是键。
- 同一 Task 的第二个请求会覆盖第一个请求的队列行，旧主和旧租约无法按尝试区分。
- 结论：新协议必须使用 `attempt_key` 级别的队列行；旧表保留给旧 Loop 工作。

### 2.4 恢复与回报

- Worker `run.recover` 按 `LoopRun` + `AgentRun` 恢复；`recoverExpiredRuns` 按 `AgentRun` 租约过期扫描。
- 网关 reporter 当前映射为 `task.completed` / `task.interrupted`；平台写去重 inbox、Worker 投影和 `gateway.event.applied` outbox，Task 状态镜像依赖载荷里的 `projectId`。
- 结论：新尝试不能复用 `run.recover`，否则旧恢复可能把新尝试当成旧 Loop 的尝试；新链路需要独立的尝试恢复主题和按尝试核验的回报入口。

## 3. 新合同

### 3.1 身份

- 请求 ID：`md5("collaboration-request\0<projectId>\0<taskId>\0<commandId>")`，小写 32 位。
- 尝试 ID：`md5("collaboration-attempt\0<requestId>\0<attemptNo>\0<executionTarget>")`，小写 32 位。
- 命令回执 ID：`md5("collaboration-command\0<requestId>\0<commandId>")`。
- 跨项目、任务、请求、尝试、能力版本、执行目标、租约代次的任一不匹配都拒绝。
- 新表只存摘要列（`projectDigest`、`taskDigest`、`actorDigest`、`capabilityVersionDigest`、`commandIdDigest`），不直接存旧可变长度 ID；解析由应用层按同一命名域完成。

### 3.2 请求

`CollaborationRequest` 保存：项目摘要、任务摘要、创建人摘要、问题快照、预期产物、状态、修订号、预算上限/版本、创建/更新时间。状态为 `open / running / delivered / failed / cancelled`；请求修订号用于 CAS，不接受旧修订写入。

### 3.3 尝试

每次执行一条 `CollaborationAttempt`：请求 ID、尝试序号、执行者摘要、能力版本摘要、执行目标、租约代次、状态、创建时请求修订、产物版本、结果指纹、结果快照、开始/结束时间。

- `parallel`：同一请求可有多条 active 尝试，各自独立身份；结果按尝试分别落库，互不覆盖。
- `retry`：新尝试创建时把旧 active 尝试置为 `superseded`；旧尝试的迟到结果返回 `stale_attempt`。
- `claim` 只接受 active 且租约代次匹配的尝试；租约续期只递增本尝试的代次，不影响其他尝试。
- 取消请求把 active 尝试置为 `cancelled`；旧尝试结果不能复活请求。
- 预算按请求上限预留，按尝试核销；超额拒绝新尝试，已开始尝试按执行端回报结算。

### 3.4 结果与父任务

专家结果只更新协作尝试和请求状态，写 `collaboration.attempt.result` outbox；**不写 Task 状态、不写 `task.completed`、不触发发布**。父任务只由负责人通过任务验收命令推进，并在证据中引用请求/尝试/产物版本。

### 3.5 命令与 outbox

- 创建请求、开始尝试、取消请求均在同一个数据库事务内写请求/尝试、命令回执和 `OutboxMessage`。
- 同一 `commandId` + 同载荷返回原结果；不同载荷返回 `command_conflict`。
- 成功结果按 `attemptId + fingerprint` 幂等；重复回报不重复写产物或预算结算。
- 新 outbox 主题：`collaboration.request.created`、`collaboration.attempt.started`、`collaboration.attempt.result`、`collaboration.attempt.cancelled`；聚合类型为 `collaboration_request` / `collaboration_attempt`。
- 现有 outbox publisher 继续使用；新主题由协作消费者处理，旧 Loop 消费者不订阅。

## 4. 网关/Worker 协议边界

- **平台**：新增 `GatewayAttemptIntent`（`attemptDigest + haGroupId` 唯一），冻结请求、尝试、能力版本、输入产物版本、模型、目标、插件、资源、预算和租约；旧 `GatewayTaskIntent` 只服务旧 Loop。
- **网关**：新增按 `attempt_key` 键控的尝试队列；认领/续租/回报都要带平台租约代次和本地槽位 fence；旧 `task_id` 队列保留只读/旧工作。
- **Worker**：新私有入口按尝试领取，结果按请求/尝试/租约/产物版本提交；旧镜像继续按旧合同完成旧租约。
- **恢复**：新增 `collaboration.attempt.recover`，只扫描协作尝试租约；旧 `run.recover` 只扫描 LoopRun/AgentRun。两种恢复按所有权类型路由，互不接管。
- **Desktop**：协作收件箱读取同一请求/尝试投影；旧 Loop 深链保留只读。

## 5. 数据与迁移

新增三张表（均为增量、无历史回填）：

1. `CollaborationRequestRecord`：请求身份、摘要、状态、修订、问题/预期产物、预算。
2. `CollaborationAttemptRecord`：尝试身份、请求、序号、执行者/能力摘要、目标、租约、状态、产物、结果。
3. `CollaborationCommandReceiptRecord`：命令回执、载荷指纹、指向尝试（可选）。

- 只在这三张新表之间加内部外键；不修改 `AgentRun`、`LoopRun`、`LoopNodeRun`、`GatewayTaskIntent` 的既有唯一键。
- 新表主键/引用键统一 `CHAR(32)`；结果指纹 `CHAR(64)`；JSON 只存业务快照，不存凭据。
- 回滚：关闭项目级协作开关即可停止新写；旧表与旧运行不受影响；新表可整体保留审计。

## 6. 测试矩阵

- 身份：同 Task 两请求/两尝试 ID 不同；重复命令稳定；不同载荷冲突。
- 并行：两 active 尝试各自结果；先成功不结束另一条；全部结束才 `delivered`。
- 重试：旧尝试 superseded；旧尝试迟到结果拒绝；新尝试结果接受。
- 撤权：新尝试拒绝；已撤权结果拒绝；历史结果保留。
- 租约：旧代次拒绝；续租只影响本尝试；过期恢复只处理本尝试。
- 产物：成功结果必须带版本；重复回报幂等；冲突回报拒绝。
- 父任务：专家结果不改变 Task 状态/版本/发布状态；负责人验收才推进。
- 网关：同 Task 两个 attempt intent 并存；旧 `GatewayTaskIntent` 不被新请求读取；旧网关队列不覆盖新尝试；旧 `run.recover` 不触碰新尝试。
- outbox：请求/尝试/结果同事务；重复命令不重复出站；旧主题消费者不收新事件。

## 7. 未决与依赖

- 能力库/项目授权尚未实现（HT100175）；本单元用注入的 `authorizedCapabilityVersionId` 核验，能力表落地后替换为真实授权查询。
- 网关 v2 协议与 Worker 私有入口分别在 HT100179/HT100178 落地；本单元先冻结平台侧合同。
- 预算结算依赖执行端用量回报；首版只做预留/上限/拒绝，不做跨尝试分摊。
- 真实网关并行、断网补报、切主与租约回收在 HT100183 试点验收，不在本单元用 mock 冒充。

## 8. 下一步

1. 以本决策实现 Prisma 增量模型、迁移 SQL 和仓库层（创建请求、开始尝试、结果、取消、命令回执、outbox）。
2. 用注入依赖的单元测试覆盖第 6 节；数据库层不直接依赖旧 Loop 表。
3. 等 HT100173 验收后，再接 Web 应用命令和项目开关；网关/Worker 在各自任务中实现 v2。
