FROM docker:29-cli AS docker
FROM registry.k8s.io/kubectl:v1.35.0 AS kubectl

FROM node:24.18.0-slim AS base
# The pinned Lark CLI installer downloads and verifies its platform binary.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*

FROM base AS build
ARG NPM_CONFIG_REGISTRY=https://registry.npmjs.org
ARG COREPACK_NPM_REGISTRY=https://registry.npmjs.org
ENV npm_config_registry=${NPM_CONFIG_REGISTRY}
WORKDIR /app
RUN corepack enable
COPY package.json ./package.json
COPY patches ./patches
COPY pnpm-workspace.yaml pnpm-lock.yaml .pnpmfile.mjs ./
COPY apps/backend/package.json ./apps/backend/package.json
COPY apps/backend/libs/inner-api-ts/package.json ./apps/backend/libs/inner-api-ts/package.json
COPY packages/agent-plugins/package.json ./packages/agent-plugins/package.json
COPY packages/agent-product/package.json ./packages/agent-product/package.json
COPY packages/runtime-core/package.json ./packages/runtime-core/package.json
COPY apps/backend/libs/platform-node/package.json ./apps/backend/libs/platform-node/package.json
COPY packages/platform-client/package.json ./packages/platform-client/package.json
COPY apps/backend/services/runtime/package.json ./apps/backend/services/runtime/package.json
RUN pnpm install --filter @backend/runtime... --frozen-lockfile --config.registry=${NPM_CONFIG_REGISTRY}
COPY apps/backend/libs/inner-api-ts ./apps/backend/libs/inner-api-ts
COPY packages/agent-plugins ./packages/agent-plugins
COPY packages/agent-product ./packages/agent-product
COPY packages/runtime-core ./packages/runtime-core
COPY apps/backend/libs/platform-node ./apps/backend/libs/platform-node
COPY packages/platform-client ./packages/platform-client
COPY apps/backend/services/runtime ./apps/backend/services/runtime
WORKDIR /app/apps/backend/services/runtime
RUN pnpm run build

FROM base
ARG NPM_CONFIG_REGISTRY=https://registry.npmjs.org
ARG COREPACK_NPM_REGISTRY=https://registry.npmjs.org
ENV npm_config_registry=${NPM_CONFIG_REGISTRY}
ENV NODE_ENV=production
WORKDIR /app
RUN corepack enable
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=kubectl /bin/kubectl /usr/local/bin/kubectl
COPY package.json ./package.json
COPY patches ./patches
COPY pnpm-workspace.yaml pnpm-lock.yaml .pnpmfile.mjs ./
COPY apps/backend/package.json ./apps/backend/package.json
COPY apps/backend/libs/inner-api-ts/package.json ./apps/backend/libs/inner-api-ts/package.json
COPY packages/agent-plugins/package.json ./packages/agent-plugins/package.json
COPY packages/agent-product/package.json ./packages/agent-product/package.json
COPY packages/runtime-core/package.json ./packages/runtime-core/package.json
COPY apps/backend/libs/platform-node/package.json ./apps/backend/libs/platform-node/package.json
COPY packages/platform-client/package.json ./packages/platform-client/package.json
COPY apps/backend/services/runtime/package.json ./apps/backend/services/runtime/package.json
RUN pnpm install --filter @backend/runtime... --prod --frozen-lockfile --config.registry=${NPM_CONFIG_REGISTRY}
COPY apps/backend/libs/inner-api-ts ./apps/backend/libs/inner-api-ts
COPY packages/agent-plugins ./packages/agent-plugins
COPY packages/agent-product ./packages/agent-product
COPY packages/runtime-core ./packages/runtime-core
COPY apps/backend/libs/platform-node ./apps/backend/libs/platform-node
COPY packages/platform-client ./packages/platform-client
COPY apps/backend/services/runtime/src ./apps/backend/services/runtime/src
COPY apps/backend/services/runtime/sandbox-assets ./apps/backend/services/runtime/sandbox-assets
WORKDIR /app/apps/backend/services/runtime
EXPOSE 8014 8015
CMD ["node", "--import", "tsx", "src/cmd/server/main.ts"]
