# Static Apache-2.0 draw.io editor (PageForge 2.0 D03, D16).
# Built strictly from the official digest-verified jgraph/drawio release draw.war.
# Zero files copied from GPL-3.0 jgraph/docker-drawio.
ARG ALPINE_IMAGE=alpine:3.22@sha256:5291449c3df73caf6ed85e649dec1b9e818b39a5d8c871e97afc13e9cd5e8fa8
FROM ${ALPINE_IMAGE} AS fetch
ARG DRAWIO_VERSION=v33.0.2
ARG DRAWIO_WAR_SHA256=dc0f260e0b5552407a9f41713947e3c0a900b1b4af8c7a657b4e978c062a959c
RUN apk add --no-cache curl unzip ca-certificates
WORKDIR /build
RUN curl -fsSL "https://github.com/jgraph/drawio/releases/download/${DRAWIO_VERSION}/draw.war" -o draw.war \
 && echo "${DRAWIO_WAR_SHA256}  draw.war" | sha256sum -c - \
 && mkdir -p /web \
 && unzip -q draw.war -d /web \
 && rm -rf /web/WEB-INF /web/META-INF \
           /web/export3.html /web/onedrive3.html /web/teams.html \
           /web/monday-app-association.json /web/vsdxImporter.html \
           /web/service-worker.js /web/service-worker.js.map \
           /web/workbox-*.js /web/workbox-*.js.map \
           /web/connect \
 && rm -f draw.war

FROM ${ALPINE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="axle-drawio-editor" \
      org.opencontainers.image.description="Static Apache-2.0 draw.io editor for PageForge 2.0 (separate cookie-free origin)" \
      org.opencontainers.image.source="https://github.com/brightwire-ai/axle/tree/main/services/drawio-editor" \
      org.opencontainers.image.licenses="Apache-2.0"
RUN apk add --no-cache nginx \
 && adduser -D -u 1000 -g '' drawio \
 && rm -rf /var/www/localhost/htdocs/* /etc/nginx/http.d/*
COPY --from=fetch /web /var/www/drawio
COPY PreConfig.js /var/www/drawio/js/PreConfig.js
COPY NOTICE /var/www/drawio/NOTICE
COPY nginx.conf.template /etc/nginx/drawio.conf.template
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod 0555 /usr/local/bin/entrypoint.sh \
 && chmod -R a+rX,a-w /var/www/drawio /etc/nginx/drawio.conf.template
USER 1000:1000
ENV PORT=8080 DRAWIO_FRAME_ANCESTORS="'none'"
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
