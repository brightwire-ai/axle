# Axle runtime sidecar (PRD 10.4). Node 24 LTS, zero npm dependencies, GNU tar
# for backups, non-root, read-only root filesystem friendly.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="axle-sidecar" \
      org.opencontainers.image.description="Axle runtime sidecar v1: directives, telemetry, hash checks, backups" \
      org.opencontainers.image.source="https://github.com/brightwire-ai/axle/tree/main/services/sidecar" \
      org.opencontainers.image.licenses="Apache-2.0"
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tini tar gzip \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
COPY src ./src
RUN chown -R root:root /app && chmod -R a-w /app
USER 1000:1000
ENV NODE_ENV=production HOME=/tmp TMPDIR=/tmp
EXPOSE 9090
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "src/main.js"]
