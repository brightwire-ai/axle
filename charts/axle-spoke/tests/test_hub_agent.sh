#!/usr/bin/env bash
# Spoke Hub Agent bot (hub-admin MCP conversations PRD v0.3 H1/H3, plan HA04): with
# gateway.channels.mattermost.hubAgent.enabled (and the channel on) the sidecar, and only the sidecar, gets
# MATTERMOST_HUB_AGENT_TOKEN from gateway-tokens, the tenant Mattermost URL the gateway uses, and the default
# team and channel for chat-turn; the token key is synced like botTokenKey. Off by default.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
common=(--set tenant.slug=alpha --set secrets.cluster.name=axle --set secrets.cluster.location=us-central1 --set secrets.cluster.projectId=example-project)

check() {
  python3 - "$out" "$1" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
want = sys.argv[2] == "on"
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
cs = {c["name"]: c for c in spec["containers"] + spec.get("initContainers", [])}
sc = {e["name"]: e for e in cs["sidecar"]["env"]}
names = {"MATTERMOST_HUB_AGENT_TOKEN", "MATTERMOST_URL", "MATTERMOST_HUB_AGENT_TEAM", "MATTERMOST_HUB_AGENT_CHANNEL"}
gw_keys = {e.get("valueFrom", {}).get("secretKeyRef", {}).get("key") for e in cs["gateway"]["env"]}
assert "MATTERMOST_HUB_AGENT_TOKEN" not in gw_keys and "MATTERMOST_HUB_AGENT_TOKEN" not in {e["name"] for e in cs["gateway"]["env"]}, "gateway container must not see the Hub Agent token"
es = next(d for d in docs if d["kind"] == "ExternalSecret" and d["spec"]["target"]["name"] == "gateway-tokens")
synced = {x["secretKey"]: x["remoteRef"]["key"] for x in es["spec"]["data"]}
if not want:
    assert not names & set(sc), f"hub agent env must be absent: {names & set(sc)}"
    assert "MATTERMOST_HUB_AGENT_TOKEN" not in synced, "token must not be synced when off"
    print("hub agent off ok"); sys.exit(0)
ref = sc["MATTERMOST_HUB_AGENT_TOKEN"]["valueFrom"]["secretKeyRef"]
assert ref == {"name": "gateway-tokens", "key": "MATTERMOST_HUB_AGENT_TOKEN"}, ref
assert sc["MATTERMOST_URL"]["value"] == "http://mattermost.spoke-alpha.svc:8065", sc["MATTERMOST_URL"]
assert sc["MATTERMOST_HUB_AGENT_TEAM"]["value"] == "alpha-team", sc["MATTERMOST_HUB_AGENT_TEAM"]
assert sc["MATTERMOST_HUB_AGENT_CHANNEL"]["value"] == "hub", sc["MATTERMOST_HUB_AGENT_CHANNEL"]
assert synced["MATTERMOST_HUB_AGENT_TOKEN"] == "tenant--alpha--MATTERMOST_HUB_AGENT_TOKEN", synced
print("hub agent on ok")
PY
}

# Default: off, even with the channel on.
render "${common[@]}" --set gateway.channels.mattermost.enabled=true > "$out"
check off || fail "hub agent off by default"
# hubAgent on but the channel off: nothing.
render "${common[@]}" --set gateway.channels.mattermost.hubAgent.enabled=true > "$out"
check off || fail "hub agent needs the mattermost channel"
# On.
render "${common[@]}" --set gateway.channels.mattermost.enabled=true --set gateway.channels.mattermost.hubAgent.enabled=true \
  --set gateway.channels.mattermost.hubAgent.team=alpha-team > "$out"
check on || fail "hub agent env when enabled"
# baseUrl override reaches the sidecar too.
render "${common[@]}" --set gateway.channels.mattermost.enabled=true --set gateway.channels.mattermost.hubAgent.enabled=true \
  --set gateway.channels.mattermost.baseUrl=http://chat.example.internal:8065 > "$out"
assert_grep 'value: "http://chat.example.internal:8065"' "$out" "baseUrl override for MATTERMOST_URL"
# The schema refuses a channel that is not a Mattermost channel name.
if render "${common[@]}" --set gateway.channels.mattermost.hubAgent.channel='Town Square' >/dev/null 2>&1; then
  fail "schema must refuse a bad hub agent channel"
fi
# Teams hub notices (plan HA08): read by the Control API from the fleet values, never rendered.
render "${common[@]}" --set gateway.channels.msteams.enabled=true --set gateway.channels.msteams.hubNotices.enabled=true \
  --set-string 'gateway.channels.msteams.hubNotices.target=conversation:19:abc123@thread.tacv2' > "$out" || fail "hubNotices with a Teams target renders"
if grep -q 'hubNotices\|abc123@thread.tacv2' "$out"; then fail "hubNotices must not be rendered"; fi
if render "${common[@]}" --set-string 'gateway.channels.msteams.hubNotices.target=conversation:19 abc' >/dev/null 2>&1; then
  fail "schema must refuse a bad hub notice target"
fi
pass
