#!/usr/bin/env bash
# gateway.memory.rag.transport=http: rag-mcp runs as a loopback container in the gateway pod, the gateway's rag MCP
# client points at it (so the litellm-end-user plugin stamps the person), and scopeServer wires the SharePoint scope
# lookup through the sidecar proxy. stdio stays the default.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
img=registry.example.com/axle/rag-mcp@sha256:2222222222222222222222222222222222222222222222222222222222222222
cat > "$tmp/v.yaml" <<YAML
tenant: {hostname: example.test}
gateway: {memory: {rag: {enabled: true}}}
YAML

check() { # <rendered> <stdio|http> [scope]
  python3 - "$@" <<'PY'
import sys, json, yaml
path, want = sys.argv[1], sys.argv[2]
scope = sys.argv[3] if len(sys.argv) > 3 else ""
docs = [d for d in yaml.safe_load_all(open(path)) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
cfg = json.loads(by[("ConfigMap", "openclaw-base")]["data"]["openclaw.json"])
rag = cfg["mcp"]["servers"]["rag"]
pod = by[("Deployment", "gateway")]["spec"]["template"]["spec"]
names = [c["name"] for c in pod["containers"]]
if want == "stdio":
    assert rag["command"] == "/axle/bin/rag-mcp" and "url" not in rag, rag
    assert "rag-mcp" not in names, names
    sys.exit(0)
assert rag == {"url": "http://127.0.0.1:8096/mcp/rag", "transport": "streamable-http", "requestTimeoutMs": 60000}, rag
c = next(c for c in pod["containers"] if c["name"] == "rag-mcp")
assert "@sha256:" in c["image"] and c["args"] == ["--http", "127.0.0.1:8096"], c
env = {e["name"]: e for e in c["env"]}
assert env["RAG_URL"]["value"].startswith("http://rag-api."), env["RAG_URL"]
assert env["RAG_TOKEN"]["valueFrom"]["secretKeyRef"]["key"] == "RAG_API_TOKEN"
if scope:
    assert env["SCOPE_URL"]["value"] == f"http://127.0.0.1:8090/mcp/{scope}", env.get("SCOPE_URL")
else:
    assert "SCOPE_URL" not in env, "no scope server: restricted rows stay hidden"
assert c["securityContext"]["readOnlyRootFilesystem"] is True and c["securityContext"]["runAsNonRoot"] is True
for probe in ("startupProbe", "livenessProbe"):
    cmd = c[probe]["exec"]["command"]
    assert cmd[:2] == ["bash", "-c"] and "/dev/tcp/127.0.0.1/8096" in cmd[2], f"{probe}: cheap TCP check inside the pod, got {cmd}"
    assert c[probe]["timeoutSeconds"] >= 5, f"{probe} timeout too short for a throttled container"
assert c["resources"]["limits"]["memory"] == "128Mi"
PY
}

render -f "$tmp/v.yaml" > "$tmp/a.yaml"
check "$tmp/a.yaml" stdio
render -f "$tmp/v.yaml" --set gateway.memory.rag.transport=http --set images.ragMcp=$img > "$tmp/b.yaml"
check "$tmp/b.yaml" http
render -f "$tmp/v.yaml" --set gateway.memory.rag.transport=http --set images.ragMcp=$img --set gateway.memory.rag.scopeServer=sharepoint > "$tmp/c.yaml"
check "$tmp/c.yaml" http sharepoint
if render -f "$tmp/v.yaml" --set gateway.memory.rag.transport=http > "$tmp/d.yaml" 2>"$tmp/err"; then
  echo "FAIL: transport=http without images.ragMcp must not render"; exit 1
fi
grep -q "needs images.ragMcp" "$tmp/err"
pass
