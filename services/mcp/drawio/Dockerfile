# Offline, egress-denied draw.io MCP server (PageForge 2.0 D04).
# Uses Apache-2.0 @drawio/mcp@1.15.2 (bundled vendor/libavoid + references).
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tools.yaml ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
RUN npm run build && npm test && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${NODE_IMAGE}
LABEL org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.title="axle-mcp-drawio"
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    DRAWIO_ICON_SERVICE_URL=off \
    LIBAVOID_PATH=/app/node_modules/@drawio/mcp/vendor/libavoid/libavoid.wasm
COPY --from=build /app/package.json /app/tools.yaml ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN rm -rf /app/dist/test && chmod -R a-w /app/dist /app/node_modules /app/package.json /app/tools.yaml
USER 1000:1000
EXPOSE 8080
CMD ["node", "dist/server.js"]
