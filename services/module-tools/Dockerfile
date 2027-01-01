# module-tools: the image every Axle module runs its lifecycle hooks with
# (PreSync backup, restore, PostSync verify). pg_dump/psql for the module's
# Postgres database, curl + jq for the identity token (GKE metadata server or
# Entra), object storage (Cloud Storage JSON API or Blob REST) and HTTP health
# checks, bash for the hook scripts shipped in the module package. The shared
# shell helpers ship under /usr/local/lib/axle: identity-token.sh (plan unit A2)
# and axle-objects.sh (plan unit A3), byte-identical to tools/identity and
# tools/objects (the module packages also carry their own copies next to the
# hook scripts). Non-root, no package manager cache, read-only root at runtime.
ARG ALPINE_IMAGE=alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
FROM ${ALPINE_IMAGE}
LABEL org.opencontainers.image.licenses="Apache-2.0"
RUN apk add --no-cache bash curl jq ca-certificates coreutils gzip postgresql16-client mariadb-client mariadb-connector-c \
 && adduser -D -u 1000 -g 1000 axle \
 && mkdir -p /work && chown 1000:1000 /work
COPY identity-token.sh axle-objects.sh /usr/local/lib/axle/
USER 1000:1000
WORKDIR /work
ENV HOME=/tmp
ENTRYPOINT ["/bin/bash"]
