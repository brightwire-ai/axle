#!/usr/bin/env bash
# Sidecar v1 contract (PRD 10.4, services/sidecar): shared PID namespace for
# the SIGUSR1 restart, Control API token synced and mounted only into the
# sidecar, policy layer mounted read-only for hash checks, GKE identity
# audience derivation, and the pods delete verb only in pod-delete mode.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
common=(--set tenant.slug=alpha --set secrets.cluster.name=axle --set secrets.cluster.location=us-central1 --set secrets.cluster.projectId=example-project)

render "${common[@]}" --set sidecar.identity.workloadPool=example-project.svc.id.goog --set 'network.apiServer.cidrs[0]=198.51.100.0/28' > "$out"
assert_grep 'name: sidecar-egress-to-apiserver' "$out" "API-server egress policy with sidecar"
assert_grep 'cidr: 198.51.100.0/28' "$out" "API-server cidr"
assert_not_grep 'kind: CiliumNetworkPolicy' "$out" "no Cilium policy unless network.apiServer.kubeApiserverEntity"
# U17: on AKS (Cilium) the kube-apiserver entity admits the sidecar whatever the API server endpoint address is.
render "${common[@]}" --set sidecar.identity.workloadPool=example-project.svc.id.goog --set network.apiServer.kubeApiserverEntity=true > "$out.cilium"
python3 - "$out.cilium" <<'PY' || fail "kube-apiserver entity policy"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cnp = [d for d in docs if d["kind"] == "CiliumNetworkPolicy"]
assert len(cnp) == 1 and cnp[0]["metadata"]["name"] == "sidecar-egress-to-kube-apiserver", [d["metadata"]["name"] for d in cnp]
e = cnp[0]["spec"]["egress"][0]
assert e["toEntities"] == ["kube-apiserver"] and e["toPorts"][0]["ports"][0] == {"port": "443", "protocol": "TCP"}, e
gw = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
labels = gw["spec"]["template"]["metadata"]["labels"]
assert all(labels.get(k) == v for k, v in cnp[0]["spec"]["endpointSelector"]["matchLabels"].items()), "selects the gateway pod"
PY
rm -f "$out.cilium"
assert_grep 'NODE_EXTRA_CA_CERTS' "$out" "cluster CA for the sidecar's fetch"
assert_grep '^      shareProcessNamespace: true' "$out" "shared PID namespace when sidecar enabled"
assert_grep 'audience: "example-project.svc.id.goog"' "$out" "projected token audience is the WI pool"
assert_grep 'identitynamespace:example-project.svc.id.goog:https://container.googleapis.com/v1/projects/example-project/locations/us-central1/clusters/axle' "$out" "STS audience derived from cluster"
assert_grep 'secretKey: CONTROL_API_TOKEN' "$out" "CONTROL_API_TOKEN synced by the ExternalSecret"
assert_grep 'key: tenant--alpha--CONTROL_API_TOKEN' "$out" "tenant-prefixed Secret Manager ref"
assert_grep 'AXLE_RESTART_MODE' "$out" "restart mode env"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
cs = {c["name"]: c for c in spec["containers"] + spec.get("initContainers", [])}
gw, sc = cs["gateway"], cs["sidecar"]
gw_keys = {e.get("valueFrom", {}).get("secretKeyRef", {}).get("key") for e in gw["env"]}
assert "CONTROL_API_TOKEN" not in gw_keys, "gateway container must not see the Control API token"
sc_keys = {e.get("valueFrom", {}).get("secretKeyRef", {}).get("key") for e in sc["env"]}
assert "CONTROL_API_TOKEN" in sc_keys
mounts = {m["mountPath"]: m for m in sc["volumeMounts"]}
for p in ("/axle/base", "/axle/policy", "/axle/pack", "/state", "/var/run/secrets/axle/gcp"):
    assert p in mounts and mounts[p].get("readOnly") is True, f"sidecar mount {p} missing or writable"
assert "/var/run/secrets/kubernetes.io/serviceaccount" not in {m["mountPath"] for m in gw["volumeMounts"]}
role = next(d for d in docs if d["kind"] == "Role" and d["metadata"]["name"] == "sidecar")
pods = next(r for r in role["rules"] if r["resources"] == ["pods"])
assert "delete" not in pods["verbs"], "signal mode must not grant pods delete"
# Rollout safety: the sidecar holds its preStop while the gateway drains a turn (2026-09-29 EC incident).
hook = sc.get("lifecycle", {}).get("preStop", {}).get("exec", {}).get("command", [])
assert hook and "/dev/tcp/127.0.0.1/3737" in hook[-1], "sidecar preStop must wait on the gateway port"
assert "-ge 340" in hook[-1], "preStop budget must be grace - 20s"
assert dep["spec"]["template"]["spec"]["terminationGracePeriodSeconds"] >= 340, "grace must cover the gateway drain"
print("sidecar contract ok")
PY

# RAG status for telemetry (RP-D5): only with gateway.memory.rag.enabled, same URL and token key
# as the gateway's rag MCP server.
python3 - "$out" <<'PY'
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
sc = next(c for c in spec["containers"] + spec.get("initContainers", []) if c["name"] == "sidecar")
assert not {"RAG_STATUS_URL", "RAG_API_TOKEN"} & {e["name"] for e in sc["env"]}, "rag status env must be absent when rag is off"
PY
render "${common[@]}" --set gateway.memory.rag.enabled=true > "$out"
python3 - "$out" <<'PY'
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
cs = {c["name"]: c for c in spec["containers"] + spec.get("initContainers", [])}
env = {e["name"]: e for e in cs["sidecar"]["env"]}
assert env["RAG_STATUS_URL"]["value"] == "http://rag-api.spoke-alpha.svc:8100/status", env["RAG_STATUS_URL"]
ref = env["RAG_API_TOKEN"]["valueFrom"]["secretKeyRef"]
gw = {e["name"]: e for e in cs["gateway"]["env"]}
assert ref == gw["RAG_API_TOKEN"]["valueFrom"]["secretKeyRef"], "sidecar reads the same Secret key as the gateway"
print("sidecar rag status env ok")
PY
render "${common[@]}" --set gateway.memory.rag.enabled=true --set gateway.memory.rag.url=http://rag.example:8100/ > "$out"
assert_grep 'value: "http://rag.example:8100/status"' "$out" "explicit rag url gets /status"

render "${common[@]}" --set sidecar.restart.mode=pod-delete > "$out"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
role = next(d for d in docs if d["kind"] == "Role" and d["metadata"]["name"] == "sidecar")
pods = next(r for r in role["rules"] if r["resources"] == ["pods"])
assert "delete" in pods["verbs"]
for r in role["rules"]:
    assert not (set(r["resources"]) & {"secrets", "deployments", "externalsecrets", "*"})
print("pod-delete mode ok")
PY

render "${common[@]}" --set sidecar.stateWritable=true > "$out"
python3 - "$out" <<'PY'
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
sc = next(c for c in spec["containers"] + spec.get("initContainers", []) if c["name"] == "sidecar")
mounts = {m["mountPath"]: m for m in sc["volumeMounts"]}
assert mounts["/state"].get("readOnly") is False, "archive-personas needs a writable /state mount"
assert mounts["/state/overlay"].get("subPath") == "overlay"
assert mounts["/state/tokens"].get("subPath") == "tokens"
for p in ("/axle/base", "/axle/policy", "/axle/pack"):
    assert mounts[p].get("readOnly") is True
print("writable state for archive-personas ok")
PY

render "${common[@]}" --set sidecar.enabled=false --set 'network.apiServer.cidrs[0]=198.51.100.0/28' > "$out"
assert_not_grep 'sidecar-egress-to-apiserver' "$out" "no API-server egress without sidecar"
assert_not_grep 'shareProcessNamespace' "$out" "no shared PID namespace without sidecar"
assert_not_grep 'CONTROL_API_TOKEN' "$out" "no Control API token without sidecar"
assert_not_grep 'sidecar-gcp-credential' "$out" "no credential config without sidecar"
assert_not_grep 'boot-sync' "$out" "no boot-sync handshake without sidecar"

# Gateway waits for the sidecar's boot stamp before OpenClaw migration.
render "${common[@]}" > "$out.boot"
python3 - "$out.boot" <<'PY' || fail "boot-sync handshake"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
pod = dep["spec"]["template"]["spec"]
assert any(v["name"] == "boot-sync" and v.get("emptyDir", {}).get("sizeLimit") == "1Mi" for v in pod["volumes"])
cs = {c["name"]: c for c in pod["containers"] + pod.get("initContainers", [])}
for name in ("gateway", "sidecar"):
    mounts = {m["mountPath"]: m for m in cs[name]["volumeMounts"]}
    assert mounts["/axle/boot-sync"]["name"] == "boot-sync", name
env = {e["name"]: e.get("value") for e in cs["sidecar"]["env"]}
assert env["AXLE_BOOT_SYNC_DIR"] == "/axle/boot-sync"
cmd = "\n".join(cs["gateway"].get("args") or [])
assert "boot-sync/sidecar" in cmd and "exec /usr/bin/tini -s -- openclaw gateway" in cmd, cmd
assert "refusing to start" in cmd and "exit 1" in cmd, "a pending stamp must fail before OpenClaw"
assert "starting" not in cmd, "a pending stamp must not start the gateway"
assert cs["gateway"]["command"] == ["/bin/sh", "-ec"]
print("boot-sync handshake ok")
PY
# Specialist Cohort Engine (SC03/SC05): stripExclusiveTools, dropClaimedBaseClients, and specialistRedirects default false and toggle true.
python3 - "$out.boot" <<'PY' || fail "cohort flags default false"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
sc = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "sidecar")
env = {e["name"]: e.get("value") for e in sc["env"]}
assert env["AXLE_STRIP_EXCLUSIVE_TOOLS"] == "false", env.get("AXLE_STRIP_EXCLUSIVE_TOOLS")
assert env["AXLE_DROP_CLAIMED_BASE_CLIENTS"] == "false", env.get("AXLE_DROP_CLAIMED_BASE_CLIENTS")
assert env["AXLE_SPECIALIST_REDIRECTS"] == "false", env.get("AXLE_SPECIALIST_REDIRECTS")
PY
render "${common[@]}" --set sidecar.stripExclusiveTools=true --set sidecar.dropClaimedBaseClients=true > "$out.cohort-off"
python3 - "$out.cohort-off" <<'PY' || fail "stripExclusiveTools without specialistRedirects stays fail-closed"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
sc = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "sidecar")
env = {e["name"]: e.get("value") for e in sc["env"]}
assert env["AXLE_STRIP_EXCLUSIVE_TOOLS"] == "true", env.get("AXLE_STRIP_EXCLUSIVE_TOOLS")
assert env["AXLE_DROP_CLAIMED_BASE_CLIENTS"] == "true", env.get("AXLE_DROP_CLAIMED_BASE_CLIENTS")
assert env["AXLE_SPECIALIST_REDIRECTS"] == "false", env.get("AXLE_SPECIALIST_REDIRECTS")
PY
render "${common[@]}" --set sidecar.stripExclusiveTools=true --set sidecar.dropClaimedBaseClients=true --set policy.specialistRedirects=true > "$out.cohort"
python3 - "$out.cohort" <<'PY' || fail "cohort flags opt-in true"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
sc = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "sidecar")
env = {e["name"]: e.get("value") for e in sc["env"]}
assert env["AXLE_STRIP_EXCLUSIVE_TOOLS"] == "true", env.get("AXLE_STRIP_EXCLUSIVE_TOOLS")
assert env["AXLE_DROP_CLAIMED_BASE_CLIENTS"] == "true", env.get("AXLE_DROP_CLAIMED_BASE_CLIENTS")
assert env["AXLE_SPECIALIST_REDIRECTS"] == "true", env.get("AXLE_SPECIALIST_REDIRECTS")
print("cohort engine sidecar flags ok")
PY
# Phase 5B: AXLE_CONTROL_PROXY_DISABLE_LEGACY_GITHUB defaults false and toggles true opt-in.
python3 - "$out.boot" <<'PY' || fail "disableLegacyGithub default false"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
sc = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "sidecar")
env = {e["name"]: e.get("value") for e in sc["env"]}
assert env["AXLE_CONTROL_PROXY_DISABLE_LEGACY_GITHUB"] == "false", env.get("AXLE_CONTROL_PROXY_DISABLE_LEGACY_GITHUB")
assert "hub-issue" in env["AXLE_CONTROL_PROXY_RESOURCES"].split(","), env.get("AXLE_CONTROL_PROXY_RESOURCES")
assert "hub-repo" in env["AXLE_CONTROL_PROXY_RESOURCES"].split(","), env.get("AXLE_CONTROL_PROXY_RESOURCES")
PY
render "${common[@]}" --set sidecar.controlProxy.disableLegacyGithub=true > "$out.p5b"
python3 - "$out.p5b" <<'PY' || fail "disableLegacyGithub opt-in true"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
sc = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "sidecar")
env = {e["name"]: e.get("value") for e in sc["env"]}
assert env["AXLE_CONTROL_PROXY_DISABLE_LEGACY_GITHUB"] == "true", env.get("AXLE_CONTROL_PROXY_DISABLE_LEGACY_GITHUB")
print("legacy github disable gate sidecar flag ok")
PY
# GITHUB_EVENT pack-policy opt-in is default-off: the sidecar env is absent
# unless sidecar.githubEventAllowPackPolicyEnforcement is true. Chart-deployed
# spokes then reject every GITHUB_EVENT turn until an operator opts in.
python3 - "$out.boot" <<'PY' || fail "github event pack-policy opt-in default off"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
sc = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "sidecar")
env = {e["name"]: e.get("value") for e in sc["env"]}
assert "AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT" not in env, env.get("AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT")
print("github event pack-policy opt-in default off (env absent)")
PY
render "${common[@]}" --set sidecar.githubEventAllowPackPolicyEnforcement=false > "$out.gh-off"
python3 - "$out.gh-off" <<'PY' || fail "github event pack-policy opt-in explicit false"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
sc = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "sidecar")
env = {e["name"]: e.get("value") for e in sc["env"]}
assert env.get("AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT") in (None, "false"), env.get("AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT")
print("github event pack-policy opt-in explicit false")
PY
render "${common[@]}" --set sidecar.githubEventAllowPackPolicyEnforcement=true > "$out.gh-on"
python3 - "$out.gh-on" <<'PY' || fail "github event pack-policy opt-in true"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
sc = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "sidecar")
env = {e["name"]: e.get("value") for e in sc["env"]}
assert env["AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT"] == "true", env.get("AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT")
gw = next(c for c in dep["spec"]["template"]["spec"]["containers"] if c["name"] == "gateway")
gw_env = {e["name"] for e in gw.get("env", [])}
assert "AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT" not in gw_env, "opt-in stays on the sidecar"
print("github event pack-policy opt-in true")
PY
rm -f "$out.boot" "$out.cohort-off" "$out.cohort" "$out.p5b" "$out.gh-off" "$out.gh-on"
pass
