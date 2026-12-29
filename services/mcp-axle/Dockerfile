# Read-only operator MCP edge. Node 24 LTS, non-root, read-only root filesystem.
# Copies the Control API operator contract (edge.js imports it by relative path).
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="axle-mcp-axle" \
      org.opencontainers.image.description="Axle read-only operator MCP edge (OP04)" \
      org.opencontainers.image.source="https://github.com/brightwire-ai/axle/tree/main/services/mcp-axle" \
      org.opencontainers.image.licenses="Apache-2.0"
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# Layout mirrors the repo so ../../control-api/... resolves from src/edge.js.
COPY services/mcp-axle/package.json ./services/mcp-axle/package.json
COPY services/mcp-axle/src ./services/mcp-axle/src
COPY services/control-api/operator-contract.json ./services/control-api/operator-contract.json
COPY services/control-api/src/operator-contract.js ./services/control-api/src/operator-contract.js
COPY services/control-api/src/hub-planka-contract.js ./services/control-api/src/hub-planka-contract.js
COPY services/control-api/src/review-list-compat.js ./services/control-api/src/review-list-compat.js
COPY services/control-api/src/approval-tiers.js ./services/control-api/src/approval-tiers.js
COPY services/control-api/src/hub-mattermost-contract.js ./services/control-api/src/hub-mattermost-contract.js
COPY services/control-api/src/hub-chat-contract.js ./services/control-api/src/hub-chat-contract.js
COPY services/control-api/src/mention-queue-contract.js ./services/control-api/src/mention-queue-contract.js
COPY services/control-api/src/hub-runners-contract.js ./services/control-api/src/hub-runners-contract.js
COPY services/control-api/src/hub-repos-contract.js ./services/control-api/src/hub-repos-contract.js
COPY services/control-api/src/hub-workflows-contract.js ./services/control-api/src/hub-workflows-contract.js
COPY services/control-api/src/assistant-session-contract.js ./services/control-api/src/assistant-session-contract.js
COPY services/control-api/src/shipped-skills-path.js ./services/control-api/src/shipped-skills-path.js
COPY services/control-api/src/coding-agent-contract.js ./services/control-api/src/coding-agent-contract.js
COPY services/control-api/src/plans-contract.js ./services/control-api/src/plans-contract.js
COPY services/control-api/src/maintainer-handoff-contract.js ./services/control-api/src/maintainer-handoff-contract.js
COPY services/control-api/src/testbed-lease-contract.js ./services/control-api/src/testbed-lease-contract.js
COPY services/control-api/src/globs.js ./services/control-api/src/globs.js
COPY services/control-api/src/hub-memory-contract.js ./services/control-api/src/hub-memory-contract.js
COPY services/control-api/src/spoke-issue-contract.js ./services/control-api/src/spoke-issue-contract.js
COPY services/control-api/src/firecrawl-contract.js ./services/control-api/src/firecrawl-contract.js
COPY services/control-api/src/foundry-config.js ./services/control-api/src/foundry-config.js
COPY services/control-api/src/close-reasons.js ./services/control-api/src/close-reasons.js
COPY services/control-api/src/scopes.js ./services/control-api/src/scopes.js
COPY services/control-api/src/site-roles.js ./services/control-api/src/site-roles.js
RUN chown -R root:root /app && chmod -R a-w /app
USER 1000:1000
ENV NODE_ENV=production PORT=8080 HOME=/tmp
WORKDIR /app/services/mcp-axle
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "src/main.js"]
