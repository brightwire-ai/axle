# mail-inbound: Mailgun receiving-route webhook receiver for the spoke email
# channel. Multi-stage: compile and test in the builder, ship dist/ plus
# production node_modules on a slim Node runtime. Non-root, works with
# readOnlyRootFilesystem (request bodies are capped; file parts that arrive
# before the signature fields stay in a bounded memory buffer, and attachments
# spill to the /tmp emptyDir only after the webhook signature is checked).
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
RUN npm run build && npm test && npm prune --omit=dev --no-audit --no-fund

FROM ${NODE_IMAGE}
LABEL org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN rm -rf /app/dist/test
USER 1000:1000
EXPOSE 8080
CMD ["node", "dist/server.js"]
