#!/usr/bin/env bash
# The rendered gateway pod satisfies the axle-platform admission rules and ADR-002.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
# shellcheck disable=SC2119  # render chart defaults; helm overrides are written at the call
render > "$out"

python3 - "$out" <<'PY'
import re, sys, yaml
DIGEST = re.compile(r"@sha256:[a-f0-9]{64}$")
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]; ann = dep["spec"]["template"]["metadata"]["annotations"]
allc = spec["containers"] + spec["initContainers"]
assert [c["name"] for c in spec["initContainers"]] == ["unpack-pack", "verify-pack", "compose-config", "agent-db-migrate", "sidecar"], [c["name"] for c in spec["initContainers"]]
assert spec["initContainers"][-1].get("restartPolicy") == "Always"
assert [c["name"] for c in spec["containers"]] == ["gateway"], [c["name"] for c in spec["containers"]]
for c in allc:
    assert DIGEST.search(c["image"]), ("digest", c["name"])
    lim = c["resources"]["limits"]; assert "cpu" in lim and "memory" in lim, ("limits", c["name"])
    sc = c["securityContext"]
    assert sc["readOnlyRootFilesystem"] is True and sc["allowPrivilegeEscalation"] is False
    assert sc["runAsUser"] == 1000 and sc["capabilities"]["drop"] == ["ALL"], c["name"]
assert spec["automountServiceAccountToken"] is False
assert spec["serviceAccountName"] == "sidecar" and ann["axle.dev/needs-k8s-api"] == "true"
tok = [v["name"] for v in spec["volumes"] if "projected" in v and any("serviceAccountToken" in s for s in v["projected"]["sources"])]
assert tok == ["kube-api-token"], tok
for c in allc:
    mounts = [m["name"] for m in c.get("volumeMounts", [])]
    if c["name"] == "sidecar": assert "kube-api-token" in mounts
    else: assert "kube-api-token" not in mounts, c["name"]
assert not any("hostPath" in v for v in spec["volumes"])
assert spec["terminationGracePeriodSeconds"] <= 600
gw = next(c for c in allc if c["name"] == "gateway")
ro = {m["mountPath"]: m.get("readOnly", False) for m in gw["volumeMounts"]}
for p in ("/axle/base", "/axle/policy", "/axle/skills", "/axle/plugins"):
    assert ro[p] is True, p
for p in ("/home/node/.openclaw/overlay", "/home/node/.openclaw/workspace", "/home/node/.openclaw/memory",
          "/home/node/.openclaw/sessions", "/home/node/.openclaw/tenant-skills", "/tmp"):
    assert p in ro and ro[p] is False, p
env = {e["name"]: e for e in gw["env"]}
assert set(env) == {"GATEWAY_AUTH_TOKEN", "LLM_PROXY_KEY", "MCP_TOKEN"}, set(env)
side = next(c for c in allc if c["name"] == "sidecar")
assert {m["mountPath"]: m.get("readOnly") for m in side["volumeMounts"]}["/state"] is True
# RBAC: one Role, no sensitive writes, bound to sidecar only.
roles = [d for d in docs if d["kind"] == "Role"]; assert len(roles) == 1 and roles[0]["metadata"]["name"] == "sidecar"
for r in roles[0]["rules"]:
    assert not set(r["resources"]) & {"secrets", "deployments", "externalsecrets", "*"}, r
rb = next(d for d in docs if d["kind"] == "RoleBinding")
assert rb["subjects"] == [{"kind": "ServiceAccount", "name": "sidecar", "namespace": "spoke-example"}]
# ESO: namespace SecretStore, tenant prefix on every key.
for es in (d for d in docs if d["kind"] == "ExternalSecret"):
    assert es["spec"]["secretStoreRef"]["kind"] == "SecretStore"
    for e in es["spec"]["data"]:
        assert e["remoteRef"]["key"].startswith("tenant--example--"), e
# ServiceAccounts never automount.
for sa in (d for d in docs if d["kind"] == "ServiceAccount"):
    assert sa["automountServiceAccountToken"] is False, sa["metadata"]["name"]
# Network: default deny both directions; every cross-namespace peer selects by metadata.name.
nps = {d["metadata"]["name"]: d for d in docs if d["kind"] == "NetworkPolicy"}
assert nps["default-deny"]["spec"]["podSelector"] == {} and set(nps["default-deny"]["spec"]["policyTypes"]) == {"Ingress", "Egress"}
assert "ingress" not in nps["default-deny"]["spec"] and "egress" not in nps["default-deny"]["spec"]
for np in nps.values():
    for rule in np["spec"].get("egress", []) + np["spec"].get("ingress", []):
        for peer in rule.get("to", []) + rule.get("from", []):
            if "namespaceSelector" in peer:
                assert "kubernetes.io/metadata.name" in peer["namespaceSelector"]["matchLabels"], np["metadata"]["name"]
txt = open(sys.argv[1]).read()
assert "169.254.169.254" not in txt, "metadata server must not be reachable"
assert "0.0.0.0/0" not in txt, "no internet egress"
print("policy content ok")
PY

cfg=$(mktemp); extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
assert c["gateway"]["auth"]["mode"] == "token" and c["gateway"]["auth"]["token"] == "${GATEWAY_AUTH_TOKEN}"
assert "exec" not in c["tools"] and c["tools"]["deny"] == ["exec", "process", "openclaw", "gateway"]
assert c["agents"]["$include"].startswith("/home/node/.openclaw/overlay/agents.local.json5")
assert c["channels"]["$include"].endswith("accounts.local.json5")
assert c["bindings"]["$include"].endswith("bindings.local.json5")
assert c["mcp"]["servers"]["$include"].endswith("mcp.local.json5")
assert c["plugins"]["entries"]["policy-engine"]["enabled"] is True
assert c["plugins"]["entries"]["policy-engine"]["config"]["$include"] == "/axle/policy/policy.json"
assert c["plugins"]["load"]["paths"][0] == "/axle/plugins-builtin/policy-engine"
assert c["plugins"]["deny"] == ["codex"]
assert "codex" not in c["plugins"]["entries"]
assert "codex" not in c["plugins"]["allow"]
assert c["skills"]["load"]["extraDirs"] == ["/axle/skills", "/axle/skills-office", "/home/node/.openclaw/tenant-skills"], c["skills"]["load"]["extraDirs"]
assert list(c["models"]["providers"]) == ["litellm", "openai"]
assert c["models"]["providers"]["openai"] == {"agentRuntime": {"id": "openclaw"}}
assert c["models"]["providers"]["litellm"]["apiKey"] == "${LLM_PROXY_KEY}"
assert c["agents"]["defaults"]["model"]["primary"].startswith("litellm/")
assert c["browser"]["enabled"] is False and c["acp"]["enabled"] is False
print("base config ok")
PY
pass
