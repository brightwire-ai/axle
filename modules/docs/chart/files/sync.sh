#!/usr/bin/env bash
# Site sync for the docs module (module-tools image). Mirrors $SITE_BUCKET/$SITE_PREFIX
# into $SITE_ROOT/rel-<generation> and points $SITE_ROOT/current at it (atomic symlink swap;
# nginx serves /site/current). SITE_BUCKET is an object URL (az://<account>/<container> on Azure)
# or a GCS bucket name; storage goes through axle-objects.sh (plan unit A3) with the identity-token.sh
# token (Workload Identity on GKE, Entra Workload Identity on AKS), never printed. The generation is the
# GCS object generation or the Blob ETag.
#   sync.sh once   init container: wait for <prefix>.manifest.json (WAIT_FOR_MANIFEST_SECONDS), sync, exit
#   sync.sh loop   sidecar: re-sync whenever the manifest generation changes (SYNC_INTERVAL_SECONDS)
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/axle-objects.sh"
: "${SITE_BUCKET:?}" "${SITE_PREFIX:?}" "${SITE_ROOT:?}"
MODE="${1:-once}"
INTERVAL="${SYNC_INTERVAL_SECONDS:-60}"
WAIT="${WAIT_FOR_MANIFEST_SECONDS:-900}"
ROOT=$(axle_objects_join "$SITE_BUCKET" "")
ROOT=${ROOT%/}
log() { printf '[docs-sync] %s\n' "$*"; }

manifest_generation() { # prints the manifest object's generation (GCS) or ETag (Blob), or empty
  axle_objects stat "${ROOT}/${SITE_PREFIX}.manifest.json" || true
}

sync_tree() { # $1 generation
  local gen=$1 dest="${SITE_ROOT}/rel-${1}" n=0
  rm -rf "$dest.tmp"; mkdir -p "$dest.tmp"
  axle_objects list "${ROOT}/${SITE_PREFIX}" > /tmp/objects.txt
  while IFS= read -r obj; do
    [ -n "$obj" ] || continue
    rel=${obj#"$SITE_PREFIX"}
    case "$rel" in ""|*/) continue;; ../*|*/../*|/*) log "skip unsafe object name"; continue;; esac
    mkdir -p "$dest.tmp/$(dirname "$rel")"
    axle_objects get "${ROOT}/${obj}" "$dest.tmp/$rel"
    n=$((n+1))
  done < /tmp/objects.txt
  if [ ! -f "$dest.tmp/index.html" ]; then
    log "ERROR: synced tree has no index.html ($n objects); keeping the current site"
    # Structured event for hub telemetry / Mateo's rollup (documentation strategy F4).
    printf '%s\n' "{\"type\":\"docs.sync.refuse\",\"reason\":\"no-index-html\",\"objects\":${n}}"
    rm -rf "$dest.tmp"
    return 1
  fi
  mv "$dest.tmp" "$dest"
  ln -sfn "$dest" "${SITE_ROOT}/current.tmp" && mv -Tf "${SITE_ROOT}/current.tmp" "${SITE_ROOT}/current"
  echo "$gen" > "${SITE_ROOT}/.generation"
  for d in "${SITE_ROOT}"/rel-*; do [ "$d" = "$dest" ] || rm -rf "$d"; done
  log "serving generation $gen ($n files) from ${ROOT}/${SITE_PREFIX}"
}

current_generation() { cat "${SITE_ROOT}/.generation" 2>/dev/null || true; }

run_once() {
  local gen waited=0
  while :; do
    gen=$(manifest_generation)
    [ -n "$gen" ] && break
    [ "$waited" -lt "$WAIT" ] || { log "ERROR: no ${SITE_PREFIX}.manifest.json after ${WAIT}s (has the build hook run?)"; return 1; }
    [ "$waited" = 0 ] && log "waiting for ${ROOT}/${SITE_PREFIX}.manifest.json"
    sleep 10; waited=$((waited+10))
  done
  if [ "$gen" != "$(current_generation)" ]; then sync_tree "$gen"; fi
}

case "$MODE" in
  once) run_once ;;
  loop)
    while :; do
      run_once || log "sync failed; retrying in ${INTERVAL}s"
      sleep "$INTERVAL"
    done ;;
  *) log "usage: sync.sh once|loop"; exit 2 ;;
esac
