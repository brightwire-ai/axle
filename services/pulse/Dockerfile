# Pulse framework image (PRD 22.1). Node 24, non-root, read-only-root friendly.
# Contains no tenant material: no kiosk bundles or slug lists.
# Build context is the repository root so the published schemas are copied in:
#   docker build -f services/pulse/Dockerfile .
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
ENV NPM_CONFIG_CACHE=/tmp/npm-cache NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false
COPY services/pulse/package.json services/pulse/package-lock.json ./
RUN npm ci --no-audit && rm -rf /tmp/npm-cache

FROM ${NODE_IMAGE} AS builder
WORKDIR /app
# CA bundle for the DuckDB extension download over TLS (the runtime stage installs its own).
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY services/pulse/ ./
# Published content schemas (schemas/pulse-*.json) ride along under /app/schemas.
COPY schemas/pulse-dashboard.v1.json schemas/pulse-dashboard.v2.json schemas/pulse-dataset.v1.json schemas/pulse-config.json ./schemas/
# Built-in default hub dashboards (overridable by objects in PULSE_DASHBOARDS_BUCKET).
COPY docs/templates/hub-content/dashboards/shared/ops/fleet-health.json ./default-hub-dashboards/shared/ops/fleet-health.json
COPY docs/templates/hub-content/dashboards/shared/finance/cost-command.json ./default-hub-dashboards/shared/finance/cost-command.json
RUN test ! -e public/kiosk && test ! -e lib/k8s-client.ts \
 && npm run build
# Bake DuckDB httpfs (runtime has no egress to the extension CDN; it LOADs only).
RUN node scripts/bake-duckdb-extensions.mjs /app/duckdb-extensions

FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="axle-pulse" \
      org.opencontainers.image.description="Pulse framework image (Axle PRD 22.1)" \
      org.opencontainers.image.source="https://github.com/brightwire-ai/axle/tree/main/services/pulse" \
      org.opencontainers.image.licenses="Apache-2.0"
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0 HOME=/tmp TMPDIR=/tmp METADATA_SERVER_DETECTION=none \
    PULSE_DUCKDB_EXTENSION_DIR=/app/duckdb-extensions
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public
COPY --from=builder /app/schemas ./schemas
COPY --from=builder /app/default-hub-dashboards ./default-hub-dashboards
COPY --from=builder /app/duckdb-extensions ./duckdb-extensions
# DuckDB ships a native .node binding plus libduckdb.so that the standalone tracer
# misses; JSZip is often left out. Copy the full packages.
COPY --from=builder /app/node_modules/@duckdb ./node_modules/@duckdb
COPY --from=builder /app/node_modules/jszip ./node_modules/jszip
# sharp's LICENSE and the libvips README are not imported, so the standalone
# trace omits them. Copy the packages npm ci installed for this build.
COPY --from=builder /app/node_modules/sharp ./node_modules/sharp
COPY --from=builder /app/node_modules/@img ./node_modules/@img
# Next writes its image/fetch cache under .next/cache; the chart mounts an emptyDir there.
RUN mkdir -p .next/cache && chown -R root:root /app && chmod -R a-w /app && chmod 1777 .next/cache
USER 1000:1000
EXPOSE 3000
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "server.js"]
