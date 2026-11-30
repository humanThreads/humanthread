# Kubernetes Worker

## 项目产物路径输入合同（2026-10-23）

Worker是通用执行器，不内置业务项目目录。任务进度文件可选声明`artifactPathTemplates`：键为项目`*_PATH`变量，值为项目相对路径模板，使用已核验上下文如`${TASK_SHORT_ID}`。Worker校验任务身份后展开，拒绝未解析变量、路径逃逸、shell字符与越界符号链接；已解析路径仍须满足Stage声明、真实文件及项目质量命令。未声明模板的开发项目继续采用原有环境合同。章节审批、路径和版本选择由项目负责。

未绑定模板不再通过唯一文件猜测补齐，返回技术合同错误，并说明修复后从当前节点继续，无需用户填写内部变量或重复确认。Codex Stage门禁命令使用该分配的模型配置，凭据仅用于子进程环境并受既有日志脱敏保护。

代码入口：k8s 及 Worker 适配。负责集群内任务调度、Secret 挂载、资源隔离和滚动发布；验证只记录脱敏资源名与状态。

## 执行所有权与 Codex 状态存储

同节点重跑在 Serializable 事务中取消旧非终态 Agent/Attempt/activation；领取、心跳、交互和干预必须匹配最新 activation 与当前 Attempt。明确 `stale_lease` 后终止 Provider，迟到异步结果不得启动后续 Git、质量检查或上传。在途操作与真实子进程停止前持续保有工作区锁。

工作区按仓库与任务分支互斥，记忆范围另有独立锁。共享 NFS 锁用完整临时文件的原子 hard link 追加 revision，释放追加 tombstone；旧 token 不得覆盖或删除新 owner。续期独立于平台网络，历史日志不在线删除。

Codex `CODEX_HOME` 保留配置、sessions 和记忆文本；活动 SQLite（含 WAL/SHM）只在 Worker 本地临时盘运行，`sqlite_home` 与 `CODEX_SQLITE_HOME` 一致，附加 TUI 共用该位置。NFS 只接收本地 SQLite backup 生成的完整不可变快照，关闭真实进程后发布；后续 Worker 恢复最新完整快照。锁的获取 revision 决定快照排序，过期旧 owner 不得发布覆盖较新快照。

快照校验或持久化失败必须保留本地恢复副本，最终执行结果报告失败；不得吞掉停止错误后提交成功。损坏历史库必须先备份并人工恢复，不能静默丢弃记忆。Pod 硬故障可能丢失最后成功快照以来的本地 SQLite 更新，该窗口尚无连续持久化保证。

迁移与真实验收记录：`需求文档/2026-10-23-Loop旧执行隔离根治.md`。

## 部署即用的 Git 工作区合同

用户只需执行平台生成的部署命令，不需要配置Git信任、修改UID、手工整理历史分支或在节点切换时搬运文件。Worker镜像固定UID10001；共享NFS可能将新目录映射为其他owner，Worker应在任何工作区Git读取前自动配置经过仓库/分支校验的精确路径信任，禁止使用通配信任来绕过隔离。

工作区标识由仓库地址、任务分支和Loop Run ID构成，不包含节点、Attempt或Pod。一个Run的后续节点、重试和更换Pod复用共享PVC同一路径，并保留未提交阶段产物；新Run使用独立目录，旧草稿原地保留，已提交任务历史继续保留。仓库+任务分支锁跨Run互斥。

本地main应与origin/main同步；任务分支可保留领先的规划检查点。远端任务是本地祖先时保留本地，反向祖先时只快进，双向都非祖先才报告task_git_branch_diverged。merge-base退出1表示非祖先，权限、所有权、对象损坏等其他失败必须保留真实错误，不得误报分叉。禁止reset、rebase、强推来消除历史。

## 准备边界心跳传输重试

同一assignment、leaseGeneration和processEpoch下，准备边界与定时心跳统一对传输错误进行最多3次尝试，间隔1秒；发送前和成功后检查撤销，退避可被租约撤销中断。过期租约、策略拒绝、工作区锁续期失败不纳入HTTP重试。认证刷新每次心跳最多一次，不消耗传输重试额度。持续网络故障仍按失败与outbox恢复合同处理，不伪装业务成功。

## 香港部署镜像保留

生产镜像由Harbor复制至Aliyun并校验源目标manifest digest后使用。digest引用无tag，清理不得过滤`<none>`。部署脚本先从完整镜像引用移除`@digest`和tag得到仓库，再按去重完整image ID清理；保护本次、上次、最新两个版本以及全部运行/停止容器所用image ID。清单或保护引用读取失败时跳过清理；禁止force、卷清理和跨仓库清理。应用健康验证通过后才清理历史镜像。


## 进度消息续跑边界

Codex以合法humanThreadChecklistUpdates结束turn且没有最终Stage结果时，在同一thread、assignment、Attempt和租约内最多继续3条不同更新；初始清单仍只允许一次。重复更新、超出额度按原最终输出校验失败，不允许回落初始清单绕过限制。自然语言、无效JSON不构成进度续跑；其中缺失结构化结果和可识别的序列化错误仅适用下述单次结果纠正。进度续跑不消耗上游暂态故障独立重试预算。明确Stage结果优先，FAILED及suggestedRoute不能被清单覆盖，不放宽后续检查。进度消息不作为权威清单写入，不伪造成功，不重跑规划或确认，真实产物、收据、身份和门禁仍逐项校验。


### 阶段失败的返回节点身份

Worker保留Agent声明的失败状态、issueType与suggestedRoute，由平台使用本次Run冻结的Loop图解析目标。节点key或稳定nodeId优先；若不匹配，仅接受图中唯一、完全相同的节点label。重名label、未知目标、start和当前节点不构成返回路由，继续已有失败处理，禁止猜测或按项目名称硬编码。该解析合同同时适用于阶段完成与Agent主动请求运行干预。有效返回继续遵守转移、重复和快照预算；内容需修订时应回到产生待修订输入的节点，不能因为展示名称与key不同而重复执行审计。


## 清单工具错误与幂等重放

Codex thread/start开启experimentalRawEvents，仅检查rawResponseItem/completed中当前threadId、活动turnId的function_call_output，以及精确的create_runtime_checklist/update_runtime_checklist不支持错误；不持久化原始响应正文或工具参数。同一call_id去重，整个Stage只在原turn发送一次纠正，要求使用公布的完整MCP命名空间或约定JSON回退；第三个不同失败调用以provider_tool_loop终止，不接受为Stage成功。纠正请求失败也明确失败；租约撤销后禁止发送或继续，迟到通知不得影响其他turn。业务产物和最终Stage schema仍按原合同校验。

Linux/Local清单MCP以绑定Run、Attempt、租约与payload生成稳定事件身份。相同操作重放时复用已接收事件的clientSequence和occurredAt，再走原append完整指纹及当前租约、Attempt终态和状态转换校验；只复用序号与时间，不复用旧payload掩盖内容差异。接收后返回当前lastEventSequence，避免旧事件重放降低调用方进度。事件并发写入窗口只重试一次，真正内容冲突和失效租约仍拒绝，不改写历史事件。


### 无Goal时的管理调用

运行清单与Stage最终结果负责阶段交付，不要求Provider创建独立Goal。raw function_call_output精确返回cannot update goal because this thread has no goal时，与清单不支持错误共享同Stage一次纠正、三条不同失败call_id的总预算；纠正要求停止Goal操作并继续实际工作或输出真实Stage结果，不创建Goal、不代理调用、不吞业务失败。其他文字、大小写或前后缀不猜测匹配；原线程、活动turn、租约撤销隔离及最终schema/质量/Git校验保持。

### 最终结果缺失与序列化纠正

最终文本因清单与错误Markdown混排而不能解析，且只含一个已知Stage状态时，可与截断恢复共享一次同thread、Attempt及租约内补输出预算。仅要求重发紧凑的完整JSON，不重新执行已完成工作；合法JSON但schema错误、多个Stage结果均不得借此补答。纠正后仍验证原合同、身份、产物与门禁；FAILED及suggestedRoute按真实失败上报，不因纠正转为成功。不从磁盘结果自动合成或接纳Stage输出。

当冻结节点存在输出schema，Codex成功结束turn却仅返回说明文本或没有结果时，缺失结构化结果同样使用上述一次补输出预算，并记录`worker.stage.result_repairing / stage_result_missing`。续接保留原thread、AgentRun、Attempt及leaseGeneration，只要求根据已有工具结果、收据和检查点补真实JSON；明确禁止工具调用、重复动作、重新规划和重复确认，依赖阻塞必须返回真实FAILED及原因、恢复路由，禁止补造SUCCESS。第二次仍无结果立即走原失败校验，不创建补答循环；没有schema的说明型节点保持原合同。

完整JSON值（含数组、schema不符对象和清单）、任何已有状态声明均不得作为“缺失结果”申请补答；清单仍按自己的独立额度处理。结果纠正的单次预算与截断、混排共用，上游暂态重试不重置它。所有门禁继续验证原输出，不按项目、阶段名称或业务内容设置特例。


## 容器退出与同制品复用

标准Linux Worker的PID 1为dumb-init，必须用--single-child只向Node入口发信号；Node再把SIGTERM/SIGINT向ht子进程转发一次，并等待真实子进程退出后才结束入口；保留数值退出码，启动失败必须失败退出。该合同保障CLI已有停止及资源释放处理能收到信号，不承诺在Pod删除后继续原Provider会话，也不能替代租约隔离、共享工作区及技术恢复。旧镜像未具备转发时，不得仅延长terminationGracePeriodSeconds便宣称当前执行安全。

Jenkins复用REUSE_RELEASE_TAG时，Web与标准Worker均使用已存在的不可变tag，禁止再次构建覆盖同名Worker镜像。仍检查源manifest，香港仍验证匹配复制执行及源目标digest；制品缺失或校验失败立即终止，不回退重建。development/disaster/project-derived镜像继续只在Harbor发布。

迁移验收：真实入口子进程SIGTERM/SIGINT转发、等待退出及退出码保留先红后绿；真实Jenkins shell覆盖新建、复用、制品缺失、复制参数与校验失败传播，结合复制校验单测共54项通过。旧发布#474出现同源码tag二次构建，补丁不追溯改写其历史摘要。

## 交付完成后的通用自动续跑

项目通过 binding.parameterOverrides.runContinuation 显式指定 sourceNodeKey 和 maxRuns（2–100）。指定节点的最新成功 activation 提供 continuation：state（continue/complete）、deliveredCursor、cursor、completedItems、totalItems。只有整个根 Run completed，持久 Outbox 的 loop.node.completed 终态事件才能创建下一 Run；失败、等待、子 Loop 和无配置项目不续跑。平台仅理解不透明游标和单调进度，不识别章节、文件格式或项目名称。

后继固定原 Task、任务分支输入、执行目标、图与 Stage pin、审批策略、授权和预算。_loopContinuation 为权威 Run 输入，节点不能伪造；标准 Worker 通过 HUMANTHREAD_RUN_CONTINUATION 传给项目命令，入口一致性由项目既有确定性命令核验。小说在 PLAN 首步同步 Git 后、生成规划前校验游标；这不是通用 Worker 自动调用项目入口的承诺。

同一源 Run 派生固定 TriggerReceipt/Run 身份，事件重投幂等。人工启动和自动创建均在 Serializable 事务首次 SQL 锁定同一 Task，随后查 receipt，防止先读 receipt 的间隙锁导致死锁；时间排序在锁内严格增加至少1毫秒。人工启动原子取消旧活动根 Run并撤租约；迟到事件不能超过更新 Run。任务关闭/归档、绑定变化、原快照变化、游标重复、完成数不递增或次数超限均明确停止并通知。暂态数据库失败由 Outbox 重试。批次 complete 只停止续跑，不自动关闭业务 Task。

真实 MariaDB 集成覆盖自动先行/人工先行的受控锁竞争、人工完成后继续、并发重复事件、持久毫秒排序和三项完成停止；测试数据隔离，不伪造业务章节成功。
