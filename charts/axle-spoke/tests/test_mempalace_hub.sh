#!/usr/bin/env bash
# gateway.memory.mempalace.transport (PRD decision D14): stdio stays the default (one mempalace-mcp child per
# session, which holds the palace's writer lease for its life); http renders one `mempalace serve` hub container
# in the gateway pod and turns mcp.servers.mempalace into a streamable-http client with the hub's bearer, so
# every seat can write. The legacy server stays a read-only stdio child on both transports, and toolFilter is
# honoured on both.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
cat > "$tmp/v.yaml" <<YAML
tenant: {hostname: example.test}
YAML

check() { # <rendered> <stdio|http> [legacy] [filtered]
  python3 - "$@" <<'PY'
import sys, json, yaml
path, want = sys.argv[1], sys.argv[2]
flags = set(sys.argv[3:])
state = "/home/node/.openclaw"
docs = [d for d in yaml.safe_load_all(open(path)) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
cfg = json.loads(by[("ConfigMap", "openclaw-base")]["data"]["openclaw.json"])
mp = cfg["mcp"]["servers"]["mempalace"]
pod = by[("Deployment", "gateway")]["spec"]["template"]["spec"]
names = [c["name"] for c in pod["containers"]]
gw = next(c for c in pod["containers"] if c["name"] == "gateway")
gwenv = {e["name"]: e for e in gw["env"]}
sc = next(c for c in pod["containers"] + pod.get("initContainers", []) if c["name"] == "sidecar")
scenv = {e["name"]: e for e in sc["env"]}
mpkeys = ("MEMPALACE_TRANSPORT", "MEMPALACE_HUB_URL", "MEMPALACE_HUB_TOKEN", "MEMPALACE_LABELS_PATH")
synced = [d["secretKey"] for d in by[("ExternalSecret", "gateway-tokens")]["spec"]["data"]]

# The legacy palace is a read-only stdio child on both transports: it is a second palace with no writer.
if "legacy" in flags:
    lg = cfg["mcp"]["servers"]["mempalace-legacy"]
    assert lg["command"] == "/opt/mempalace/bin/mempalace-mcp", lg
    assert lg["args"] == ["--palace", f"{state}/mempalace/palace-legacy", "--read-only"], lg
    assert lg["env"]["HOME"] == f"{state}/mempalace", lg["env"]
else:
    assert "mempalace-legacy" not in cfg["mcp"]["servers"], "legacy server renders only when enabled"

if want == "stdio":
    assert mp["command"] == "/opt/mempalace/bin/mempalace-mcp" and "url" not in mp, mp
    assert mp["args"] == ["--palace", f"{state}/mempalace/palace"], mp
    assert "mempalace-hub" not in names, names
    assert "MEMPALACE_HUB_TOKEN" not in gwenv, "no hub, no bearer in the gateway container"
    assert "MEMPALACE_HUB_TOKEN" not in synced, "no hub, nothing to sync"
    # The sidecar's hub memory reader (MP09.3) stays unconfigured: it answers 503 `palace hub not enabled`.
    assert not [k for k in mpkeys if k in scenv], f"stdio: no reader env on the sidecar, got {sorted(scenv)}"
else:
    # One hub, and no stdio child for the live palace: the client is the hub's.
    assert "command" not in mp and "args" not in mp, f"http: no stdio child for the live palace, got {mp}"
    assert mp["url"] == "http://127.0.0.1:8097/mcp", mp
    assert mp["transport"] == "streamable-http", mp
    assert mp["headers"] == {"Authorization": "Bearer ${MEMPALACE_HUB_TOKEN}"}, mp
    assert mp["requestTimeoutMs"] == 180000 and mp["connectionTimeoutMs"] == 120000, mp
    assert names.count("mempalace-hub") == 1, f"exactly one writer per palace, got {names}"
    c = next(c for c in pod["containers"] if c["name"] == "mempalace-hub")
    assert c["image"] == gw["image"], "the hub runs the gateway image (MemPalace is baked in it)"
    argv = c["command"] + c["args"]
    # 3.11.0 CLI shape: --palace must follow `serve`. The serve subparser declares its own --palace with
    # default None, which overwrites a global `mempalace --palace X serve` (argparse), and the server then
    # opens <MEMPALACE_CONFIG_DIR>/palace: the MP09 canary served an empty palace that way (2026-11-16).
    # tini is PID 1 so SIGTERM reaches the server.
    assert argv == ["/usr/bin/tini", "-s", "--", "/opt/mempalace/bin/mempalace",
                    "serve", "--palace", f"{state}/mempalace/palace",
                    "--host", "127.0.0.1", "--port", "8097"], argv
    assert argv.index("--palace") > argv.index("serve"), "--palace before serve is dropped by 3.11.0"
    assert not any("TOKEN" in str(a) or "Bearer" in str(a) for a in argv), "no token on argv"
    assert "--token" not in argv, "the bearer stays in the environment, not on argv"
    env = {e["name"]: e for e in c["env"]}
    # MEMPALACE_MCP_HTTP_TOKEN is the only name 3.11.0's `serve` reads for its HTTP bearer.
    assert env["MEMPALACE_MCP_HTTP_TOKEN"]["valueFrom"]["secretKeyRef"] == {
        "name": "gateway-tokens", "key": "MEMPALACE_HUB_TOKEN"}, env["MEMPALACE_MCP_HTTP_TOKEN"]
    # Same env contract as the stdio child, so the server and the CLI agree on palace and embedder.
    assert env["HOME"]["value"] == f"{state}/mempalace", env["HOME"]
    assert env["MEMPALACE_CONFIG_DIR"]["value"] == f"{state}/mempalace/config", env["MEMPALACE_CONFIG_DIR"]
    # Backstop: the config's palace_path reads MEMPALACE_PALACE_PATH before falling back to <config>/palace.
    assert env["MEMPALACE_PALACE_PATH"]["value"] == f"{state}/mempalace/palace", env.get("MEMPALACE_PALACE_PATH")
    assert env["TMPDIR"]["value"] == "/tmp" and env["HF_HUB_OFFLINE"]["value"] == "1", env
    assert env["ANONYMIZED_TELEMETRY"]["value"] == "False", env
    # The always-on writer must outlive a quiet night: upstream's watchdog exits an idle server after 8h.
    assert env["MEMPALACE_MCP_IDLE_HOURS"]["value"] == "0", env
    mounts = {m["mountPath"]: m for m in c["volumeMounts"]}
    assert mounts[f"{state}/mempalace"]["subPath"] == "mempalace", mounts
    assert mounts["/home/node/.cache"]["name"] == "home-cache", mounts
    assert "/tmp" in mounts, mounts
    assert c["securityContext"]["readOnlyRootFilesystem"] is True and c["securityContext"]["runAsNonRoot"] is True
    for probe in ("startupProbe", "livenessProbe"):
        cmd = c[probe]["exec"]["command"]
        assert cmd[:2] == ["bash", "-c"] and "/dev/tcp/127.0.0.1/8097" in cmd[2], f"{probe}: TCP check, got {cmd}"
        assert c[probe]["timeoutSeconds"] >= 5, f"{probe} timeout too short for a throttled container"
    assert c["resources"]["limits"] == {"cpu": "500m", "memory": "768Mi"}, c["resources"]
    assert c["resources"]["requests"] == {"cpu": "50m", "memory": "256Mi"}, c["resources"]
    assert "lifecycle" in c, "the hub holds while the gateway drains a turn (helperPreStop)"
    # The gateway substitutes the bearer into the client's header, so it needs the key too.
    assert gwenv["MEMPALACE_HUB_TOKEN"]["valueFrom"]["secretKeyRef"]["name"] == "gateway-tokens"
    assert "MEMPALACE_HUB_TOKEN" in synced, "the hub token is synced into gateway-tokens"
    # The sidecar's hub memory reader (MP09.3, services/sidecar/src/config.js): transport, the hub's loopback
    # URL (the same one the gateway client uses) and its bearer from the same secret key, never a literal.
    assert scenv["MEMPALACE_TRANSPORT"]["value"] == "http", scenv["MEMPALACE_TRANSPORT"]
    assert scenv["MEMPALACE_HUB_URL"]["value"] == mp["url"], scenv["MEMPALACE_HUB_URL"]
    assert scenv["MEMPALACE_HUB_TOKEN"]["valueFrom"]["secretKeyRef"] == {
        "name": "gateway-tokens", "key": "MEMPALACE_HUB_TOKEN"}, scenv["MEMPALACE_HUB_TOKEN"]
    assert "value" not in scenv["MEMPALACE_HUB_TOKEN"], "the bearer is never inline"
    assert scenv["MEMPALACE_LABELS_PATH"]["value"] == "/state/mempalace/labels.sqlite3", scenv["MEMPALACE_LABELS_PATH"]

if "filtered" in flags:
    assert mp["toolFilter"] == {"include": ["mempalace_search", "mempalace_add_drawer"]}, mp
else:
    assert "toolFilter" not in mp, "empty toolFilter stays out of the config (every mempalace_* tool)"
PY
}

# Default: stdio, no legacy palace, no tool filter.
render -f "$tmp/v.yaml" > "$tmp/a.yaml"
check "$tmp/a.yaml" stdio
assert_not_grep "mempalace-hub" "$tmp/a.yaml" "stdio render"

# http: one hub container, the streamable-http client, no stdio child for the live palace.
render -f "$tmp/v.yaml" --set gateway.memory.mempalace.transport=http > "$tmp/b.yaml"
check "$tmp/b.yaml" http

# Legacy palace plus a tool filter, on both transports: the legacy server is unchanged, the filter is honoured.
filter='--set gateway.memory.mempalace.legacy.enabled=true
--set gateway.memory.mempalace.toolFilter[0]=mempalace_search
--set gateway.memory.mempalace.toolFilter[1]=mempalace_add_drawer'
# shellcheck disable=SC2086
render -f "$tmp/v.yaml" $filter > "$tmp/c.yaml"
check "$tmp/c.yaml" stdio legacy filtered
# shellcheck disable=SC2086
render -f "$tmp/v.yaml" --set gateway.memory.mempalace.transport=http $filter > "$tmp/d.yaml"
check "$tmp/d.yaml" http legacy filtered

# mempalace off: neither server nor hub, whatever the transport says.
render -f "$tmp/v.yaml" --set gateway.memory.mempalace.enabled=false --set gateway.memory.mempalace.transport=http > "$tmp/e.yaml"
assert_not_grep "mempalace-hub" "$tmp/e.yaml" "mempalace disabled"
extract_base_config "$tmp/e.yaml" "$tmp/e.json"
python3 -c 'import json,sys; s=json.load(open(sys.argv[1]))["mcp"]["servers"]; assert not [k for k in s if k.startswith("mempalace")], s' "$tmp/e.json"
# Hub mode's explicit tenant token mapping must suppress the automatically appended platform key.
render -f "$tmp/v.yaml" --set hub.enabled=true --set gateway.memory.mempalace.transport=http   --set-json 'secrets.extra=[{"key":"MEMPALACE_HUB_TOKEN","name":"tenant--hub--MEMPALACE_HUB_TOKEN"}]' > "$tmp/hub.yaml"
python3 - "$tmp/hub.yaml" <<'PYTEST'
import sys, yaml
secrets = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "ExternalSecret"]
entries = [e for d in secrets for e in d["spec"]["data"] if e["secretKey"] == "MEMPALACE_HUB_TOKEN"]
assert len(entries) == 1, entries
assert entries[0]["remoteRef"]["key"] == "tenant--hub--MEMPALACE_HUB_TOKEN", entries
PYTEST
pass
