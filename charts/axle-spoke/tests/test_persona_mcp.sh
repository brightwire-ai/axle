#!/usr/bin/env bash
# Per-persona MCP identity (plan C13): gateway.mcpPersonaClients renders one base-owned MCP client
# entry `<server>-<persona>` per roster persona, each pointing at the sidecar JWT proxy with the
# header X-Axle-Persona: <persona>; off by default; refused without the proxy or without personas.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); cfg=$(mktemp)

render > "$out"; extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import sys, json
c = json.load(open(sys.argv[1]))
names = [k for k in c["mcp"]["servers"] if k.startswith("planka-")]
assert names == [], names
print("off by default: no persona entries")
PY

render --set gateway.mcpPersonaClients.enabled=true \
  --set 'gateway.mcpPersonaClients.personas[0]=sophia-marketing' --set 'gateway.mcpPersonaClients.personas[1]=francisco-finance' \
  --set 'gateway.mcpPersonaClients.personas[2]=coding-agent' > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import sys, json
c = json.load(open(sys.argv[1]))
srv = c["mcp"]["servers"]
assert srv["$include"].endswith("mcp.local.json5"), "tenant overlay include kept"
personas = ["sophia-marketing", "francisco-finance", "coding-agent"]
for p in personas:
    e = srv[f"planka-{p}"]
    assert e["url"] == "http://127.0.0.1:8090/mcp/planka", e
    assert e["transport"] == "streamable-http", e
    assert e["headers"] == {"X-Axle-Persona": p}, e
    assert not any(k.lower().startswith("x-axle-tenant") for k in e["headers"]), "no tenant header from the client side"
assert len([k for k in srv if k.startswith("planka-")]) == len(personas), "one entry per persona, no extras"
print("one planka-<persona> entry per roster persona with the header")
PY

render --set gateway.mcpPersonaClients.enabled=true --set 'gateway.mcpPersonaClients.personas[0]=main' \
  --set 'gateway.mcpPersonaClients.servers[0]=planka' --set 'gateway.mcpPersonaClients.servers[1]=outlook' --set sidecar.mcpJwt.proxyPort=8091 > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import sys, json
c = json.load(open(sys.argv[1])); srv = c["mcp"]["servers"]
assert srv["planka-main"]["url"] == "http://127.0.0.1:8091/mcp/planka"
assert srv["outlook-main"]["url"] == "http://127.0.0.1:8091/mcp/outlook"
print("several servers, proxy port follows sidecar.mcpJwt.proxyPort")
PY

! render --set gateway.mcpPersonaClients.enabled=true --set 'gateway.mcpPersonaClients.personas[0]=main' --set sidecar.mcpJwt.enabled=false >/dev/null 2>&1 || fail "persona clients rendered without the JWT proxy"
! render --set gateway.mcpPersonaClients.enabled=true >/dev/null 2>&1 || fail "persona clients rendered without personas"
! render --set gateway.mcpPersonaClients.enabled=true --set 'gateway.mcpPersonaClients.personas[0]=Bad Persona' >/dev/null 2>&1 || fail "schema accepted a bad persona id"

# RS31: AXLE_MCP_PERSONA_JWT_ENABLED defaults to "false" and switches to "true" when enabled.
render > "$out"
python3 - "$out" <<'PYRS31' || fail "AXLE_MCP_PERSONA_JWT_ENABLED default false"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
sidecar = next(c for c in spec["containers"] + spec.get("initContainers", []) if c["name"] == "sidecar")
env = {e["name"]: e.get("value") for e in sidecar["env"]}
assert env.get("AXLE_MCP_PERSONA_JWT_ENABLED") == "false", env.get("AXLE_MCP_PERSONA_JWT_ENABLED")
print("AXLE_MCP_PERSONA_JWT_ENABLED defaults to false")
PYRS31

render --set sidecar.mcpJwt.personaJwtEnabled=true > "$out"
python3 - "$out" <<'PYRS31ON' || fail "AXLE_MCP_PERSONA_JWT_ENABLED true when enabled"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
sidecar = next(c for c in spec["containers"] + spec.get("initContainers", []) if c["name"] == "sidecar")
env = {e["name"]: e.get("value") for e in sidecar["env"]}
assert env.get("AXLE_MCP_PERSONA_JWT_ENABLED") == "true", env.get("AXLE_MCP_PERSONA_JWT_ENABLED")
print("AXLE_MCP_PERSONA_JWT_ENABLED renders true when enabled")
PYRS31ON

pass
