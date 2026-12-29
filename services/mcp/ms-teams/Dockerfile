# mcp-ms-teams MCP server package. Multi-stage: compile and test in the builder,
# ship dist/ plus production node_modules on a slim Node runtime. Non-root,
# works with readOnlyRootFilesystem (nothing is written at runtime).
# The build context is services/mcp (build.yaml) so the document text extractor
# is reused from mcp-sharepoint: src/attachment.ts imports
# ../../sharepoint/src/document.js, the same code sharepoint_get_doc runs, so no
# second parser is ever vendored into this package. The repo layout is mirrored
# (/app/ms-teams, /app/sharepoint), so tsc's rootDir .. emits
# dist/ms-teams/src/... next to dist/sharepoint/src/....
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

FROM ${NODE_IMAGE} AS build
WORKDIR /app/ms-teams
COPY ms-teams/package.json ms-teams/package-lock.json ms-teams/tsconfig.json ms-teams/tools.yaml ./
RUN npm ci --no-audit --no-fund
COPY ms-teams/src ./src
COPY sharepoint/package.json /app/sharepoint/package.json
COPY sharepoint/src /app/sharepoint/src
RUN npm run build && npm test && npm prune --omit=dev --no-audit --no-fund

FROM ${NODE_IMAGE}
LABEL org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app/ms-teams
ENV NODE_ENV=production PORT=8080
COPY --from=build /app/ms-teams/package.json /app/ms-teams/tools.yaml ./
COPY --from=build /app/ms-teams/node_modules ./node_modules
COPY --from=build /app/ms-teams/dist ./dist
RUN rm -rf /app/ms-teams/dist/ms-teams/src/test
USER 1000:1000
EXPOSE 8080
CMD ["node", "dist/ms-teams/src/server.js"]
