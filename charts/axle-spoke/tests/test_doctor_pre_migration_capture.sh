#!/usr/bin/env bash
# Doctor projected-include patch unit tests, plus the real capture path when a
# patched OpenClaw binary is available. Chart CI has Node but not the gateway
# image; the real doctor run is required in the gateway-image smoke.
source "$(dirname "$0")/lib.sh"

PATCH_DIR="${REPO_DIR}/services/gateway-image/patches/doctor-capture-projected-include"

if ! command -v node >/dev/null 2>&1; then
  echo "SKIP: node not installed (needed for doctor-capture-projected-include tests)"
  exit 0
fi

node --test "${PATCH_DIR}/projected-include.test.mjs" || fail "projected-include unit tests failed"

if [ -n "${OPENCLAW_DIST:-}" ]; then
  OPENCLAW_DIST="${OPENCLAW_DIST}" node --test "${PATCH_DIR}/projected-include.test.mjs" \
    || fail "projected-include dist tests failed"
fi

if [ -n "${OPENCLAW_BIN:-}" ] || command -v openclaw >/dev/null 2>&1; then
  node --test "${PATCH_DIR}/real-doctor-capture.test.mjs" \
    || fail "real doctor capture path tests failed"
else
  echo "SKIP: patched openclaw binary not available for real capture path"
fi

pass
