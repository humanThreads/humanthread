# 编排 Worker

代码入口：apps/orchestration-worker。消费编排任务、执行命令、报告心跳、写入事件并处理失败恢复。

## 平台规则同步

平台标准同步节点由 Linux Worker 独立领取，执行顺序为：

1. 校验冻结快照、Worker 亲和及仓库配置并维护租约；
2. 准备或复用同一 Loop 工作树；
3. 按 `repository.sync` 强制刷新规则源并校验规则树；
4. 回执成功，平台事务收敛后才创建后续节点。

该同步 assignment 不启动模型、App Server、MCP 或 Agent TUI；Profile 只作为 AgentRun 租约身份。普通 Agent assignment 仍要求显式模型配置，且兼容已有 `repository.sync` 启动前同步。

同步由 Worker 的 Git 层执行，不接受 Agent 生成的远端、分支或同步策略。同步范围包括根部及各层级的 `AGENTS.md`、`CLAUDE.md`、根部 `humanthread.yaml`、`.agents/skills/`、`.humanthread/loops/`、`.humanthread/structure/` 和 `.humanthread/CONFIGURATION.md`，不把规则源分支上的普通代码提交合入任务分支。资源由 Git 原生 restore 保留原始字节与文件模式；仅提交同步路径，不夹带其他已暂存的任务产物。新规则以一个可审计提交写入任务分支；来源分支无关提交不会进入任务工作树。

任务侧规则文件存在未提交修改时，Worker 返回 `git_sync_conflict` 并保留现场，不覆盖修改。同步后的规则文件集合或内容与规则源不一致时返回 `git_sync_not_applied`。这些失败都发生在 provider 启动前，assignment 只记录 `git.sync` 阶段失败，不产生模型输出。

同步使用项目 assignment 下发的短期 Git 凭据和隔离 Git 配置，不把凭据写入仓库、远端 URL、事件或文档。缺少显式 Git 身份时仅对平台同步提交使用 Worker 自动身份，不影响项目后续业务提交配置。

## 缓存归属与更新

bare cache 只缓存 Git 对象，每次 assignment 准备都重新 fetch 远端跟踪分支；fetch 失败不允许继续使用旧代码。工作树路径按仓库、分支和 Run 归属散列隔离，同分支并发 Run 不共享执行目录。复用工作树必须匹配同一 Run 归属，缺少归属信息的旧工作树不能被新 Run 接管。新 Run 从当前 fetch 的远端提交创建；被替换的脏工作树隔离保留。

释放已登记旧工作树上的任务分支前，Worker 为该精确路径登记 Git `safe.directory`，再执行 detach，保留原提交及未提交文件。NFS 历史目录可保留不同 UID；隔离改名后的路径必须重新登记，不能依赖原路径的信任配置，也不允许使用通配信任。

同一 Run 的后续阶段保留本地提交和未提交产物；远端推进已包含在当前 HEAD 的祖先链时允许继续复用，避免本阶段推送后下一阶段误删草稿。远端与本地发生无法证明安全的分叉时重建并保留脏现场。

## 初始清单与阶段结果

Codex 返回 `turn/completed` 时，若输出只是协议规定的 `humanThreadChecklist` 文本，Linux Worker 在原线程与原租约中发送一次继续指令，要求实际执行当前 Stage；不把初始清单视为阶段完成，也不从该文本创建权威运行清单事件。该继续最多一次，重复清单及其他不符合 Stage schema 的最终输出仍明确失败，不能转换为 SUCCESS。人工需求会话由发布图的 `interactionPolicy` 显式授权，必须使用本次分发的完整 Attempt ID；权限或运行状态不符时停止，不绕过真实确认。

各 provider 的执行提示词由 Worker 从领取的 assignment 注入当前 AgentRun、LoopRun、NodeRun、完整 Attempt ID、attemptNo 和 leaseGeneration。此身份独立于冻结业务输入，重试时以当前 assignment 为准，避免从旧聊天记录或文件猜测人工会话的绑定身份。

需求会话暂停同时支持本地 Worker 的 workerId 与 Linux Worker 池的 linuxWorkerPoolSessionId。平台保留 Attempt/AgentRun/节点/Run 的版本与租约代数校验；池执行以当前会话字段参与 AgentRun CAS，不更新本地 Worker 容量计数。两种执行归属均不存在时拒绝暂停，不能通过放宽状态或忽略租约来创建确认。

需求确认可通过 MCP `open_workflow_interaction.reviewPages` 附带 `generated/reviews/` 下 HTML 的相对路径和完整内容。平台在授权当前节点后先复用持久审阅制品存储，再把引用写入确认会话 `policySnapshot.reviewPages`；上传失败不能创建缺页会话。页面在会话内嵌并提供新窗口入口，真实确认仍由会话提交完成。审阅页仅在无同源权限的 sandbox 内执行页面自身脚本，禁止网络、表单提交、顶层跳转，支持标签页和本地勾选；兼容历史临时页引用。Worker 结束或平台重启不删除持久制品。
