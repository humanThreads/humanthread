# Project Worker 专属镜像构建指南

本文用于在 HumanThread 通用 Linux Worker 镜像的基础上，为项目构建专属 Worker 镜像。专属镜像只增加项目需要的系统运行时和工具链；项目源码在任务执行时由 Worker 拉取到隔离 worktree，凭据只在运行时注入。

## 适用架构

```text
humanthread-linux-worker
  └─ project-derived-worker
       └─ task worktree（运行时拉取，任务结束销毁）
```

通用镜像提供 `ht worker run`、Codex app-server、Git、Git LFS、SSH、健康检查和平台事件上报。项目镜像只负责补充项目需要的系统库、编译器、语言运行时或图形/GPU运行时。

不要把以下内容写入镜像：

- 项目源码、任务分支和 worktree；
- `HT_WORKER_POOL_TOKEN`、模型 API Key、Git Token、Unity License；
- `.env*`、`auth.json`、SSH 私钥或 Cookie；
- 只在一次任务中使用的构建产物。

## 1. 发布前提

镜像构建必须从仓库根目录的干净 `main` 执行，并且本地提交与远端一致：

```bash
git branch --show-current
git status --porcelain
git rev-parse HEAD
git rev-parse origin/main
node scripts/worker/verify-disaster-pilot.mjs
```

要求：分支为 `main`、工作树干净、`HEAD == origin/main`。Worker 镜像只推送内部 Harbor：

```text
internal.example.com/library/<image-name>:<immutable-tag>
```

禁止推送到阿里云仓库，禁止使用 `latest` 作为部署引用。

## 2. 创建派生 Dockerfile

复制模板：

```bash
cp docker/worker/project.Dockerfile.example docker/worker/<project-slug>.Dockerfile
```

将 `STANDARD_IMAGE` 指向已经发布的标准 Worker 镜像，只添加项目必需内容。例如，普通 Python 项目可以添加 Python 运行时和系统库；Go、Java、Node 项目同理。优先使用内部 Harbor 的工具链镜像或公司 Nexus，不要在构建过程中访问未经批准的公网地址。

派生 Dockerfile 必须遵守：

1. 第一层必须是经过验证的 `humanthread-linux-worker`。
2. 使用非 root 用户运行 Worker。
3. 删除 apt 缓存和临时文件。
4. 项目环境目录使用固定路径，并在构建后不可变。
5. 不覆盖 `/opt/humanthread/entrypoint.sh` 或 `/usr/local/bin/ht`。
6. 不改变 Worker 的平台 URL、Pool Token、模型 Key 或 app-server 参数来源。
7. 所有 Debian `apt-get` 操作必须先切换到国内镜像，默认使用中科大 HTTPS 镜像 `https://mirrors.ustc.edu.cn/debian` 和 `https://mirrors.ustc.edu.cn/debian-security`；Node 基础镜像默认使用内网 Harbor 的 `internal.example.com/library/node:24-bookworm-slim`。Harbor 当前没有 `library/debian` APT 镜像，不能把 Docker 镜像地址当作 Debian 软件源；Jenkins 会显式传入 `NODE_BASE_IMAGE`、`APT_MIRROR` 与 `APT_SECURITY_MIRROR`。

## 3. `disaster` 项目示例

当前 `disaster` 项目没有语言依赖声明，已确认的专属需求是 Unity 2022 LTS、GPU、Vulkan/OpenGL、Xvfb、Python、GDAL/PROJ 和 Mono。仓库中的 `docker/worker/disaster.Dockerfile` 已将这些能力叠加到标准镜像：

```dockerfile
ARG STANDARD_IMAGE
ARG UNITY_RUNTIME_IMAGE

FROM ${UNITY_RUNTIME_IMAGE} AS unity
FROM ${STANDARD_IMAGE}

USER root
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    gdal-bin libgdal-dev libgdk-pixbuf-2.0-0 libglib2.0-0 libgl1 \
    libglu1-mesa libgtk-3-0 libproj-dev libvulkan1 libxcursor1 mono-runtime \
    proj-bin python3 python3-gdal xvfb \
  && rm -rf /var/lib/apt/lists/*

COPY --from=unity /opt/unity /opt/Unity
RUN test -x /opt/Unity/Editor/Unity
ENV UNITY_HOME=/opt/Unity PATH=/opt/Unity/Editor:$PATH
USER humanthread
```

构建参数必须来自内部 Harbor：

```bash
export TAG=<utc-timestamp>-<main-short-sha>
export STANDARD_IMAGE=internal.example.com/library/humanthread-linux-worker:$TAG
export UNITY_RUNTIME_IMAGE=internal.example.com/library/unity-2022-lts:<unity-tag>
export DISASTER_IMAGE=internal.example.com/library/humanthread-disaster-worker:$TAG

docker buildx build --platform linux/amd64 \
  --file docker/worker/Dockerfile \
  --tag "$STANDARD_IMAGE" --push .

docker buildx build --platform linux/amd64 \
  --build-arg STANDARD_IMAGE="$STANDARD_IMAGE" \
  --build-arg UNITY_RUNTIME_IMAGE="$UNITY_RUNTIME_IMAGE" \
  --file docker/worker/disaster.Dockerfile \
  --tag "$DISASTER_IMAGE" --push .
```

记录两个镜像的 manifest digest，并在 Kubernetes 中使用 digest 或不可变 tag。Unity 基础镜像必须已经存在于内部 Harbor，不能在派生构建中引用阿里云镜像。

## 4. HumanThread 项目开发镜像

HumanThread monorepo 的开发任务需要在运行时执行 `pnpm install`、Vitest、Next.js、TypeScript 和 Prisma。通用 Worker 镜像只保证任务领取和 CLI 执行，因此使用仓库中的 `docker/worker/humanthread-dev.Dockerfile`：它基于标准 Worker 增加 pnpm 10.33.2、Python 3、OpenSSL、`pkg-config` 和 C/C++ 构建工具，不复制项目源码或 `node_modules`。

Jenkins 动态构建项目镜像时，勾选 `PUBLISH_STANDARD_WORKER_IMAGE` 和 `PUBLISH_PROJECT_WORKER_IMAGE`，并填写 `PROJECT_WORKER_DOCKERFILE` 与 `PROJECT_WORKER_IMAGE_NAME`。动态阶段会先校验 Dockerfile 位于 `docker/worker/`、基于 `${STANDARD_IMAGE}`、所有字面量基础镜像来自 Harbor，且没有源码或凭据复制指令；随后使用同一 `main` SHA 构建并记录 digest。未同时发布标准 Worker 时，Jenkins 会拒绝动态构建。

```bash
export TAG=<utc-timestamp>-<main-short-sha>
export STANDARD_IMAGE=internal.example.com/library/humanthread-linux-worker:<standard-tag>
export DEV_IMAGE=internal.example.com/library/humanthread-dev-worker:$TAG

docker buildx build --platform linux/amd64 \
  --build-arg STANDARD_IMAGE="$STANDARD_IMAGE" \
  --file docker/worker/humanthread-dev.Dockerfile \
  --tag "$DEV_IMAGE" --push .
```

运行时仍由 Worker 拉取 HumanThread 仓库到隔离 worktree。项目的 `pnpm-lock.yaml` 是依赖解析的唯一依据，任务不能执行无锁文件的生产安装或把依赖缓存写回镜像。浏览器测试所需的 Playwright 浏览器由任务按项目策略安装到状态 PVC，不放入基础镜像。

## 5. 运行时配置

Pool Token、Git 凭据、提交者身份和 Unity License 通过 Docker `--env-file` 或 Kubernetes Secret 注入：

```text
HT_PLATFORM_URL
HT_WORKER_POOL_NAME
HT_WORKER_POOL_TOKEN
HT_WORKER_INSTANCE_ID
HT_GIT_USERNAME
HT_GIT_TOKEN
GIT_AUTHOR_NAME
GIT_AUTHOR_EMAIL
UNITY_LICENSE（仅 disaster）
```

项目仓库地址、分支策略、模型站点、模型和推理强度由平台项目配置固化到 Assignment snapshot。不要通过镜像环境变量覆盖这些值，也不要依赖 Worker 主机的 `auth.json`。

## 6. Kubernetes 部署

专属镜像使用独立 Pool、独立状态 PVC 和独立 Deployment。`disaster` 试点约束如下：

- namespace：`etl`；
- 节点：`k8snode18`；
- replicas：1；
- `HT_MAX_CONCURRENT_RUNS=2`；
- `HT_GPU_CONCURRENCY=1`；
- `HT_UNITY_BUILD_CONCURRENCY=1`；
- 独立 100 GiB `ReadWriteOnce` PVC；
- 请求 1 个 GPU，限制 1 个 GPU；
- Pool 名称必须与创建 Token 的平台 Pool 显示名一致。

任务源码和 worktree 保存在 Worker 状态目录下的任务子目录，任务完成后由 Worker 清理。不要把多个 Deployment 的状态 PVC 合并使用。

## 7. 验证清单

构建后至少验证。`docker buildx --check`、`imagetools inspect` 和实际构建均必须传入已存在的不可变基础镜像 tag 或 digest；不要以文档中的 `<...>` 占位符执行构建：

```bash
node --test docker/worker/entrypoint.test.mjs scripts/worker/verify-disaster-pilot.test.mjs
docker buildx imagetools inspect "$STANDARD_IMAGE"
docker buildx imagetools inspect "$DISASTER_IMAGE"
```

运行时验证：

1. Worker 能注册到指定 Pool 并保持 `idle`。
2. CPU 任务使用标准或项目镜像成功执行。
3. GPU/Unity 任务只派发到 `disaster` Pool。
4. Assignment 使用平台配置的站点、Key、模型和推理强度。
5. 日志中没有 Pool Token、API Key、Git Token、Unity License 或 `auth.json` 内容。
6. Pod 重启后能从状态目录恢复 outbox，不重复 claim 已租约任务。

## 8. 什么时候需要重新构建镜像

以下情况需要新的项目镜像 tag：

- 新增或升级系统级库、编译器、语言运行时；
- Unity、CUDA、Vulkan 等运行时版本变化；
- 基础 Worker 镜像或 Codex app-server 版本变化；
- 安全补丁需要更新基础层。

以下情况不需要重建镜像：

- 项目源码变化；
- 任务分支变化；
- 模型站点、模型或推理强度变化；
- Git、Pool Token 或 Unity License 变化；
- 普通项目依赖的运行时缓存变化。

项目镜像的目标是稳定提供运行时能力，不是保存项目代码或用户凭据。
