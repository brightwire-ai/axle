# site-builder: Astro kit (platform package) + build.js. Renders a tenant's published site/ overlay
# into a static site and writes it to the tenant bucket (Workload Identity). Non-root, read-only root
# compatible: the build runs in /work (emptyDir); the kit under /app is immutable. Node 24, digest-pinned.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6

FROM ${NODE_IMAGE} AS deps
WORKDIR /app/kit
COPY kit/package.json kit/package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM ${NODE_IMAGE} AS test
WORKDIR /app
COPY --from=deps /app/kit/node_modules /app/kit/node_modules
COPY kit ./kit
COPY build.js mdx-check.js ./
COPY test ./test
# The runtime image ships /app read-only and runs as uid 1000: reproduce that here (root ignores mode bits) so the
# unit tests and the sample prod + dev builds through build.js (local mode) exercise the real permission model.
RUN chown -R root:root /app && chmod -R a-w /app && mkdir -p /tmp/w && chown 1000:1000 /tmp/w
USER 1000:1000
RUN KIT_DIR=/app/kit node --test test/*.test.js \
 && KIT_DIR=/app/kit WORK_DIR=/tmp/w SITE_LOCAL_SOURCE=/app/test/sample SITE_LOCAL_OUT=/tmp/out-prod SITE_URL=https://www.example.invalid NOINDEX=off SITE_TARGET=prod HOME=/tmp node build.js \
 && test -f /tmp/out-prod/index.html && test -f /tmp/out-prod/sitemap-index.xml && test -f /tmp/out-prod/rss.xml && test -f /tmp/out-prod/.email/issue-0001.html \
 && grep -q 'Sitemap: https://www.example.invalid/sitemap-index.xml' /tmp/out-prod/robots.txt \
 && grep -q '<link rel="canonical" href="https://www.example.invalid/">' /tmp/out-prod/index.html \
 && grep -q 'content="index, follow"' /tmp/out-prod/index.html \
 && test ! -d /tmp/out-prod/email && test ! -d /tmp/out-prod/blog/future \
 && grep -q 'class="callout"' /tmp/out-prod/landing/index.html && ! grep -q '/landing/' /tmp/out-prod/sitemap-0.xml \
 && KIT_DIR=/app/kit WORK_DIR=/tmp/w SITE_LOCAL_SOURCE=/app/test/sample SITE_LOCAL_OUT=/tmp/out-dev SITE_URL=https://site-dev.example.invalid NOINDEX=on SITE_TARGET=dev HOME=/tmp node build.js \
 && grep -q 'Disallow: /' /tmp/out-dev/robots.txt && grep -q 'content="noindex, nofollow"' /tmp/out-dev/index.html && test -f /tmp/out-dev/email/issue-0001/index.html \
 && touch /tmp/site-builder-tests-passed

FROM ${NODE_IMAGE}
LABEL org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV NODE_ENV=production HOME=/tmp WORK_DIR=/work KIT_DIR=/app/kit ASTRO_TELEMETRY_DISABLED=1
COPY --from=deps /app/kit/node_modules /app/kit/node_modules
# Make the runtime image depend on the test stage; BuildKit otherwise skips that unused stage.
COPY --from=test /tmp/site-builder-tests-passed /app/.tests-passed
COPY kit ./kit
COPY build.js mdx-check.js ./
# The sample overlay ships so the Cloud Build smoke step can run a real read-only prod build (SITE_LOCAL_SOURCE).
COPY test/sample ./sample
RUN rm -rf /app/kit/dist /app/kit/.astro && mkdir -p /work \
 && chown -R root:root /app && chmod -R a-w /app && chown 1000:1000 /work
USER 1000:1000
ENTRYPOINT ["node", "/app/build.js"]
