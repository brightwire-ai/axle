#!/usr/bin/env bash
# drawio-editor: NetworkPolicy/drawio-editor-strict admits edge.healthCheckCidrs (GKE probers/GFEs)
# while keeping egress closed, and HTTPRoute-enabled renders emit HealthCheckPolicy targeting /healthz
# on gke and agc (none on ngf). Absent when disabled.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

dimg=registry.example.com/axle/drawio-editor@sha256:2222222222222222222222222222222222222222222222222222222222222222
drawio=(--set drawioEditor.enabled=true --set drawioEditor.hostname=drawio.example.test --set images.drawioEditor="$dimg")
az=(--set cloud.provider=azure --set secrets.azure.vaultUrl=https://kv-ax1-t-0123abcd.vault.azure.net
  --set secrets.azure.tenantId=00000000-0000-0000-0000-000000000000 --set secrets.azure.clientId=11111111-1111-1111-1111-111111111111
  --set tenant.azure.clientId=22222222-2222-2222-2222-222222222222 --set tenant.azure.pulseClientId=33333333-3333-3333-3333-333333333333
  --set edge.gateway.name=axle-edge --set edge.gateway.namespace=axle-edge)

# 1. Default (disabled): zero drawio-editor objects
render > "$tmp/off.yaml"
python3 - "$tmp/off.yaml" <<'PY' || fail "drawio-editor disabled"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
bad = [f"{d['kind']}/{d['metadata']['name']}" for d in docs if "drawio-editor" in d["metadata"].get("name", "")]
assert not bad, f"unexpected drawio-editor resources when disabled: {bad}"
PY

# 2. GKE (default): NetworkPolicy admits gateway ns + podLabels + healthCheckCidrs with egress: []; HealthCheckPolicy emitted
render "${drawio[@]}" --set-json 'edge.gatewayPodLabels={"gateway.networking.k8s.io/gateway-name":"axle-edge"}' --set 'edge.healthCheckCidrs={130.211.0.0/22,35.191.0.0/16}' > "$tmp/gke.yaml"
python3 - "$tmp/gke.yaml" <<'PY' || fail "drawio-editor GKE"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
np = next(d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "drawio-editor-strict")
assert np["spec"]["egress"] == [], f"expected empty egress, got {np['spec']['egress']}"
ing = np["spec"]["ingress"]
assert len(ing) == 1, ing
assert {"port": 8080, "protocol": "TCP"} in ing[0]["ports"], ing[0]["ports"]
peers = ing[0]["from"]
gw_peers = [p for p in peers if p.get("namespaceSelector", {}).get("matchLabels", {}).get("kubernetes.io/metadata.name") == "platform"]
assert len(gw_peers) == 1, peers
assert gw_peers[0].get("podSelector", {}).get("matchLabels") == {"gateway.networking.k8s.io/gateway-name": "axle-edge"}, gw_peers[0]
cidrs = {p["ipBlock"]["cidr"] for p in peers if "ipBlock" in p}
assert {"130.211.0.0/22", "35.191.0.0/16"}.issubset(cidrs), f"missing GKE healthCheckCidrs in {peers}"

hcps = [d for d in docs if d["kind"] == "HealthCheckPolicy" and d["metadata"]["name"] == "drawio-editor"]
assert len(hcps) == 1, f"expected 1 HealthCheckPolicy/drawio-editor on gke, got {len(hcps)}"
hcp = hcps[0]
assert hcp["apiVersion"] == "networking.gke.io/v1", hcp["apiVersion"]
assert hcp["spec"]["targetRef"] == {"group": "", "kind": "Service", "name": "drawio-editor"}, hcp["spec"]["targetRef"]
assert hcp["spec"]["default"]["config"]["httpHealthCheck"] == {"port": 8080, "requestPath": "/healthz"}, hcp["spec"]["default"]["config"]
PY

# 3. Azure AGC: HealthCheckPolicy/drawio-editor emitted with alb.networking.azure.io/v1
render "${az[@]}" --set edge.flavor=agc "${drawio[@]}" > "$tmp/agc.yaml"
python3 - "$tmp/agc.yaml" <<'PY' || fail "drawio-editor AGC"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
hcps = [d for d in docs if d["kind"] == "HealthCheckPolicy" and d["metadata"]["name"] == "drawio-editor"]
assert len(hcps) == 1, f"expected 1 HealthCheckPolicy/drawio-editor on agc, got {len(hcps)}"
hcp = hcps[0]
assert hcp["apiVersion"] == "alb.networking.azure.io/v1", hcp["apiVersion"]
assert hcp["spec"]["targetRef"]["name"] == "drawio-editor", hcp["spec"]["targetRef"]
assert hcp["spec"]["default"]["port"] == 8080, hcp["spec"]["default"]
assert hcp["spec"]["default"]["http"]["path"] == "/healthz", hcp["spec"]["default"]
PY

# 4. Azure NGF: no HealthCheckPolicy/drawio-editor emitted
render "${az[@]}" --set edge.flavor=ngf "${drawio[@]}" > "$tmp/ngf.yaml"
python3 - "$tmp/ngf.yaml" <<'PY' || fail "drawio-editor NGF"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
hcps = [d for d in docs if d["kind"] == "HealthCheckPolicy" and d["metadata"]["name"] == "drawio-editor"]
assert not hcps, f"expected no HealthCheckPolicy/drawio-editor on ngf, got {hcps}"
PY

# 5. Enabled without hostname: no HTTPRoute and no HealthCheckPolicy
render --set drawioEditor.enabled=true --set images.drawioEditor="$dimg" > "$tmp/nohost.yaml"
python3 - "$tmp/nohost.yaml" <<'PY' || fail "drawio-editor without hostname"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
assert not [d for d in docs if d["kind"] == "HTTPRoute" and d["metadata"]["name"] == "drawio-editor"]
assert not [d for d in docs if d["kind"] == "HealthCheckPolicy" and d["metadata"]["name"] == "drawio-editor"]
PY

# 6. Paused spoke (replicas=0): Deployment renders spec.replicas: 0 (not defaulted to 1)
render --set drawioEditor.enabled=true --set drawioEditor.replicas=0 --set images.drawioEditor="$dimg" > "$tmp/paused.yaml"
python3 - "$tmp/paused.yaml" <<'PY' || fail "drawio-editor replicas=0"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "drawio-editor")
assert dep["spec"]["replicas"] == 0, f"expected replicas 0, got {dep['spec']['replicas']!r}"
PY

# 7. Pulse PULSE_DRAWIO_EDITOR_URL auto-derivation and ENVIRONMENT.md PageForge line
pulse_base=(--set tenant.hostname=example.test --set pulse.enabled=true --set pulse.hostname=alpha-pulse.example.test)

# 7a. Default off: no PageForge line in ENVIRONMENT.md and no PULSE_DRAWIO_EDITOR_URL
render "${pulse_base[@]}" > "$tmp/pf-off.yaml"
python3 - "$tmp/pf-off.yaml" <<'PY' || fail "pageforge default off"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "pulse-config")
assert "PULSE_DRAWIO_EDITOR_URL" not in cm["data"], cm["data"]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
script = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")["args"][0]
assert "- PageForge:" not in script, "default off must not inject PageForge line into ENVIRONMENT.md"
PY

# 7b. drawioEditor.enabled=true + hostname auto-derives PULSE_DRAWIO_EDITOR_URL (and stays out of nav link-outs)
render "${pulse_base[@]}" "${drawio[@]}" > "$tmp/pf-auto-url.yaml"
python3 - "$tmp/pf-auto-url.yaml" <<'PY' || fail "drawioEditor auto URL"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "pulse-config")
assert cm["data"].get("PULSE_DRAWIO_EDITOR_URL") == "https://drawio.example.test", cm["data"]
assert "DRAWIO_EDITOR_URL" not in cm["data"], cm["data"]
PY

# 7c. Explicit pulse.config.drawioEditorUrl wins over drawioEditor.hostname
render "${pulse_base[@]}" "${drawio[@]}" --set pulse.config.drawioEditorUrl=https://custom-drawio.example.test > "$tmp/pf-explicit-url.yaml"
python3 - "$tmp/pf-explicit-url.yaml" <<'PY' || fail "explicit drawioEditorUrl wins"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "pulse-config")
assert cm["data"].get("PULSE_DRAWIO_EDITOR_URL") == "https://custom-drawio.example.test", cm["data"]
PY

# 7d. ENVIRONMENT.md renders PageForge line when featureFlags.pageforge=true
render "${pulse_base[@]}" --set pulse.config.featureFlags.pageforge=true > "$tmp/pf-flag.yaml"
python3 - "$tmp/pf-flag.yaml" <<'PY' || fail "ENVIRONMENT.md PageForge line via featureFlags"
import json, os, subprocess, sys, tempfile, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
script = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")["args"][0]
body = script.split("<<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]
def run(tpl):
    td = tempfile.mkdtemp(); state = os.path.join(td, "state"); defaults = os.path.join(td, "pack", "defaults")
    tpl_dir = os.path.join(td, "pack", "templates"); base = os.path.join(td, "base.json")
    b = body.replace('"/axle/base/openclaw.json"', json.dumps(base)).replace('"/home/node/.openclaw"', json.dumps(state)) \
            .replace('"/home/node/.openclaw/overlay"', json.dumps(os.path.join(state, "overlay"))) \
            .replace('"/axle/pack/defaults"', json.dumps(defaults)) \
            .replace('"/opt/mempalace/home/.cache/chroma"', json.dumps(os.path.join(td, "chroma"))) \
            .replace('"/home/node/.cache"', json.dumps(os.path.join(td, "home-cache"))) \
            .replace('os.path.join("/axle/pack", "templates", "ENVIRONMENT.md")', json.dumps(os.path.join(tpl_dir, "ENVIRONMENT.md")))
    for d in (os.path.join(defaults, "personas", "main"), os.path.join(state, "overlay"), os.path.join(td, "home-cache"), tpl_dir):
        os.makedirs(d, exist_ok=True)
    cfgsrc = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")["data"]["openclaw.json"]
    open(base, "w").write(cfgsrc.replace("/home/node/.openclaw/overlay", os.path.join(state, "overlay")))
    open(os.path.join(tpl_dir, "ENVIRONMENT.md"), "w").write(tpl)
    subprocess.run([sys.executable, "-c", b], check=True, stdout=subprocess.DEVNULL)
    return open(os.path.join(state, "workspace", "main", "ENVIRONMENT.md")).read()
tpl = "# ENVIRONMENT.md\n- Website: dev https://site-dev.{TENANT_HOSTNAME}/\n- Other: x\n"
got = run(tpl)
want = "# ENVIRONMENT.md\n- Website: dev https://site-dev.example.test/\n- PageForge: https://alpha-pulse.example.test/pageforge\n- Other: x\n"
assert got == want, repr(got)
# Guard prevents duplicating when template already includes - PageForge:
tpl_dup = "# ENVIRONMENT.md\n- Website: dev https://site-dev.{TENANT_HOSTNAME}/\n- PageForge: https://alpha-pulse.example.test/pageforge\n"
assert run(tpl_dup).count("- PageForge:") == 1
# Fallback when no - Website: line exists
assert "- PageForge: https://alpha-pulse.example.test/pageforge\n" in run("# ENVIRONMENT.md\n- Other: x\n")
PY

# 7e. ENVIRONMENT.md renders PageForge line when pageforge module is enabled (list and map forms) even if featureFlags.pageforge=false
cat > "$tmp/pf-mod-list.yaml" <<'YAML'
modules:
  - { name: planka, enabled: true }
  - { name: pageforge, enabled: true }
YAML
render "${pulse_base[@]}" --set pulse.config.featureFlags.pageforge=false -f "$tmp/pf-mod-list.yaml" > "$tmp/pf-mod-list-out.yaml"
python3 - "$tmp/pf-mod-list-out.yaml" <<'PY' || fail "ENVIRONMENT.md PageForge line via modules list"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "pulse-config")
assert cm["data"]["PULSE_MODULES"] == "pageforge,planka", cm["data"]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
script = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")["args"][0]
assert 'pf_url = "https://alpha-pulse.example.test/pageforge"' in script, "missing pf_url in compose-config"
PY

render "${pulse_base[@]}" --set pulse.config.featureFlags.pageforge=false --set modules.pageforge.enabled=true > "$tmp/pf-mod-map-out.yaml"
python3 - "$tmp/pf-mod-map-out.yaml" <<'PY' || fail "ENVIRONMENT.md PageForge line via modules map"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
script = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")["args"][0]
assert 'pf_url = "https://alpha-pulse.example.test/pageforge"' in script, "missing pf_url in compose-config"
PY

# 7f. Uninstalled pageforge module in list form does not inject PageForge line
cat > "$tmp/pf-mod-uninstall.yaml" <<'YAML'
modules:
  - { name: pageforge, enabled: true, state: uninstall }
YAML
render "${pulse_base[@]}" -f "$tmp/pf-mod-uninstall.yaml" > "$tmp/pf-mod-uninstall-out.yaml"
python3 - "$tmp/pf-mod-uninstall-out.yaml" <<'PY' || fail "uninstalled pageforge module"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
script = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")["args"][0]
assert "- PageForge:" not in script, "uninstalled module must not inject PageForge line"
PY

pass
