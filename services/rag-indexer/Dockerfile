# rag-indexer: Node 22 CronJob image. Non-root (uid 1000), read-only root compatible
# (status file goes to /tmp), digest-pinned base. Tests run in the builder stage.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
COPY test ./test
RUN npm test && npm prune --omit=dev --no-audit --no-fund

FROM ${NODE_IMAGE}
LABEL org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV NODE_ENV=production HOME=/tmp
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/src ./src
RUN chown -R root:root /app && chmod -R a-w /app
USER 1000:1000
ENTRYPOINT ["node", "src/index.js"]
