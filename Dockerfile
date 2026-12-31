# File: Dockerfile
# Purpose: Multi-stage production image for Ventero (SvelteKit SSR via adapter-node).
# Backlinks: deploy/compose/docker-compose.yml, deploy/helm/cervantes-compute/templates/deployment.yaml
# Last: 2025-12-30

ARG NODE_VERSION=20-alpine
ARG BUN_VERSION=1.4.0

FROM oven/bun:${BUN_VERSION}-alpine AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts

FROM oven/bun:${BUN_VERSION}-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN bun run build && bun prune --production

FROM node:${NODE_VERSION} AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0
RUN addgroup -g 10001 -S ventero && adduser -u 10001 -S ventero -G ventero
COPY --from=build --chown=ventero:ventero /app/build ./build
COPY --from=build --chown=ventero:ventero /app/package.json ./package.json
COPY --from=build --chown=ventero:ventero /app/node_modules ./node_modules
USER ventero
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/v1/health/live >/dev/null 2>&1 || exit 1
CMD ["node", "build/index.js"]
