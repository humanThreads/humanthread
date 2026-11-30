# Docker Worker

代码入口：docker/worker。提供容器化执行环境、镜像入口和资源限制；镜像构建与运行时 smoke 必须可验证。

## Provider 执行边界

标准 Linux Worker 在同一套领取、租约、Attempt、事件和 LiveSession 协议下支持三种固定 provider：

- `codex`：继续使用 Codex app-server，并保持缺省行为；
- `deepseek`：使用固定版本 `@deepseek-ai/dsh` 的 ACP stdio 会话；
- `claude`：使用固定版本 `@anthropic-ai/claude-agent-sdk`。

provider 由 Agent Profile、Loop 阶段配置和 Worker 模型站点共同决定。阶段 provider 必须与模型站点一致；adapter 未注册、版本漂移、鉴权不可用或会话恢复目标丢失时失败关闭，不回退 Codex，也不做自动 failover。

Loop 与在线会话共用 provider session 身份、结构化结果、取消和关闭语义。DeepSeek/Claude 不提供终端 resize 时返回 `provider_tui_unsupported`。在线会话首轮失败只结算该轮，持久会话在关闭前仍可接收 Relay 后续输入。

## 固定版本与隔离

- Codex `0.160.0`
- DeepSeek Harness `0.2.1-rc.2`
- Claude Agent SDK `0.3.216`

三个 provider 的 home/state 目录和凭据环境变量分别隔离。镜像构建阶段及运行阶段都执行版本探针；凭据仅从部署配置或 Secret 注入，不进入镜像、事件、文档或验收证据。
