#!/usr/bin/env bash
# Fresh gateway pod boot (axle, chart after the #1566 boot stamp). The sidecar is a native init
# container so it starts after compose-config and before the gateway. The pack-crons postStart
# returns before its health wait: kubelet does not start the next container until postStart
# returns, and that wait used to hold the sidecar until the gateway had already given up and
# started OpenClaw. A stamp that is still pending fails the gateway command before exec.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
work=$(mktemp -d)
img=registry.example.com/axle/browser@sha256:1111111111111111111111111111111111111111111111111111111111111111

render > "$out"
python3 - "$out" "$work/boot.sh" "$work/hook.sh" <<'PY' || fail "default boot order"
import sys, yaml
out, boot, hook = sys.argv[1:]
dep = next(d for d in yaml.safe_load_all(open(out)) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
inits = spec["initContainers"]
names = [c["name"] for c in inits]
assert names == ["unpack-pack", "verify-pack", "compose-config", "agent-db-migrate", "sidecar"], names
for c in inits[:-1]:
    assert "restartPolicy" not in c, c["name"]
side = inits[-1]
assert side["restartPolicy"] == "Always", side.get("restartPolicy")
assert "postStart" not in side.get("lifecycle", {}), "sidecar must not carry a blocking postStart"
apps = [c["name"] for c in spec["containers"]]
assert apps[0] == "gateway" and "sidecar" not in apps, apps
gw = spec["containers"][0]
assert gw["command"] == ["/bin/sh", "-ec"]
script = gw["args"][0]
assert "exec /usr/bin/tini -s -- openclaw gateway" in script
# Fail closed: the timeout path exits before exec. "starting" was the old proceed-anyway log.
assert "refusing to start" in script and "starting" not in script
pre, _, post = script.partition("exec /usr/bin/tini -s -- openclaw gateway")
assert "exit 1" in pre and "exit 1" not in post, "exit 1 must be the timeout path, before exec"
open(boot, "w").write(script.replace(
    "stamp=/axle/boot-sync/sidecar", "stamp=${BOOT_STAMP_FILE:?}").replace(
    "exec /usr/bin/tini -s -- openclaw gateway", "echo EXEC_GATEWAY"))
h = gw["lifecycle"]["postStart"]["exec"]["command"][-1]
parent, _, tail = h.rpartition(") </dev/null >/dev/null 2>&1 &")
assert tail.strip() == "exit 0", tail
assert "until health_ok" in parent and "until health_ok" not in tail
open(hook, "w").write(h.replace("/tmp/pack-crons.log", hook + ".log").replace("/tmp/memory-reindex.log", hook + ".reindex.log"))
print("default order ok", apps)
PY

sh -n "$work/boot.sh" || fail "gateway boot command is not valid sh"
sh -n "$work/hook.sh" || fail "postStart hook is not valid sh"

stamp="$work/stamp"
printf 'pending\n' > "$stamp"
set +e
out_pending=$(AXLE_BOOT_STAMP_WAIT_SECONDS=1 BOOT_STAMP_FILE="$stamp" sh "$work/boot.sh" 2>"$work/pending.err")
rc=$?
set -e
[ "$rc" = 1 ] || fail "pending stamp must exit 1 before OpenClaw, got $rc ($out_pending)"
[ -z "$out_pending" ] || fail "pending stamp must not exec the gateway: $out_pending"
grep -q 'refusing to start' "$work/pending.err" || fail "pending stamp must log the refusal: $(cat "$work/pending.err")"

printf 'ready\n' > "$stamp"
ready=$(AXLE_BOOT_STAMP_WAIT_SECONDS=1 BOOT_STAMP_FILE="$stamp" sh "$work/boot.sh" 2>"$work/ready.err")
[ "$ready" = "EXEC_GATEWAY" ] || fail "ready stamp must exec the gateway, got ${ready:-<empty>} ($(cat "$work/ready.err"))"

# The hook process returns while healthz is still down. A foreground 180s wait would blow this timeout.
mkdir -p "$work/bin"
cat > "$work/bin/node" <<'SH'
#!/bin/sh
exit 1
SH
cat > "$work/bin/openclaw" <<'SH'
#!/bin/sh
exit 0
SH
chmod +x "$work/bin/node" "$work/bin/openclaw"
set +e
PATH="$work/bin:$PATH" PACK_CRONS_HEALTH_INTERVAL=5 PACK_CRONS_HEALTH_TRIES=60 PACK_CRONS_HEALTH_LIMIT=160 \
  timeout 3 sh "$work/hook.sh"
rc=$?
set -e
# The converge keeps running after the hook returns. Stop it so the suite does not leave the wait behind.
pkill -f "$work/hook.sh" >/dev/null 2>&1 || true
[ "$rc" = 0 ] || fail "postStart must return before the health wait (exit $rc)"

# Siblings that used to wait on the gateway hook: browser and mempalace-hub start after the gateway
# container, and the sidecar is still the native init ahead of all of them.
cat > "$work/browser.yaml" <<YAML
tenant: {hostname: example.test}
egress:
  allowlist:
    - class: microsoft-teams
      hosts: [.botframework.com]
YAML
render -f "$work/browser.yaml" --set egress.proxy.enabled=true --set images.browser="$img" \
  --set gateway.memory.mempalace.transport=http > "$out"
python3 - "$out" <<'PY' || fail "sibling order"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
inits = [c["name"] for c in spec["initContainers"]]
apps = [c["name"] for c in spec["containers"]]
assert inits[-1] == "sidecar" and spec["initContainers"][-1]["restartPolicy"] == "Always"
assert "compose-config" in inits and inits.index("compose-config") < inits.index("sidecar")
assert apps[:3] == ["gateway", "browser", "mempalace-hub"], apps
assert "sidecar" not in apps
gw = spec["containers"][0]
hook = gw["lifecycle"]["postStart"]["exec"]["command"][-1]
_, _, tail = hook.rpartition(") </dev/null >/dev/null 2>&1 &")
assert tail.strip() == "exit 0" and "until health_ok" not in tail
for c in spec["containers"][1:]:
    assert "postStart" not in c.get("lifecycle", {}), c["name"]
print("sibling order ok", apps)
PY

render --set sidecar.enabled=false > "$out"
python3 - "$out" <<'PY' || fail "sidecar disabled keeps the image entrypoint"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
assert not any(c["name"] == "sidecar" for c in spec.get("initContainers", []) + spec["containers"])
gw = next(c for c in spec["containers"] if c["name"] == "gateway")
assert gw.get("args") == ["gateway"] and "command" not in gw, gw.get("command")
assert not any(v["name"] == "boot-sync" for v in spec["volumes"])
print("sidecar disabled ok")
PY

rm -rf "$work" "$out"
pass
