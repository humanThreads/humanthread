ARG NODE_BASE_IMAGE=internal.example.com/library/node:24-bookworm-slim
ARG DOCKER_CLI_IMAGE=internal.example.com/library/jenkins-agent:node24-docker29-kubectl126-20260808-r1

FROM ${DOCKER_CLI_IMAGE} AS docker-cli

FROM ${NODE_BASE_IMAGE} AS base

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

ARG NPM_REGISTRY=http://internal.example.com:8081/repository/npm-public/
ARG CODEX_VERSION=0.167.1
ENV NPM_CONFIG_REGISTRY=$NPM_REGISTRY
ENV COREPACK_NPM_REGISTRY=$NPM_REGISTRY

RUN corepack enable \
  && for attempt in 1 2 3; do \
       corepack prepare pnpm@10.33.2 --activate && break; \
       if [ "$attempt" -eq 3 ]; then exit 1; fi; \
       sleep "$((attempt * 2))"; \
     done

WORKDIR /app

FROM base AS deps

COPY apps/local-gateway/package.docker.json ./package.json

RUN npm install --ignore-scripts --no-audit --no-fund --registry="$NPM_REGISTRY"

FROM base AS builder

COPY --from=deps /app/node_modules ./node_modules
COPY apps/local-gateway/package.json ./package.json
COPY apps/local-gateway/tsconfig.runtime-base.json ./tsconfig.runtime-base.json
COPY apps/local-gateway/tsconfig.docker.json ./tsconfig.json
COPY scripts/fix-node-esm-specifiers.mjs ./scripts/fix-node-esm-specifiers.mjs
COPY apps/local-gateway/src ./src

RUN node_modules/.bin/tsc -p tsconfig.json \
  && node scripts/fix-node-esm-specifiers.mjs dist

FROM base AS runner

ENV NODE_ENV="production"
ENV HUMANTHREAD_GATEWAY_HOST="0.0.0.0"
ENV HUMANTHREAD_GATEWAY_PORT="43180"
ENV HUMANTHREAD_GATEWAY_DATA_DIR="/var/lib/humanthread-gateway"

WORKDIR /app

# 网关内置 CLI 执行器：Worker 不再内置 Agent CLI，Codex 只装在网关镜像内。
# Codex 的 Rust HTTP 客户端使用系统 CA；Node 镜像默认不带 ca-certificates。
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g "@openai/codex@${CODEX_VERSION}" --no-audit --no-fund --registry="$NPM_REGISTRY" \
  && codex --version

RUN groupadd --system --gid 1001 gateway \
  && useradd --system --uid 1001 --gid gateway --home-dir /nonexistent --shell /usr/sbin/nologin gateway \
  && install -d -m 0700 -o gateway -g gateway /var/lib/humanthread-gateway \
  && install -d -m 0755 -o gateway -g gateway /app

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/bin/kubectl /usr/local/bin/kubectl
COPY --from=builder --chown=gateway:gateway /app/node_modules ./node_modules
COPY --from=builder --chown=gateway:gateway /app/package.json ./package.json
COPY --from=builder --chown=gateway:gateway /app/dist ./dist

USER 1001:1001

EXPOSE 43180

ENTRYPOINT ["node", "dist/index.js"]
