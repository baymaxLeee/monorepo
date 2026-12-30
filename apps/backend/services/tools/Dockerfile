FROM node:24.18.0-slim AS build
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
COPY apps/backend/libs/platform-node/package.json ./apps/backend/libs/platform-node/package.json
COPY packages/platform-client/package.json ./packages/platform-client/package.json
COPY apps/backend/services/tools/package.json ./apps/backend/services/tools/package.json
RUN pnpm install --filter @backend/tools... --frozen-lockfile --config.registry=${NPM_CONFIG_REGISTRY}
COPY apps/backend/libs/inner-api-ts ./apps/backend/libs/inner-api-ts
COPY apps/backend/libs/platform-node ./apps/backend/libs/platform-node
COPY packages/platform-client ./packages/platform-client
COPY apps/backend/services/tools ./apps/backend/services/tools
WORKDIR /app/apps/backend/services/tools
RUN pnpm run build

FROM node:24.18.0-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/apps/backend/services/tools/.output ./.output
COPY apps/backend/services/tools/src/cmd/worker/production.ts ./src/cmd/worker/production.ts
# Dynamic World loading and the setup job use the same traced dependencies.
RUN ln -s .output/server/node_modules /app/node_modules
EXPOSE 8011
CMD ["node", "src/cmd/worker/production.ts"]
