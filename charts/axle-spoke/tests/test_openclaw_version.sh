#!/usr/bin/env bash
# Gateway observed OpenClaw runtime version vs chart declaration (brightwire-ai/axle#2583):
# - sidecar receives both AXLE_CHART_OPENCLAW_VERSION and legacy AXLE_OPENCLAW_VERSION from Chart.AppVersion
# - gateway startup wrapper clears any prior gateway-version.json before waiting on boot-sync,
#   reads package.json next to the openclaw binary right before exec, and writes atomic metadata
#   onto the pod-ephemeral boot-sync emptyDir (never PVC, never substituting chart AppVersion).
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
work=$(mktemp -d)
trap 'rm -rf "$work" "$out"' EXIT

# shellcheck disable=SC2119  # render chart defaults; helm overrides are written at the call
render > "$out"

# The chart declares the runtime the gateway image pins (brightwire-ai/axle#2886): Chart.yaml appVersion
# equals OPENCLAW_VERSION in services/gateway-image/build.yaml. A pull request that moves the pin sets both.
build_yaml="$(dirname "$0")/../../../services/gateway-image/build.yaml"
python3 - "$out" "$work/boot.sh" "$build_yaml" <<'PY' || fail "openclaw version chart contract"
import sys, yaml

pin = yaml.safe_load(open(sys.argv[3], encoding="utf-8"))["buildArgs"]["OPENCLAW_VERSION"]
assert isinstance(pin, str) and pin, pin

dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
cs = {c["name"]: c for c in spec["containers"] + spec.get("initContainers", [])}
sc_env = {e["name"]: e.get("value") for e in cs["sidecar"]["env"]}
assert sc_env["AXLE_OPENCLAW_VERSION"] == pin, (sc_env.get("AXLE_OPENCLAW_VERSION"), pin)
assert sc_env["AXLE_CHART_OPENCLAW_VERSION"] == pin, (sc_env.get("AXLE_CHART_OPENCLAW_VERSION"), pin)
assert sc_env["AXLE_BOOT_SYNC_DIR"] == "/axle/boot-sync", sc_env.get("AXLE_BOOT_SYNC_DIR")

gw = cs["gateway"]
assert gw["command"] == ["/bin/sh", "-ec"]
script = gw["args"][0]
assert "gateway-version.json" in script, "gateway boot script must write gateway-version.json on boot-sync emptyDir"
assert "exec /usr/bin/tini -s -- openclaw gateway" in script
open(sys.argv[2], "w", encoding="utf-8").write(
    script.replace("stamp=/axle/boot-sync/sidecar", "stamp=${BOOT_STAMP_FILE:?}")
          .replace("exec /usr/bin/tini -s -- openclaw gateway", "echo EXEC_GATEWAY")
)
print("chart render contract ok")
PY

sh -n "$work/boot.sh" || fail "gateway boot script is not valid sh"

# 1. Image-only pin change (gateway package 2026.10.36 newer than the chart's appVersion), read from package.json, not from the chart.
mkdir -p "$work/oc-new"
printf '{"name":"openclaw","version":"2026.10.36"}\n' > "$work/oc-new/package.json"
printf 'ready\n' > "$work/sidecar"
res=$(AXLE_BOOT_STAMP_WAIT_SECONDS=1 BOOT_STAMP_FILE="$work/sidecar" OPENCLAW_ROOT="$work/oc-new" AXLE_OPENCLAW_BIN="$work/nonexistent-bin" sh "$work/boot.sh")
[ "$res" = "EXEC_GATEWAY" ] || fail "expected EXEC_GATEWAY, got $res"
python3 - "$work/gateway-version.json" <<'PY' || fail "image-only pin stamp mismatch"
import json, sys
doc = json.load(open(sys.argv[1], encoding="utf-8"))
assert doc["version"] == "2026.10.36", doc
assert doc["source"] == "package.json", doc
assert isinstance(doc["pid"], int) and doc["pid"] > 0, doc
print("image-only pin stamp ok:", doc["version"])
PY

# 2. Rollback to older package (2026.9.5) replaces previous stamp cleanly.
mkdir -p "$work/oc-old"
printf '{"name":"openclaw","version":"2026.9.5"}\n' > "$work/oc-old/package.json"
res=$(AXLE_BOOT_STAMP_WAIT_SECONDS=1 BOOT_STAMP_FILE="$work/sidecar" OPENCLAW_ROOT="$work/oc-old" AXLE_OPENCLAW_BIN="$work/nonexistent-bin" sh "$work/boot.sh")
[ "$res" = "EXEC_GATEWAY" ] || fail "expected EXEC_GATEWAY on rollback, got $res"
python3 - "$work/gateway-version.json" <<'PY' || fail "rollback stamp mismatch"
import json, sys
doc = json.load(open(sys.argv[1], encoding="utf-8"))
assert doc["version"] == "2026.9.5", doc
print("rollback stamp ok:", doc["version"])
PY

# 3. Missing version source removes prior stale stamp and leaves gateway-version.json absent.
mkdir -p "$work/oc-missing"
res=$(AXLE_BOOT_STAMP_WAIT_SECONDS=1 BOOT_STAMP_FILE="$work/sidecar" OPENCLAW_ROOT="$work/oc-missing" AXLE_OPENCLAW_BIN="$work/nonexistent-bin" sh "$work/boot.sh")
[ "$res" = "EXEC_GATEWAY" ] || fail "expected EXEC_GATEWAY with missing package.json, got $res"
[ ! -e "$work/gateway-version.json" ] || fail "stale gateway-version.json must be removed when version source is missing"

# 4. Stale stamp is cleared immediately during pending boot-sync (even before timeout exit 1).
printf '{"version":"2026.9.5"}\n' > "$work/gateway-version.json"
printf 'pending\n' > "$work/sidecar"
set +e
AXLE_BOOT_STAMP_WAIT_SECONDS=1 BOOT_STAMP_FILE="$work/sidecar" OPENCLAW_ROOT="$work/oc-new" sh "$work/boot.sh" >/dev/null 2>&1
rc=$?
set -e
[ "$rc" = 1 ] || fail "pending boot stamp must still exit 1, got $rc"
[ ! -e "$work/gateway-version.json" ] || fail "stale gateway-version.json must be cleared during pending startup"

pass
