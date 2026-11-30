# Local Agent macOS 阶段验收记录

> 日期：2026-05-19
> 环境：macOS
> 阶段：阶段 2 / 本地 Agent MVP
> 口径：当前只验收 `macOS` 首个实机闭环；`Windows / Linux` 待拿到机器后按同标准补验收

## 1. 验收目标

确认 HumanThread 本地 Agent 在 `macOS` 上已达到阶段 2 的首个实机闭环要求：

- 可完成服务端连接与当前任务读取
- 可完成设备注册、授权状态识别与设备 token 复用
- 可完成本地事件回传
- 可完成 Tauri 本地 debug 构建
- 可为后续 `Windows / Linux` 客户端补验收提供同一套基线

## 2. 本轮自动化证据

### 2.0 2026-05-20 下载包与登录绑定补充验收

- Web 下载入口：`https://internal.example.com/downloads/local-agent/macos`
- 线上镜像：`internal.example.com/library/humanthread-web:20260520083510`
- 下载包：`humanthread-local-agent-macos-arm64.zip`
- 下载包大小：`7064302` bytes
- 下载包 SHA256：`c9fe1853095a8484aa77e2c69e53d6fcfb3924b35a7fc81aff03b0bf3edf7902`
- zip 内容：`HumanThread-Local-Agent/README.txt` 与 `HumanThread-Local-Agent/HumanThread Local Agent.app`
- `.app` 内执行文件：`Contents/MacOS/humanthread-local-agent`
- 执行文件权限：`-rwxr-xr-x`
- 执行文件类型：`Mach-O 64-bit executable arm64`
- 绑定口径：账号密码登录是主路径，密码仅在提交登录时传给服务端，本地 binding 不持久化密码；登录成功后依赖持久化的 device token 拉取任务。
- Web 说明：工作台下载面板已改为“解压后双击 HumanThread Local Agent.app 启动”。

### 2.1 测试

- 命令：`pnpm --filter @humanthread/local-agent test`
- 结果：
  - `26` 个测试文件通过
  - `75` 个测试通过

### 2.2 类型检查

- 命令：`pnpm --filter @humanthread/local-agent typecheck`
- 结果：通过

### 2.3 端到端验证

- 命令：
  - `HUMANTHREAD_DEVICE_ID=device_mac_1 HUMANTHREAD_DEVICE_NAME=caoty-macbook HUMANTHREAD_API_TOKEN=token_123 HUMANTHREAD_PLATFORM=macos pnpm --filter @humanthread/local-agent verify:e2e`
- 结果：通过
- 关键事实：
  - `smoke.deviceStatus=authorized`
  - `verify.ok=true`
  - 任务 `workflow_1779139803999_p9lhhf:run_cli` 的 `local_opened / command_started / command_exited` 全部校验通过

### 2.4 MySQL 事件校验

- 命令：
  - `HUMANTHREAD_VERIFY_TASK_ID=workflow_1779139803999_p9lhhf:run_cli HUMANTHREAD_VERIFY_EXPECT_TYPES=local_opened,command_started,command_exited pnpm --filter @humanthread/local-agent verify:events`
- 结果：通过
- 已确认字段：
  - `local_opened`：`cwd`、`command`、`deviceId`、`deviceName`、`platform`
  - `command_started`：`cwd`、`command`、`shell`、`processId`
  - `command_exited`：`cwd`、`command`、`shell`、`processId`、`status`、`exitCode`

### 2.5 Tauri 构建

- 命令：`pnpm --filter @humanthread/local-agent tauri:build -- --debug`
- 结果：通过
- 产物：
  - `apps/local-agent/src-tauri/target/debug/humanthread-local-agent`

### 2.6 Tauri `.app` 预览包

- 命令：`pnpm --filter @humanthread/local-agent tauri:build -- --debug --bundles app --config '{"bundle":{"active":true}}' --no-sign`
- 结果：通过
- 产物：
  - `apps/local-agent/src-tauri/target/debug/bundle/macos/HumanThread Local Agent.app`
  - 当前为未签名预览版，用于内测联调；正式交付后应替换为签名 `.dmg`。

## 3. 已验收通过的 macOS 能力

- Web 服务健康检查可通过
- 当前任务读取链路可通过
- 设备注册与授权状态链路可通过
- 本地事件 `local_opened / command_started / command_exited` 可落 MySQL
- 事件 payload 满足当前校验规则
- Tauri 前端构建与 Rust debug 原生构建可通过
- Web 下载包已提供可双击启动的 `.app` 预览包，不再要求用户打开裸二进制或脚本入口
- 账号密码登录绑定不会将密码写入本地持久化配置

## 4. 仍建议人工补点的 macOS 项

以下项目当前已有功能和自动化支撑，但仍建议在桌面端做一次人工点按确认：

- 点击 `桌面自检`，确认摘要面板和最近活动文案符合预期
- 点击 `打开项目目录`，确认 Finder 实际打开目标路径
- 点击 `在此处打开终端`，确认 Terminal 实际在目标目录打开
- 将命令改为 `pwd` 后点击 `启动默认命令`，确认页面启动反馈与退出反馈文案符合预期

### 最短操作单

1. 打开本地 Agent。
2. API Base URL 使用 `https://internal.example.com`。
3. 填写 Web 工作台账号邮箱、密码和设备名称后保存，确认自动绑定并显示已授权。
4. 点击 `桌面自检`，看摘要面板是否显示 DB、设备状态和当前任务。
5. 点击 `打开项目目录`，确认 Finder 打开项目路径。
6. 点击 `在此处打开终端`，确认 Terminal 打开在项目目录。
7. 把命令改为 `pwd`，点击 `启动默认命令`，确认启动与退出反馈。

## 5. 阶段判断

### 5.1 按当前执行口径

- 阶段 2 的 `macOS` 首个实机闭环目标已达到

### 5.2 按完整退出标准

- 阶段 2 尚未全部完成
- 剩余项仅为：
  - `Windows` 客户端实机验证
  - `Linux` 客户端实机验证

## 6. 相关文档

- `docs/architecture/local-agent-cross-platform-verification.md`
- `docs/architecture/humanthread-technical-architecture.md`
- `docs/roadmap/humanthread-roadmap.md`
