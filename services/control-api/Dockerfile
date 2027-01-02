# Axle Control API. Node 24 LTS, non-root, read-only root filesystem friendly,
# production dependencies only (pg, yaml, @mdx-js/mdx). No tenant material, no credentials.
# Build from repository root: docker build -f services/control-api/Dockerfile .
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
ENV NPM_CONFIG_CACHE=/tmp/npm-cache NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false
COPY services/control-api/package.json services/control-api/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && rm -rf /tmp/npm-cache

FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="axle-control-api" \
      org.opencontainers.image.description="Axle Control API v1 (PRD 12)" \
      org.opencontainers.image.source="https://github.com/brightwire-ai/axle/tree/main/services/control-api" \
      org.opencontainers.image.licenses="Apache-2.0"
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY services/control-api/package.json services/control-api/openapi.yaml services/control-api/operator-contract.json ./
COPY services/control-api/src ./src
COPY services/control-api/templates ./templates
# repo platform in docs_read serves only this shipped docs/skills tree.
COPY docs/skills ./docs/skills
COPY kit/hub-admin-assistant /kit/hub-admin-assistant
COPY docs/maintainers/agents /kit/maintainers/agents
COPY docs/maintainers/roles.md /kit/maintainers/roles.md
COPY docs/maintainers/spoke /kit/maintainers/spoke
COPY docs/maintainers/internal-maintainers.md /kit/maintainers/internal-maintainers.md
COPY docs/maintainers/external-maintainers.md /kit/maintainers/external-maintainers.md
COPY docs/maintainers/engineering-guardrails.md /kit/maintainers/engineering-guardrails.md
COPY docs/maintainers/release-and-adoption.md /kit/maintainers/release-and-adoption.md
COPY docs/maintainers/testbed-mcp-verification.md /kit/maintainers/testbed-mcp-verification.md
RUN chown -R root:root /app /kit && chmod -R a-w /app /kit
USER 1000:1000
ENV NODE_ENV=production PORT=8080 HOME=/tmp AXLE_KIT_DIR=/kit/hub-admin-assistant AXLE_AGENT_PROFILES_DIR=/kit/maintainers/agents AXLE_ROLES_FILE=/kit/maintainers/roles.md AXLE_MAINTAINER_DOCS_DIR=/kit/maintainers
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "src/server.js"]
