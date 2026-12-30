#!/usr/bin/env bash
# site-publish tenant-user approval (services/control-api/src/sitepublish.js): controlApi.sitePublish reaches the
# Control API as SITE_PUBLISH JSON; absent when empty; the schema refuses unknown keys and a malformed object id.
# WR05: the `pulse` block (issuer, clientId, maxAuthAgeMinutes) and publisher `keycloakSub` pass through; a tenant with
# pulse and no Teams publisher renders; a non-https issuer or an unknown pulse key is refused.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
CA_IMG=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
base=(--set controlApi.enabled=true --set controlApi.image="$CA_IMG" --set controlApi.db.host=10.0.0.5)

render "${base[@]}" > "$out"
! grep -q 'name: SITE_PUBLISH$' "$out" || fail "SITE_PUBLISH rendered without controlApi.sitePublish"

render "${base[@]}" \
  --set 'controlApi.sitePublish.acme.publishers[0].identity=owner@acme.example' \
  --set 'controlApi.sitePublish.acme.publishers[0].msteamsAadObjectId=00000000-0000-0000-0000-0000000000a1' \
  --set controlApi.sitePublish.acme.dailyLimit=5 > "$out"
python3 - "$out" <<'PY' || fail "SITE_PUBLISH env"
import sys, yaml, json
env = {}
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api":
        env = {e["name"]: e.get("value") for e in d["spec"]["template"]["spec"]["containers"][0]["env"]}
sp = json.loads(env["SITE_PUBLISH"])
assert sp == {"acme": {"publishers": [{"identity": "owner@acme.example", "msteamsAadObjectId": "00000000-0000-0000-0000-0000000000a1"}], "dailyLimit": 5}}, sp
PY

render "${base[@]}" \
  --set 'controlApi.sitePublish.acme.publishers[0].identity=owner@acme.example' \
  --set 'controlApi.sitePublish.acme.publishers[0].msteamsAadObjectId=00000000-0000-0000-0000-0000000000a1' \
  --set 'controlApi.sitePublish.acme.pulse.issuer=https://auth.acme.example/realms/client-acme' \
  --set controlApi.sitePublish.acme.pulse.clientId=pulse \
  --set controlApi.sitePublish.acme.pulse.maxAuthAgeMinutes=5 \
  --set 'controlApi.sitePublish.beta.publishers[0].identity=boss@beta.example' \
  --set 'controlApi.sitePublish.beta.publishers[0].keycloakSub=f3c1a2b4-0000-4000-8000-00000000000a' \
  --set 'controlApi.sitePublish.beta.pulse.issuer=https://auth.beta.example/realms/client-beta' \
  --set controlApi.sitePublish.beta.pulse.clientId=pulse > "$out"
python3 - "$out" <<'PY' || fail "SITE_PUBLISH env with pulse"
import sys, yaml, json
env = {}
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api":
        env = {e["name"]: e.get("value") for e in d["spec"]["template"]["spec"]["containers"][0]["env"]}
sp = json.loads(env["SITE_PUBLISH"])
assert sp["acme"]["pulse"] == {"issuer": "https://auth.acme.example/realms/client-acme", "clientId": "pulse", "maxAuthAgeMinutes": 5}, sp
assert sp["beta"] == {"publishers": [{"identity": "boss@beta.example", "keycloakSub": "f3c1a2b4-0000-4000-8000-00000000000a"}], "pulse": {"issuer": "https://auth.beta.example/realms/client-beta", "clientId": "pulse"}}, sp
PY
pulse=(--set 'controlApi.sitePublish.acme.publishers[0].identity=a@b.example' --set controlApi.sitePublish.acme.pulse.clientId=pulse)
if render "${base[@]}" "${pulse[@]}" --set 'controlApi.sitePublish.acme.pulse.issuer=http://auth.acme.example/realms/client-acme' >/dev/null 2>&1; then fail "schema accepted a non-https pulse issuer"; fi
if render "${base[@]}" "${pulse[@]}" --set 'controlApi.sitePublish.acme.pulse.issuer=https://auth.acme.example/realms/client-acme' --set controlApi.sitePublish.acme.pulse.audience=x >/dev/null 2>&1; then fail "schema accepted an unknown pulse key"; fi
if render "${base[@]}" --set 'controlApi.sitePublish.acme.pulse.issuer=https://auth.acme.example/realms/client-acme' >/dev/null 2>&1; then fail "schema accepted a pulse block without clientId"; fi

grep -q 'name: SITE_PUBLISH_GATE' "$out" || fail "SITE_PUBLISH_GATE not rendered"
grep -A1 'name: SITE_PUBLISH_GATE' "$out" | grep -q 'value: "tenant-user"' || fail "SITE_PUBLISH_GATE default is not tenant-user"
render "${base[@]}" --set controlApi.sitePublishGate=open --set controlApi.sitePublish.acme.gate=tenant-user > "$out"
grep -A1 'name: SITE_PUBLISH_GATE' "$out" | grep -q 'value: "open"' || fail "SITE_PUBLISH_GATE=open not rendered"
grep 'name: SITE_PUBLISH$' -A1 "$out" | grep -q '\\"gate\\":\\"tenant-user\\"' || fail "per-tenant gate not in SITE_PUBLISH"
if render "${base[@]}" --set controlApi.sitePublishGate=anyone >/dev/null 2>&1; then fail "schema accepted an unknown gate"; fi

# spoke subscription writes are on by default (no env); false renders MODEL_AUTH_SPOKE_WRITES=off.
render "${base[@]}" > "$out"
! grep -q 'name: MODEL_AUTH_SPOKE_WRITES' "$out" || fail "MODEL_AUTH_SPOKE_WRITES rendered by default"
render "${base[@]}" --set controlApi.modelAuthSpokeWrites=false > "$out"
grep -A1 'name: MODEL_AUTH_SPOKE_WRITES' "$out" | grep -q 'value: "off"' || fail "MODEL_AUTH_SPOKE_WRITES=off not rendered"
if render "${base[@]}" --set controlApi.modelAuthSpokeWrites=sometimes >/dev/null 2>&1; then fail "schema accepted a non-boolean modelAuthSpokeWrites"; fi

# MODEL_SAVE_REQUIRED_CHECKS is absent by default; non-empty list renders comma-joined env; bad values fail schema.
render "${base[@]}" > "$out"
! grep -q 'name: MODEL_SAVE_REQUIRED_CHECKS' "$out" || fail "MODEL_SAVE_REQUIRED_CHECKS rendered by default"
render "${base[@]}" --set 'controlApi.modelSaveRequiredChecks={fleet-ci,deploy/status}' > "$out"
grep -A1 'name: MODEL_SAVE_REQUIRED_CHECKS' "$out" | grep -q 'value: "fleet-ci,deploy/status"' || fail "MODEL_SAVE_REQUIRED_CHECKS not rendered"
if render "${base[@]}" --set controlApi.modelSaveRequiredChecks=fleet-ci >/dev/null 2>&1; then fail "schema accepted non-array modelSaveRequiredChecks"; fi
if render "${base[@]}" --set-json 'controlApi.modelSaveRequiredChecks=[""]' >/dev/null 2>&1; then fail "schema accepted empty item in modelSaveRequiredChecks"; fi
if render "${base[@]}" --set-json 'controlApi.modelSaveRequiredChecks=["   "]' >/dev/null 2>&1; then fail "schema accepted whitespace-only item in modelSaveRequiredChecks"; fi
if render "${base[@]}" --set-json 'controlApi.modelSaveRequiredChecks=["a,b"]' >/dev/null 2>&1; then fail "schema accepted comma in modelSaveRequiredChecks item"; fi

# Read-only observer MCP tokens: off by default (no env); true renders OBSERVER_TOKENS_ENABLED=true.
# observerTokens.handoffEnabled also defaults off and requires observerTokens.enabled=true.
render "${base[@]}" > "$out"
! grep -q 'name: OBSERVER_TOKENS_ENABLED' "$out" || fail "OBSERVER_TOKENS_ENABLED rendered by default"
! grep -q 'name: OBSERVER_HANDOFF_ENABLED' "$out" || fail "OBSERVER_HANDOFF_ENABLED rendered by default"
render "${base[@]}" --set observerTokens.handoffEnabled=true > "$out"
! grep -q 'name: OBSERVER_HANDOFF_ENABLED' "$out" || fail "OBSERVER_HANDOFF_ENABLED rendered when observerTokens.enabled is false"
render "${base[@]}" --set observerTokens.enabled=true > "$out"
grep -A1 'name: OBSERVER_TOKENS_ENABLED' "$out" | grep -q 'value: "true"' || fail "OBSERVER_TOKENS_ENABLED=true not rendered"
! grep -q 'name: OBSERVER_HANDOFF_ENABLED' "$out" || fail "OBSERVER_HANDOFF_ENABLED rendered without observerTokens.handoffEnabled=true"
render "${base[@]}" --set observerTokens.enabled=true --set observerTokens.handoffEnabled=true --set observerTokens.handoffTarget=hub-agent --set observerTokens.handoffMaxExchanges=3 > "$out"
grep -A1 'name: OBSERVER_HANDOFF_ENABLED' "$out" | grep -q 'value: "true"' || fail "OBSERVER_HANDOFF_ENABLED=true not rendered"
grep -A1 'name: OBSERVER_HANDOFF_TARGET' "$out" | grep -q 'value: "hub-agent"' || fail "OBSERVER_HANDOFF_TARGET=hub-agent not rendered"
grep -A1 'name: OBSERVER_HANDOFF_MAX_EXCHANGES' "$out" | grep -q 'value: "3"' || fail "OBSERVER_HANDOFF_MAX_EXCHANGES=3 not rendered"
if render "${base[@]}" --set observerTokens.enabled=sometimes >/dev/null 2>&1; then fail "schema accepted a non-boolean observerTokens.enabled"; fi
if render "${base[@]}" --set observerTokens.handoffTarget=spoke >/dev/null 2>&1; then fail "schema accepted an unknown observerTokens.handoffTarget"; fi
if render "${base[@]}" --set observerTokens.handoffMaxExchanges=5 >/dev/null 2>&1; then fail "schema accepted out-of-range observerTokens.handoffMaxExchanges"; fi

# Hub-mediated cross-spoke handoffs (#2266): off by default (no env); true renders SPOKE_HANDOFFS_ENABLED + ROUTES.
render "${base[@]}" > "$out"
! grep -q 'name: SPOKE_HANDOFFS_ENABLED' "$out" || fail "SPOKE_HANDOFFS_ENABLED rendered by default"
render "${base[@]}" \
  --set spokeHandoffs.enabled=true \
  --set 'spokeHandoffs.routes[0].from=maint-spoke' \
  --set 'spokeHandoffs.routes[0].to[0]=hub-admin-a' > "$out"
grep -A1 'name: SPOKE_HANDOFFS_ENABLED' "$out" | grep -q 'value: "true"' || fail "SPOKE_HANDOFFS_ENABLED=true not rendered"
grep -A1 'name: SPOKE_HANDOFFS_ROUTES' "$out" | grep -q 'maint-spoke' || fail "SPOKE_HANDOFFS_ROUTES not rendered"
if render "${base[@]}" --set spokeHandoffs.enabled=sometimes >/dev/null 2>&1; then fail "schema accepted a non-boolean spokeHandoffs.enabled"; fi

# Standard Remote MCP Server Integrations (U3): off by default; true renders REMOTE_MCP_ENABLED + ALLOWED_HOSTS.
render "${base[@]}" > "$out"
! grep -q 'name: REMOTE_MCP_ENABLED' "$out" || fail "REMOTE_MCP_ENABLED rendered by default"
render "${base[@]}" \
  --set remoteMcp.enabled=true \
  --set 'remoteMcp.allowedHosts[0]=api.githubcopilot.com' > "$out"
grep -A1 'name: REMOTE_MCP_ENABLED' "$out" | grep -q 'value: "true"' || fail "REMOTE_MCP_ENABLED=true not rendered"
grep -A1 'name: REMOTE_MCP_ALLOWED_HOSTS' "$out" | grep -q 'api.githubcopilot.com' || fail "REMOTE_MCP_ALLOWED_HOSTS not rendered"
! grep -q 'name: REMOTE_MCP_ALLOW_WRITE_TOOLS' "$out" || fail "REMOTE_MCP_ALLOW_WRITE_TOOLS rendered by default"
if render "${base[@]}" --set remoteMcp.enabled=sometimes >/dev/null 2>&1; then fail "schema accepted a non-boolean remoteMcp.enabled"; fi

if render "${base[@]}" --set controlApi.sitePublish.acme.publisher=x >/dev/null 2>&1; then fail "schema accepted an unknown sitePublish key"; fi
if render "${base[@]}" --set 'controlApi.sitePublish.acme.publishers[0].identity=a@b.example' --set 'controlApi.sitePublish.acme.publishers[0].msteamsAadObjectId=nope' >/dev/null 2>&1; then fail "schema accepted a malformed object id"; fi
pass
