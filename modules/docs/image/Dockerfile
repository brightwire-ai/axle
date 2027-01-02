# docs-builder: Docusaurus scaffold + build.js. Renders a tenant's published documents
# into a static site and writes it to the tenant docs bucket (Workload Identity). Non-root,
# read-only root compatible: the build runs in /work (emptyDir) and webpack's cache in
# /app/site/node_modules/.cache (emptyDir mount). Digest-pinned base.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

FROM ${NODE_IMAGE} AS deps
WORKDIR /app/site
COPY site/package.json site/package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM ${NODE_IMAGE} AS test
WORKDIR /app
COPY --from=deps /app/site/node_modules /app/site/node_modules
COPY site ./site
COPY build.js mdx-check.js ./
COPY test ./test
# Unit tests, then one static build that carries the search fixtures and the
# freshness fixtures together. The search homepage is copied first. The
# freshness writer adds dated wiki pages and does not replace that index.md.
# search-build.sh builds the tree and checks phrase search; the freshness
# assert reads the same output.
RUN node --test test/*.test.js \
 && rm -rf site/docs site/.docusaurus \
 && mkdir -p /tmp/w site/docs/wiki \
 && cp test/fixtures/search/index.md site/docs/index.md \
 && cp test/fixtures/search/pricing.md site/docs/wiki/pricing.md \
 && node test/write-freshness-fixtures.js site/docs /tmp/w/expected.json \
 && test/search-build.sh /tmp/w/build \
 && node test/assert-freshness-html.js /tmp/w/build /tmp/w/expected.json

FROM ${NODE_IMAGE}
LABEL org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV NODE_ENV=production HOME=/tmp WORK_DIR=/work SITE_DIR=/app/site
COPY --from=deps /app/site/node_modules /app/site/node_modules
COPY site ./site
COPY build.js mdx-check.js ./
RUN rm -rf /app/site/docs /app/site/node_modules/.cache && mkdir -p /app/site/node_modules/.cache /work \
 && chown -R root:root /app && chmod -R a-w /app && chown 1000:1000 /app/site/node_modules/.cache /work
USER 1000:1000
ENTRYPOINT ["node", "/app/build.js"]
