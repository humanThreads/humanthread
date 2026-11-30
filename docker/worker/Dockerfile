ARG NODE_BASE_IMAGE=internal.example.com/library/node:24-bookworm-slim

FROM ${NODE_BASE_IMAGE} AS build

ARG NPM_REGISTRY=http://internal.example.com:8081/repository/npm-public/
ARG APT_MIRROR=http://mirrors.ustc.edu.cn/debian
ARG APT_SECURITY_MIRROR=http://mirrors.ustc.edu.cn/debian-security
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH NPM_CONFIG_REGISTRY=$NPM_REGISTRY COREPACK_NPM_REGISTRY=$NPM_REGISTRY
WORKDIR /workspace

RUN sed -i \
    -e "s|https\?://deb.debian.org/debian-security|${APT_SECURITY_MIRROR}|g" \
    -e "s|https\?://security.debian.org/debian-security|${APT_SECURITY_MIRROR}|g" \
    -e "s|https\?://deb.debian.org/debian|${APT_MIRROR}|g" \
    /etc/apt/sources.list /etc/apt/sources.list.d/*.sources 2>/dev/null || true \
  && apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git git-lfs openssh-client \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable

COPY . .
RUN pnpm install --frozen-lockfile --registry="$NPM_REGISTRY" \
  && pnpm --filter @humanthread/shared --filter @humanthread/plugin-sdk --filter @humanthread/orchestration-core --workspace-concurrency=1 --sort build \
  && pnpm --filter @humanthread/ht-cli build

FROM ${NODE_BASE_IMAGE} AS runtime

ARG CODEX_VERSION=0.160.0
ARG DSH_VERSION=0.2.1-rc.2
ARG CLAUDE_AGENT_SDK_VERSION=0.3.216
ARG NPM_REGISTRY=http://internal.example.com:8081/repository/npm-public/
ARG APT_MIRROR=http://mirrors.ustc.edu.cn/debian
ARG APT_SECURITY_MIRROR=http://mirrors.ustc.edu.cn/debian-security
RUN sed -i \
    -e "s|https\?://deb.debian.org/debian-security|${APT_SECURITY_MIRROR}|g" \
    -e "s|https\?://security.debian.org/debian-security|${APT_SECURITY_MIRROR}|g" \
    -e "s|https\?://deb.debian.org/debian|${APT_MIRROR}|g" \
    /etc/apt/sources.list /etc/apt/sources.list.d/*.sources 2>/dev/null || true \
  && apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates dumb-init git git-lfs openssh-client \
  && rm -rf /var/lib/apt/lists/*
# Codex 与 DeepSeek Harness 都属于 L2：由本地网关 Toolchain 从 npm 安装到共享 PVC，
# 基础镜像不再内置任何 Agent/CLI。

RUN groupadd --system --gid 10001 humanthread \
  && useradd --system --uid 10001 --gid humanthread --create-home humanthread \
  && install -d -o humanthread -g humanthread -m 0700 /var/lib/humanthread \
  && install -d -o humanthread -g humanthread -m 0700 /var/lib/humanthread/deepseek /var/lib/humanthread/claude

WORKDIR /opt/humanthread
COPY --from=build --chown=humanthread:humanthread /workspace/node_modules ./node_modules
COPY --from=build --chown=humanthread:humanthread /workspace/apps/local-agent/node_modules ./apps/local-agent/node_modules
COPY --from=build --chown=humanthread:humanthread /workspace/packages ./packages
COPY --chown=humanthread:humanthread docker/worker/entrypoint.mjs ./worker-entrypoint.mjs
COPY --chown=humanthread:humanthread docker/worker/entrypoint.sh ./entrypoint.sh
COPY --chown=humanthread:humanthread docker/worker/verify-provider-runtimes.mjs ./verify-provider-runtimes.mjs
# The profile catalogue is what lets a Codex version be hot-updated onto the
# PVC instead of being baked into a new image.
COPY --chown=humanthread:humanthread docker/worker/profiles.json ./profiles.json
RUN chmod 0755 /opt/humanthread/entrypoint.sh /opt/humanthread/packages/cli-wrapper/dist/ht-cli.js \
  && ln -s /opt/humanthread/packages/cli-wrapper/dist/ht-cli.js /usr/local/bin/ht
# The image baseline stays as the offline fallback, so it must be executable
# *and* agree with the profile the entrypoint resolves at startup: a drifted
# pair would silently run a version no deployment asked for.
RUN node ./verify-provider-runtimes.mjs ${CODEX_VERSION} ${DSH_VERSION} ${CLAUDE_AGENT_SDK_VERSION} \
  && node --input-type=module -e "import('/opt/humanthread/worker-entrypoint.mjs').then((module) => { const profile = module.resolveCodexProfile({}, module.readCodexProfiles()); if (profile.codexVersion !== '${CODEX_VERSION}') throw new Error('Codex profile drifted from the image baseline'); })"

ENV HT_WORKER_STATE_DIR=/var/lib/humanthread \
    HOME=/home/humanthread \
    DSH_HOME=/var/lib/humanthread/deepseek \
    CLAUDE_CONFIG_DIR=/var/lib/humanthread/claude \
    HT_WORKER_PROVIDERS="codex,deepseek,claude"
# K8s runAsNonRoot 只能校验数字 UID；命名用户会让 Pod 报
# "container has runAsNonRoot and image has non-numeric user"。
USER 10001:10001
ENTRYPOINT ["/usr/bin/dumb-init", "--single-child", "--", "/opt/humanthread/entrypoint.sh"]
