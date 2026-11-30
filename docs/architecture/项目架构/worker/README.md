# Worker 模块

Worker 目录按执行环境拆分，包含编排 Worker、Docker Worker、Kubernetes Worker 与 Worker Pool。

## 子模块

- [编排 Worker](./编排Worker.md)
- [Docker Worker](./Docker-Worker.md)
- [Kubernetes Worker](./Kubernetes-Worker.md)
- [Worker Pool](./Worker-Pool.md)

## Worker 与平台交流语言

- Run 初始输入的 `communicationLanguage` 指定交流语言，使用 BCP 47 标签；缺失或无效值默认 `zh-CN`。
- 平台领取任务时从 LoopRun 原始输入恢复并规范化该字段，覆盖节点输出中的同名值，确保跨节点与重新领取保持一致。语言变更作用于新 Run；独立子 Run 使用自己的输入配置，现有历史记录不翻译。
- Linux Worker（Codex、DeepSeek、Claude）与桌面 Worker 的普通执行、本地 Stage Package、恢复提示及决策路由共用 `packages/shared/src/worker-communication.ts`。
- 交流约束覆盖面向平台和人工参与者的进度、检查清单标题与原因、需求确认、人工介入、阻塞、摘要、验收证据和关闭说明，包括 MCP 参数中的自然语言。
- 代码、命令、路径、URL、标识符、协议字段与枚举、状态码、原始日志保留原文。交付物本身遵守任务约定的目标语言。
- 此合同通过模型提示词约束；不对已生成文本执行机器翻译，不声称对模型输出进行了语言检测或拦截。本次提供运行输入配置入口，项目设置 UI 和平台全局设置尚未实现。

实施与验证记录：`需求文档/2026-10-21-worker-communication-language.md`。
