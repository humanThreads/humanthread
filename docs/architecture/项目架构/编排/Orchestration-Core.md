# Orchestration Core

定义任务路由、执行目标、Worker 分配、重试、干预和人工审批协议，不直接访问数据库或平台 IO。

## Worker Git 规则同步

平台标准动作 `worker.git.sync` 的执行端固定为 `worker`，发布校验拒绝 `platform` 和 `either`。平台仅负责目录、冻结配置、调度及回执收敛，不能在平台执行器中提前返回成功，也不能产生人工审批。

调度器将执行端持久化为 `local`，使用 Run 中唯一允许的 AgentProfile 创建 AgentRun 和租约。Profile 是执行身份；同步节点不要求模型站点、用户 Agent Stage Package，不启动模型、App Server、MCP 或 Agent TUI。任务启动检查全部可达子 Loop，存在 Worker 同步节点时必须选择 Linux Worker；手动项目触发必须有 Worker 绑定配置，校验发生在替换旧 Run 前。

Linux Worker 领取该节点后依次执行 `worktree.prepare -> git.sync -> reportResult`。同步源优先取冻结输入的 `sourceBranch`，随后为项目 staging、运行输入 staging、项目 production、运行输入 production，最后可回退到分支策略中的明确分支；候选必须符合冻结分支策略。远端与策略固定为 `origin`、`merge_source`。内置动作无需上一个平台节点下发同步指令。

只有 Worker 成功回执事务提交后，后续节点才进入 ready。失败走既有重试/介入机制，不放行成功边。成功结果在脱敏后透传原输入并追加 `action` 和 `gitSync`，保留后续节点所需的任务目标和规则源。

规则凭据不可用、来源分支不存在、任务侧规则文件有未提交修改、冲突或同步校验不一致均失败关闭。工作树保留供处理，不通过强制重置丢弃任务修改。标准图、章节迁移、编辑器、运行视图和授权作用域均使用 Worker 执行语义；已有 Run 使用不可变旧图，不自动升级。

## 已路由失败与历史介入恢复

节点失败结果与后继路由在同一完成事务中持久化。`selectedEdgeId` 非空表示该 activation 已作出路由决定，即使同名节点尚无新 activation，历史恢复也不得因读取 Run 而为该失败重新打开人工介入。失败结果继续保留，不能伪造成成功。

若历史恢复已为这类失败误开介入，应将其过期，把源节点从 `waiting_intervention` 恢复为 `failed`；有 ready 或 running 后继时恢复 Run 运行。恢复必须使用版本守卫和事务，并记录会话过期与 Run 恢复事件；不得重建后继、重启 Attempt 或撤销有效 Worker 租约。未路由的真实失败仍使用原介入规则。
