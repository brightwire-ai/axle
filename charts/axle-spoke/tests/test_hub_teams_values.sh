#!/usr/bin/env bash
# Hub gateway on Teams (plan unit A11): the documented fleet example docs/templates/fleet/hub/agents-values-teams.yaml
# renders in hub mode on azure with the /api/messages route on the hub hostname and the 3978 port, the hub bot
# credential synced from platform--hub-msteams--* (Key Vault names) into gateway-tokens as HUB_MSTEAMS_*, the flat
# msteams account and the msteams -> main binding in the base config, the microsoft-teams egress class, and D9's
# three seats (main, engineering, reviewer; amended 2026-10-29); no Mattermost channel.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
render -f "${REPO_DIR}/docs/templates/fleet/hub/agents-values-teams.yaml" > "$tmp/out.yaml"
python3 - "$tmp/out.yaml" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
assert all(d["metadata"].get("namespace", "hub") == "hub" for d in docs)
es = by[("ExternalSecret", "gateway-tokens")]
keys = {x["secretKey"]: x["remoteRef"]["key"] for x in es["spec"]["data"]}
assert keys["HUB_MSTEAMS_APP_ID"] == "platform--hub-msteams--APP-ID", keys
assert keys["HUB_MSTEAMS_APP_PASSWORD"] == "platform--hub-msteams--APP-PASSWORD", keys
assert keys["CONTROL_API_TOKEN_MAIN"] == "platform--hub-agents--CONTROL-API-TOKEN-MAIN", keys
assert es["spec"]["secretStoreRef"] == {"kind": "ClusterSecretStore", "name": "axle-platform"}
route = by[("HTTPRoute", "gateway")]
assert "hub.example.com" in route["spec"]["hostnames"], route["spec"]["hostnames"]
assert route["spec"]["rules"][0]["matches"][0]["path"] == {"type": "Exact", "value": "/api/messages"}
gw = next(c for c in by[("Deployment", "gateway")]["spec"]["template"]["spec"]["containers"] if c["name"] == "gateway")
assert {p["name"]: p["containerPort"] for p in gw["ports"]}.get("msteams") == 3978
env = {e["name"]: e for e in gw.get("env", [])}
assert env["HUB_MSTEAMS_APP_PASSWORD"]["valueFrom"]["secretKeyRef"] == {"name": "gateway-tokens", "key": "HUB_MSTEAMS_APP_PASSWORD"}
base = None
for d in docs:
    if d["kind"] == "ConfigMap":
        for k, v in (d.get("data") or {}).items():
            if k == "openclaw.json":
                base = json.loads(v)
assert base is not None
ms = base["channels"]["msteams"]
assert ms["enabled"] is True and ms["webhook"] == {"path": "/api/messages"} and ms["legacyWebhook"] == {"port": 3978, "host": "0.0.0.0"}, ms
assert ms["appId"] == "${HUB_MSTEAMS_APP_ID}" and ms["replyStyle"] == "thread" and ms["requireMention"] is True, ms
assert "accounts" not in ms
assert {"type": "route", "agentId": "main", "match": {"channel": "msteams"}} in base["bindings"], base["bindings"]
assert base["channels"].get("mattermost", {}).get("enabled") in (None, False)
assert base["tools"]["agentToAgent"] == {"$include": "/home/node/.openclaw/overlay/agent-to-agent.local.json5"}, base["tools"]["agentToAgent"]
floor = None
for d in docs:
    if d["kind"] == "ConfigMap":
        raw = (d.get("data") or {}).get("agent-to-agent.floor.json")
        if raw:
            floor = json.loads(raw)
assert sorted(floor["allow"]) == ["engineering", "main", "reviewer"], floor
text = open(sys.argv[1]).read()
assert ".botframework.com" in text and "smba.trafficmanager.net" in text
print("hub teams values ok")
PY
pass
