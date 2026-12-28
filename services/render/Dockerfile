# Axle render-api (fleet-rendering PRD): Mermaid -> SVG/PNG with geometry checks, and the HTML -> PDF front
# for the Gotenberg container next to it in the pod. Node 24 LTS, Debian's security-updated chromium driven by
# puppeteer, fonts baked in (no font is ever fetched at render time), non-root, read-only root filesystem.
# No tenant material, no credentials: the only configuration is the Control API's public JWT key.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
ENV NPM_CONFIG_CACHE=/tmp/npm-cache NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false \
    PUPPETEER_SKIP_DOWNLOAD=true
COPY package.json package-lock.json ./
# Read-only here, so the runtime stage needs no chown/chmod layer over the whole tree.
RUN npm ci --omit=dev --ignore-scripts && rm -rf /tmp/npm-cache && chmod -R a-w node_modules

FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="axle-render" \
      org.opencontainers.image.description="Axle hub render-api: Mermaid and HTML-to-PDF rendering (fleet-rendering PRD)" \
      org.opencontainers.image.source="https://github.com/brightwire-ai/axle/tree/main/services/render" \
      org.opencontainers.image.licenses="Apache-2.0"
# chromium: Mermaid layout and rasterising. Fonts: the closed brand set in src/validate.js (Inter, Open Sans,
# Noto, Liberation, DejaVu). poppler-utils: pdfinfo/pdftoppm page previews of Gotenberg's PDFs. tini: PID 1
# reaps Chromium's children.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      chromium ca-certificates tini poppler-utils fontconfig \
      fonts-inter fonts-open-sans fonts-noto-core fonts-liberation2 fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/* \
 && fc-cache -f \
 && chromium --version
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
RUN chmod -R a-w /app/src /app/package.json
USER 1000:1000
# Read-only root: the only writable paths at runtime are /tmp (browser profile, preview scratch) and /dev/shm,
# both emptyDirs in the pod.
ENV NODE_ENV=production PORT=8080 HOME=/tmp XDG_CONFIG_HOME=/tmp/.config XDG_CACHE_HOME=/tmp/.cache \
    CHROMIUM_PATH=/usr/bin/chromium PUPPETEER_SKIP_DOWNLOAD=true
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "src/main.js"]
