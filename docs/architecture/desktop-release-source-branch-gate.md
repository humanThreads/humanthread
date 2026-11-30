# Desktop 发布源分支门禁

## 目的

Desktop 不经过 Web Jenkins 发布流水线。为避免功能分支、临时 worktree
或本地未推送提交被打进稳定客户端，所有 Desktop 制品的打包和发布必须
使用仓库同步后的 `main` 分支。

## 强制合同

- 适用制品：macOS、Windows、Linux 的 Desktop 安装包、压缩包和 OSS 稳定
  发布对象。
- 允许的源分支：当前 checkout 必须由 `git branch --show-current` 返回
  `main`；detached HEAD、功能分支和临时 worktree 均拒绝。
- 工作树：`git status --porcelain=v1 --untracked-files=all` 必须为空；
  未提交修改和未跟踪文件不得参与发布。
- 提交同步：本地 `HEAD` 必须与 `origin/main` 完全相同；本地领先、落后
  或远端引用缺失均拒绝。开始打包前先执行 `git fetch origin main`。
- 版本：Desktop 制品版本按当前发布要求使用，不得因为分支切换或重新打包
  自动递增版本号。

## 发布入口

以下入口在稳定发布前执行上述门禁，并在失败时停止，不读取 OSS 凭据、
不上传制品：

- `scripts/releases/upload-release.sh` / `upload-release.bat` 的 Desktop
  `--publish` 调用；
- `apps/local-agent` 的 macOS `package:macos-download` CLI；
- `apps/local-agent` 的 macOS `publish:macos-download` CLI。

功能分支只允许生成候选包并执行本地验证，候选包不得更新稳定目录或
`latest.json`。

## 校验矩阵

| 条件 | 结果 |
| --- | --- |
| 干净 `main`，且 `HEAD == origin/main` | 允许打包和发布 |
| 功能分支、detached HEAD 或临时 worktree | 发布前失败 |
| 工作树存在修改或未跟踪文件 | 发布前失败 |
| `HEAD` 领先或落后 `origin/main` | 发布前失败 |
| `origin/main` 不存在或无法解析 | 发布前失败 |
| 非 Desktop 制品 | 不受 Desktop 分支门禁影响 |

## 与 Jenkins 的边界

Web 镜像仍由 Jenkins 发布，并由 Jenkins 自身执行生产 `main` 分支门禁。
本规则专门覆盖不经过 Jenkins 的 Desktop 打包和 OSS 发布，不得以 Jenkins
已经校验 Web 分支为理由跳过 Desktop 校验。

## 错误与正确示例

错误：在 `feature/local-model-routing` worktree 中打包后直接上传稳定
Desktop 对象；这会把尚未进入 `origin/main` 的代码发布给用户。

正确：先将代码合入并推送 `main`，在发布机执行 `git fetch origin main`，
确认工作树干净且 `git rev-parse HEAD` 等于 `git rev-parse origin/main`，
再执行签名、打包和上传。
