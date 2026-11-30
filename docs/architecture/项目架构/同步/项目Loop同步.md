# 项目 Loop 同步

代码入口：packages/project-loop-sync 及 Local Agent runtime。负责快照、初始化、路由、离线续传、Worker 转移和 Git 恢复；采用快照加 outbox，服务端版本为权威。


## 在线刷新与离线边界

每次本地 Stage 执行前刷新平台 Catalog，更新生成的 manifest、lock、loop.yaml 和配置向导。目录请求使用 no-store 并在 15 秒内终止等待，平台的 Worker 执行端投影可被 ht init 识别。业务 Stage 配置、Prompt、规则与资源属于项目文件，初始化不覆盖。

只有平台网络不可达、节点明确 local_capable 且已验证本地合同可执行时，才允许使用本地合同并记录待同步状态；online_required、鉴权失败、服务端失败或目录格式错误均阻断。历史 Run 的冻结图不被当前目录替换，新 Run 按平台当前绑定创建。
