# HumanThread Agent CLI

`@humanthread/ht-cli` provides the `ht` command for synchronizing a
HumanThread Project Loop structure into a Git repository, validating local
Stage Packages, and running a Linux Worker.

## Requirements

- Node.js 22 or newer.
- Git available on `PATH`.
- A HumanThread account with access to the target Project.
- A Project that already exists in HumanThread.

## Install

`@humanthread/ht-cli` is an internal package. It is **no longer published to
npm**, and there is no supported global `npm install` entry point.

- Linux Worker 镜像直接启动内置私有 Worker 模块；正常 Worker 运行不需要安装
  `ht`。
- 镜像内仍保留已构建的 CLI，仅供显式运维命令使用。
- 源码/仓库内构建：

```bash
pnpm --filter @humanthread/ht-cli build
node packages/cli-wrapper/dist/ht-cli.js --help
```

私有部署可在登录前设置平台地址：

```bash
export HT_API_BASE_URL=https://your-humanthread.example.com
```

## Commands

| Command | Purpose |
| --- | --- |
| `ht login --email <email> [--password-stdin] [--json]` | Log in and store a private CLI session. |
| `ht init [--project <projectId>] [--json]` | Initialize or reconcile local Project Loop files. |
| `ht doctor [--json]` | Validate local manifests, Stage Packages, Skills, resources, and configured stages. |
| `ht repair --stage <loop-id>/<subloop-id> [--json]` | Recreate a Stage marked `missing` by the lockfile. |
| `ht migrate --stage <loop-id>/<subloop-id> [--json]` | Explicitly migrate a v1 Stage marked `migration_required`. |
| `ht worker run --platform-url <url> --pool-token-env <ENV_NAME> --state-dir <absolute-path>` | Run a foreground Linux Worker. |
| `ht help` / `ht --version` | Show usage or the installed CLI version. |

Only `login`, `init`, `doctor`, `repair`, and `migrate` currently provide JSON
output. `worker run` is a long-running process and does not emit one JSON
document.

## Login

Interactive login:

```bash
ht login --email you@example.com
```

Non-interactive login:

```bash
printf '%s\n' "$HUMANTHREAD_PASSWORD" | ht login \
  --email you@example.com \
  --password-stdin \
  --json
```

The CLI session is stored under:

```text
${XDG_CONFIG_HOME:-~/.config}/humanthread/cli-session.json
```

The file contains access credentials and is written with mode `0600`. Never
commit it, copy it to shared storage, or paste it into logs.

There is currently no CLI logout command. Revoke the corresponding
`HumanThread CLI` device or Desktop session in the HumanThread Web security
settings, remove the local session file, and log in again.

## Project Loop Setup

Run from the Git repository root:

```bash
ht init --project project_xxxxxxxx
ht doctor
```

`init` requires an existing Project and an authenticated account that can
access it. The first run requires `--project`. Later runs use the Project ID
stored in the local manifest. Passing a different Project to an initialized
repository does not switch that repository to the other Project.

`init` creates and reconciles generated files, while preserving project-owned
files. Review `.humanthread/CONFIGURATION.md` and configure each reachable
Stage Package before setting `configured: true` in `stage.yaml`.

Use `repair` only when the lockfile marks a Stage as `missing`:

```bash
ht repair --stage <loop-id>/<subloop-id> --json
```

Use `migrate` only when a v1 Stage is marked `migration_required`, then run
`ht init` again:

```bash
ht migrate --stage <loop-id>/<subloop-id> --json
ht init --json
ht doctor
```

`doctor` validates the local structure. It does not prove that the platform is
online, the session is valid, Git credentials are usable, model settings are
configured, or a Worker Pool is ready.

## Linux Worker

Create the Worker Pool, Pool Token, Project binding, and Worker image
configuration in HumanThread Web first. Then inject the Pool Token through a
secret or environment variable:

```bash
export HT_WORKER_POOL_TOKEN='<pool token>'
export HT_WORKER_POOL_NAME='<pool display name>'

ht worker run \
  --platform-url https://www.humanthread.cn \
  --pool-token-env HT_WORKER_POOL_TOKEN \
  --state-dir /var/lib/humanthread
```

The state directory must be an absolute, persistent path. Do not run unrelated
Worker instances against the same state directory.

Common optional environment variables:

| Variable | Purpose |
| --- | --- |
| `HT_WORKER_INSTANCE_ID` | Instance identity within the Pool; defaults to the host name. |
| `HT_MAX_CONCURRENT_RUNS` | Maximum concurrent runs, default `1`. |
| `HT_WORKER_HEALTH_PORT` | Health server port, default `8080`. |
| `HT_WORKER_RUNTIME` | `docker` or `kubernetes`. |
| `HT_WORKER_CAPABILITIES` | JSON object describing Worker capabilities. |
| `HT_ENVIRONMENT_CONFIG_VERSION` | Project environment configuration version. |
| `HT_GPU_CONCURRENCY` | GPU resource concurrency. |
| `HT_UNITY_BUILD_CONCURRENCY` | Unity build concurrency. |
| `HT_LIVE_SESSION_JOURNAL_RETENTION_DAYS` | Local terminal journal retention, default `30`. |
| `HT_GIT_USERNAME` | Git username for private repositories. |
| `HT_GIT_TOKEN` or `HT_GIT_SECRET` | Git credential for private repositories. |
| `GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL` | Commit identity used by the Worker. |

Health checks:

```bash
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8080/readyz
```

Stop the foreground process with `SIGINT` or `SIGTERM`:

```bash
kill -TERM <worker-pid>
```

## Security

- Use `--password-stdin` in non-interactive environments.
- Keep passwords, CLI session files, Pool Tokens, Git credentials, API keys,
  and proxy credentials out of Git, command history, logs, and review content.
- Store runtime credentials in a secret manager, Kubernetes Secret, or
  permission-restricted local file.
- Review `.humanthread/CONFIGURATION.md` before executing a newly initialized
  Project in a Worker.

## Current Boundaries

This package does not create HumanThread Projects or Worker Pools, install or
manage Codex/Claude runtimes, publish or bind Loop definitions, start an MCP
server, or install itself as a system service. The legacy `ht-run` binary is
included only for compatibility and is not the recommended user entry point.

## License

AGPL-3.0-only. See the repository `LICENSE` file.
