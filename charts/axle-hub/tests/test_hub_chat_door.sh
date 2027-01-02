#!/usr/bin/env bash
# Hub Chat door (HAA phase 4a):
#   1. control-api ingress NetworkPolicy admitting the hub Chat pod renders only when
#      assistantQueue.enabled and assistantQueue.doors.openwebui.enabled are both true.
#   2. Keycloak realm bootstrap permanently fixes both Spike S1 workarounds:
#      - hub Chat client gets its own audience (customAudiences, never control-api, PRD N13)
#        and oidc-amr-mapper (includeAmr) + AMR reference values on OTP executions;
#      - managed hub-chat-admins group is converged so Open WebUI admin status persists.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
DIGEST=sha256:1111111111111111111111111111111111111111111111111111111111111111
BASE=(--set controlApi.enabled=true
  --set "controlApi.image=registry.example.com/axle/control-api@$DIGEST"
  --set controlApi.db.host=10.0.0.5
  --set keycloak.hostname=auth.example.test)

# 1. Off by default and when either flag is false: no hub-chat NetworkPolicy, no hub-chat-admins group injected.
render "${BASE[@]}" > "$tmp/off.yaml"
render "${BASE[@]}" --set assistantQueue.enabled=true \
  --set-json 'assistantQueue.doors={"openwebui":{"enabled":false,"clientId":"hub-chat","audience":"assistant-openwebui"}}' \
  > "$tmp/door-off.yaml"
render "${BASE[@]}" --set assistantQueue.enabled=false \
  --set-json 'assistantQueue.doors={"openwebui":{"enabled":true,"clientId":"hub-chat","audience":"assistant-openwebui"}}' \
  > "$tmp/queue-off.yaml"

for f in "$tmp/off.yaml" "$tmp/door-off.yaml" "$tmp/queue-off.yaml"; do
  assert_not_grep 'axle-ingress-control-api-hub-chat' "$f" "hub-chat NetworkPolicy must stay absent when off ($f)"
  assert_not_grep 'axle-egress-keycloak-hub-chat' "$f" "keycloak hub-chat egress NetworkPolicy must stay absent when off ($f)"
done

python3 - "$tmp/off.yaml" "$tmp/door-off.yaml" <<'PY' || fail "off-flag NetworkPolicies and realms.json must match"
import json, sys, yaml
def extract(path):
    docs = [d for d in yaml.safe_load_all(open(path)) if d]
    nps = [d for d in docs if d["kind"] == "NetworkPolicy" and "control-api" in d["metadata"]["name"]]
    cm = next(d for d in docs if d["kind"] == "ConfigMap" and "realms.json" in d.get("data", {}))
    return nps, json.loads(cm["data"]["realms.json"])
n1, r1 = extract(sys.argv[1])
n2, r2 = extract(sys.argv[2])
assert n1 == n2, (n1, n2)
assert r1 == r2, "realms.json changed while door is off"
assert "hub-chat-admins" not in r1["hubRealm"]["groups"]
assert not any(c["clientId"] == "hub-chat" for c in r1["hubRealm"]["clients"])
print("off-flag policies and realms.json unchanged ok")
PY

# 2. Door enabled (with hub-chat declared in hubRealm.clients): NetworkPolicy + audience + AMR + hub-chat-admins.
cat > "$tmp/on-values.yaml" <<'YAML'
assistantQueue:
  enabled: true
  doors:
    openwebui:
      enabled: true
      clientId: hub-chat
      audience: assistant-openwebui
      responders:
        - name: poller
          priority: 1
          route: queue
          kinds: [turn]
keycloak:
  realmBootstrap:
    hubRealm:
      clients:
        - clientId: argocd
          secretName: keycloak-client-argocd
          redirectUris: []
          webOrigins: []
        - clientId: hub-chat
          secretName: keycloak-client-hub-chat
          namespace: hub
          redirectUris:
            - https://chat.example.test/oauth/oidc/callback
          webOrigins:
            - https://chat.example.test
YAML
render "${BASE[@]}" -f "$tmp/on-values.yaml" > "$tmp/on.yaml"

python3 - "$tmp/on.yaml" "$tmp" <<'PY' || fail "hub-chat door render contract"
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]

# NetworkPolicy admitting hub Chat pod to control-api
np = next((d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "axle-ingress-control-api-hub-chat"), None)
assert np is not None, "missing axle-ingress-control-api-hub-chat NetworkPolicy"
assert np["metadata"]["namespace"] == "platform"
assert np["spec"]["podSelector"] == {"matchLabels": {"app.kubernetes.io/name": "control-api"}}
assert np["spec"]["policyTypes"] == ["Ingress"]
assert np["spec"]["ingress"] == [{
    "from": [{
        "namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "hub"}},
        "podSelector": {"matchLabels": {"axle.dev/module": "open-webui", "axle.dev/component": "open-webui"}},
    }],
    "ports": [{"port": 8080, "protocol": "TCP"}],
}], np["spec"]["ingress"]

# Role in hub namespace exists for the client secret
roles = [d for d in docs if d["kind"] == "Role" and d["metadata"]["namespace"] == "hub"]
assert roles, "expected realm bootstrap Role in namespace hub"

# NetworkPolicy allowing Keycloak pods to reach Hub Chat back-channel logout endpoint
kc_eg = next((d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "axle-egress-keycloak-hub-chat"), None)
assert kc_eg is not None, "missing axle-egress-keycloak-hub-chat NetworkPolicy"
assert kc_eg["spec"]["egress"] == [{
    "to": [{
        "namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "hub"}},
        "podSelector": {"matchLabels": {"axle.dev/module": "open-webui", "axle.dev/component": "open-webui"}},
    }],
    "ports": [{"port": 8080, "protocol": "TCP"}],
}], kc_eg["spec"]["egress"]
ing = next(d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "axle-ingress-keycloak")
assert ing["spec"]["policyTypes"] == ["Ingress"], ing["spec"]["policyTypes"]

# Realm bootstrap ConfigMap: realms.json has hub-chat-admins + hub-chat with door audience & includeAmr
cm = next(d for d in docs if d["kind"] == "ConfigMap" and "realms.json" in d.get("data", {}))
open(f"{sys.argv[2]}/bootstrap.sh", "w").write(cm["data"]["bootstrap.sh"])
realms = json.loads(cm["data"]["realms.json"])
assert "hub-chat-admins" in realms["hubRealm"]["groups"], realms["hubRealm"]["groups"]
hc = next(c for c in realms["hubRealm"]["clients"] if c["clientId"] == "hub-chat")
assert hc["customAudiences"] == ["assistant-openwebui"], hc
assert "control-api" not in (hc.get("audiences") or []) and "control-api" not in (hc.get("customAudiences") or [])
assert hc["includeAmr"] is True, hc
assert hc["redirectUris"] == ["https://chat.example.test/oauth/oidc/callback"], hc
assert hc["namespace"] == "hub", hc
assert hc["backchannelLogoutUrl"] == "http://open-webui.hub.svc.cluster.local:8080/oauth/backchannel-logout", hc
print("hub-chat NetworkPolicy and realms.json ok")
PY

# 3. Door enabled without listing hub-chat in hubRealm.clients: still injects client, audience, AMR, and group.
render "${BASE[@]}" --set assistantQueue.enabled=true \
  --set-json 'assistantQueue.doors={"openwebui":{"enabled":true,"clientId":"hub-chat","audience":"assistant-openwebui","responders":[{"name":"poller","priority":1,"route":"queue","kinds":["turn"]}]}}' \
  > "$tmp/on-implicit.yaml"
python3 - "$tmp/on-implicit.yaml" <<'PY' || fail "implicit hub-chat realm injection failed"
import json, sys, yaml
cm = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "ConfigMap" and "realms.json" in d.get("data", {}))
realms = json.loads(cm["data"]["realms.json"])
assert "hub-chat-admins" in realms["hubRealm"]["groups"]
hc = next(c for c in realms["hubRealm"]["clients"] if c["clientId"] == "hub-chat")
assert hc["customAudiences"] == ["assistant-openwebui"]
assert hc["includeAmr"] is True
assert hc["namespace"] == "hub"
assert hc["backchannelLogoutUrl"] == "http://open-webui.hub.svc.cluster.local:8080/oauth/backchannel-logout", hc
print("implicit hub-chat realm injection ok")
PY

# 3a. A non-default Hub Chat port reaches both the Keycloak egress policy and the default back-channel URL.
render "${BASE[@]}" --set assistantQueue.enabled=true \
  --set-json 'assistantQueue.doors={"openwebui":{"enabled":true,"clientId":"hub-chat","audience":"assistant-openwebui","port":18080,"responders":[{"name":"poller","priority":1,"route":"queue","kinds":["turn"]}]}}' \
  > "$tmp/on-port.yaml" || fail "non-default hub chat port must pass schema"
python3 - "$tmp/on-port.yaml" <<'PY' || fail "non-default hub chat port render"
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
kc_eg = next(d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "axle-egress-keycloak-hub-chat")
assert kc_eg["spec"]["egress"][0]["ports"] == [{"port": 18080, "protocol": "TCP"}], kc_eg["spec"]["egress"]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and "realms.json" in d.get("data", {}))
hc = next(c for c in json.loads(cm["data"]["realms.json"])["hubRealm"]["clients"] if c["clientId"] == "hub-chat")
assert hc["backchannelLogoutUrl"] == "http://open-webui.hub.svc.cluster.local:18080/oauth/backchannel-logout", hc
print("non-default hub chat port ok")
PY

# 3b. Explicit backchannelLogoutUrl passes JSON Schema validation, is preserved, and rejects whitespace.
cat > "$tmp/explicit-backchannel.yaml" <<'YAML'
assistantQueue:
  enabled: true
  doors:
    openwebui:
      enabled: true
      clientId: hub-chat
      audience: assistant-openwebui
      responders:
        - name: poller
          priority: 1
          route: queue
          kinds: [turn]
keycloak:
  realmBootstrap:
    hubRealm:
      clients:
        - clientId: hub-chat
          secretName: keycloak-client-hub-chat
          namespace: hub
          redirectUris: [https://chat.example.test/oauth/oidc/callback]
          backchannelLogoutUrl: http://open-webui.hub.svc.cluster.local:8080/oauth/backchannel-logout
YAML
render "${BASE[@]}" -f "$tmp/explicit-backchannel.yaml" > "$tmp/explicit-bc.yaml" || fail "valid backchannelLogoutUrl must pass schema"
python3 - "$tmp/explicit-bc.yaml" <<'PY' || fail "explicit backchannelLogoutUrl mismatch"
import json, sys, yaml
cm = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "ConfigMap" and "realms.json" in d.get("data", {}))
hc = next(c for c in json.loads(cm["data"]["realms.json"])["hubRealm"]["clients"] if c["clientId"] == "hub-chat")
assert hc["backchannelLogoutUrl"] == "http://open-webui.hub.svc.cluster.local:8080/oauth/backchannel-logout", hc
print("explicit backchannelLogoutUrl schema + render ok")
PY
if render "${BASE[@]}" -f "$tmp/explicit-backchannel.yaml" \
  --set 'keycloak.realmBootstrap.hubRealm.clients[0].backchannelLogoutUrl=http://open-webui.hub.svc.cluster.local:8080/oauth/backchannel logout' \
  >/dev/null 2>"$tmp/bad-bc.err"; then
  fail "backchannelLogoutUrl with whitespace must fail schema"
fi
if render "${BASE[@]}" -f "$tmp/explicit-backchannel.yaml" \
  --set 'keycloak.realmBootstrap.hubRealm.clients[0].backchannelLogoutUrl=http://user:pass@open-webui.hub.svc.cluster.local:8080/oauth/backchannel-logout' \
  >/dev/null 2>"$tmp/userinfo-bc.err"; then
  fail "backchannelLogoutUrl with userinfo must fail schema"
fi
if render "${BASE[@]}" -f "$tmp/explicit-backchannel.yaml" \
  --set 'keycloak.realmBootstrap.hubRealm.clients[0].backchannelLogoutUrl=http://open-webui.hub.svc.cluster.local:18080/oauth/backchannel-logout' \
  >/dev/null 2>"$tmp/mismatch-bc.err"; then
  fail "backchannelLogoutUrl on a port the Keycloak egress policy does not allow must fail render"
fi

# 3c. Default back-channel URL matches the Hub Chat Service the open-webui chart renders.
OW_CHART="$CHART_DIR/../../modules/open-webui/chart"
OW_VALUES="$CHART_DIR/../../fleet-template/bootstrap/values/hub-chat.yaml"
"${HELM}" template hub-chat "$OW_CHART" -f "$OW_VALUES" \
  --set module.hostname=chat.hub.example.test \
  --set hub.pulsePublicUrl=https://pulse.hub.example.test \
  --set 'hub.frameAncestors[0]=https://pulse.hub.example.test' \
  --set platform.keycloak.url=https://auth.example.test \
  --set database.host=10.0.0.5 \
  --set 'network.database.cidrs[0]=10.0.0.5/32' \
  --set network.database.egress=true \
  --set 'network.keycloak.cidrs[0]=198.51.100.7/32' \
  --set sidecar.backupBucket=example-hub-backups \
  --set tools.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  > "$tmp/ow-hub.yaml" || fail "hub Chat chart must render for the Service contract"
python3 - "$tmp/ow-hub.yaml" "$tmp/on.yaml" <<'PY' || fail "back-channel URL must match the rendered Hub Chat Service"
import json, sys, yaml
ow = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
svc = next(d for d in ow if d["kind"] == "Service" and d["metadata"]["name"] == "open-webui")
port = next(p["port"] for p in svc["spec"]["ports"] if p["name"] == "http")
want = f"http://{svc['metadata']['name']}.{svc['metadata']['namespace']}.svc.cluster.local:{port}/oauth/backchannel-logout"
hub = [d for d in yaml.safe_load_all(open(sys.argv[2])) if d]
cm = next(d for d in hub if d["kind"] == "ConfigMap" and "realms.json" in d.get("data", {}))
hc = next(c for c in json.loads(cm["data"]["realms.json"])["hubRealm"]["clients"] if c["clientId"] == "hub-chat")
assert hc["backchannelLogoutUrl"] == want, (hc["backchannelLogoutUrl"], want)
eg = next(d for d in hub if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "axle-egress-keycloak-hub-chat")
assert eg["spec"]["egress"][0]["ports"] == [{"port": port, "protocol": "TCP"}], eg["spec"]["egress"]
print("back-channel URL matches rendered Hub Chat Service ok")
PY

# 3d. A non-default Open WebUI Service port must be paired with the same Hub door port.
"${HELM}" template hub-chat "$OW_CHART" -f "$OW_VALUES" \
  --set module.hostname=chat.hub.example.test \
  --set hub.pulsePublicUrl=https://pulse.hub.example.test \
  --set 'hub.frameAncestors[0]=https://pulse.hub.example.test' \
  --set platform.keycloak.url=https://auth.example.test \
  --set database.host=10.0.0.5 \
  --set 'network.database.cidrs[0]=10.0.0.5/32' \
  --set network.database.egress=true \
  --set 'network.keycloak.cidrs[0]=198.51.100.7/32' \
  --set sidecar.backupBucket=example-hub-backups \
  --set tools.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set openWebui.port=18080 \
  > "$tmp/ow-hub-port.yaml" || fail "hub Chat chart must render a non-default Service port"
render "${BASE[@]}" --set assistantQueue.enabled=true \
  --set-json 'assistantQueue.doors={"openwebui":{"enabled":true,"clientId":"hub-chat","audience":"assistant-openwebui","port":18080,"responders":[{"name":"poller","priority":1,"route":"queue","kinds":["turn"]}]}}' \
  > "$tmp/on-port-pair.yaml" || fail "paired hub chat port must render"
python3 - "$tmp/ow-hub-port.yaml" "$tmp/on-port-pair.yaml" "$tmp/on.yaml" <<'PY' || fail "non-default Hub Chat port pairing"
import json, sys, yaml
ow = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
svc = next(d for d in ow if d["kind"] == "Service" and d["metadata"]["name"] == "open-webui")
port = next(p["port"] for p in svc["spec"]["ports"] if p["name"] == "http")
assert port == 18080, port
want = f"http://{svc['metadata']['name']}.{svc['metadata']['namespace']}.svc.cluster.local:{port}/oauth/backchannel-logout"
paired = [d for d in yaml.safe_load_all(open(sys.argv[2])) if d]
cm = next(d for d in paired if d["kind"] == "ConfigMap" and "realms.json" in d.get("data", {}))
hc = next(c for c in json.loads(cm["data"]["realms.json"])["hubRealm"]["clients"] if c["clientId"] == "hub-chat")
assert hc["backchannelLogoutUrl"] == want, (hc["backchannelLogoutUrl"], want)
eg = next(d for d in paired if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "axle-egress-keycloak-hub-chat")
assert eg["spec"]["egress"][0]["ports"] == [{"port": port, "protocol": "TCP"}], eg["spec"]["egress"]
default_hub = [d for d in yaml.safe_load_all(open(sys.argv[3])) if d]
default_cm = next(d for d in default_hub if d["kind"] == "ConfigMap" and "realms.json" in d.get("data", {}))
default_hc = next(c for c in json.loads(default_cm["data"]["realms.json"])["hubRealm"]["clients"] if c["clientId"] == "hub-chat")
assert default_hc["backchannelLogoutUrl"] != want, default_hc["backchannelLogoutUrl"]
print("non-default Hub Chat port pairing ok")
PY

# 4. PRD N13 fail-closed guards: control-api as door audience or client audience must fail render.
if render "${BASE[@]}" --set assistantQueue.enabled=true \
  --set-json 'assistantQueue.doors={"openwebui":{"enabled":true,"clientId":"hub-chat","audience":"control-api","responders":[{"name":"poller","priority":1,"route":"queue","kinds":["turn"]}]}}' \
  >/dev/null 2>"$tmp/n13.err"; then
  fail "openwebui door audience=control-api must fail render (PRD N13)"
fi
grep -q 'not control-api' "$tmp/n13.err" || fail "expected PRD N13 message, got: $(cat "$tmp/n13.err")"

cat > "$tmp/bad-client.yaml" <<'YAML'
assistantQueue:
  enabled: true
  doors:
    openwebui:
      enabled: true
      clientId: hub-chat
      audience: assistant-openwebui
      responders:
        - name: poller
          priority: 1
          route: queue
          kinds: [turn]
keycloak:
  realmBootstrap:
    hubRealm:
      clients:
        - clientId: hub-chat
          secretName: keycloak-client-hub-chat
          namespace: hub
          audiences: [control-api]
          redirectUris: [https://chat.example.test/oauth/oidc/callback]
YAML
if render "${BASE[@]}" -f "$tmp/bad-client.yaml" >/dev/null 2>"$tmp/n13-client.err"; then
  fail "hub-chat client carrying control-api audience must fail render (PRD N13)"
fi
grep -q 'must not carry audience control-api' "$tmp/n13-client.err" || fail "expected client N13 error, got: $(cat "$tmp/n13-client.err")"

# 5. Execute ensure_client and ensure_otp_flow from bootstrap.sh against a stub Keycloak API.
bash -n "$tmp/bootstrap.sh" || fail "bootstrap.sh syntax error"
for fn in ensure_flow converge_executions ensure_otp_flow ensure_client; do
  sed -n "/^$fn() {\$/,/^}\$/p" "$tmp/bootstrap.sh" >> "$tmp/fns.sh"
  grep -q "^$fn() {\$" "$tmp/fns.sh" || fail "$fn missing from bootstrap.sh"
done

(
  WORK="$tmp/api"; mkdir -p "$WORK" "$tmp/state"
  echo '[]' > "$tmp/state/flows"
  : > "$tmp/calls"
  export TARGET_NAMESPACE=platform
  export KC_PUBLIC_URL=https://auth.example.test
  # shellcheck disable=SC2329
  log() { :; }
  # shellcheck disable=SC2329
  fail() { echo "stub fail: $*" >&2; exit 1; }
  # shellcheck disable=SC2329
  login() { :; }
  # shellcheck disable=SC2329
  expect() { [[ "$1" =~ ^($2)$ ]] || fail "$3: HTTP $1"; }
  # shellcheck disable=SC2329
  kubectl() { echo '{}'; }
  # shellcheck disable=SC2329
  api() {
    printf '%s %s\n' "$1" "$2" >> "$tmp/calls"
    local n m=$1 p=$2 body=${3:-}
    n=$(wc -l < "$tmp/calls" | tr -d ' ')
    [ -z "$body" ] || printf '%s' "$body" > "$tmp/body.$n"
    case "$m $p" in
      "GET /realms/hub/clients?clientId="*)
        if [ -f "$tmp/state/client" ]; then cat "$tmp/state/client" > "$WORK/out"; else echo '[]' > "$WORK/out"; fi
        echo 200 ;;
      "POST /realms/hub/clients")
        printf '%s' "$body" > "$tmp/last-client.json"
        printf '[{"id":"cid-1","clientId":"%s"}]' "$(jq -r .clientId <<<"$body")" > "$tmp/state/client"
        echo 201 ;;
      "PUT /realms/hub/clients/"*"/default-client-scopes/"*) echo 204 ;;
      "GET /realms/hub/clients/"*"/client-secret") echo '{"value":"s3cr3t"}' > "$WORK/out"; echo 200 ;;
      "GET /realms/hub/authentication/flows") cp "$tmp/state/flows" "$WORK/out"; echo 200 ;;
      "POST /realms/hub/authentication/flows")
        jq -c --arg id "f$n" --argjson b "$body" '. + [{id:$id, alias:$b.alias}]' "$tmp/state/flows" > "$tmp/state/flows.new" && mv "$tmp/state/flows.new" "$tmp/state/flows"
        echo '[]' > "$tmp/state/otp-execs"; echo 201 ;;
      "POST /realms/hub/authentication/flows/operator-otp/executions/execution")
        jq -c --arg id "e$n" --argjson b "$body" '. + [{id:$id, providerId:$b.provider}]' "$tmp/state/otp-execs" > "$tmp/state/x" && mv "$tmp/state/x" "$tmp/state/otp-execs"
        echo 201 ;;
      "GET /realms/hub/authentication/flows/operator-otp/executions") cp "$tmp/state/otp-execs" "$WORK/out"; echo 200 ;;
      "PUT /realms/hub/authentication/flows/operator-otp/executions") echo 204 ;;
      "POST /realms/hub/authentication/executions/"*"/config")
        printf '%s\n' "$body" >> "$tmp/otp-configs.jsonl"
        echo 201 ;;
      *) echo "unexpected $m $p" >&2; echo 500 ;;
    esac
  }
  # shellcheck disable=SC1091
  source "$tmp/fns.sh"

  # Case A: hub-chat with customAudiences + includeAmr (no requireOtp) + backchannelLogoutUrl
  ensure_client hub '{"clientId":"hub-chat","secretName":"keycloak-client-hub-chat","namespace":"hub","customAudiences":["assistant-openwebui"],"includeAmr":true,"backchannelLogoutUrl":"http://open-webui.hub.svc.cluster.local:8080/oauth/backchannel-logout","redirectUris":["https://chat.example.test/oauth/oidc/callback"]}' scope-groups
  cp "$tmp/last-client.json" "$tmp/client-a.json"

  # Pulse client: revoke offline tokens on logout even without a back-channel URL.
  rm -f "$tmp/state/client"
  ensure_client hub '{"clientId":"pulse","secretName":"keycloak-client-pulse","redirectUris":[]}' scope-groups
  cp "$tmp/last-client.json" "$tmp/client-pulse.json"

  # Case B: both requireOtp and includeAmr -> exactly one oidc-amr-mapper, and OTP executions get AMR refs
  rm -f "$tmp/state/client"
  ensure_client hub '{"clientId":"hub-chat-otp","secretName":"keycloak-client-hub-chat-otp","namespace":"hub","customAudiences":["assistant-openwebui"],"requireOtp":true,"includeAmr":true,"redirectUris":["https://chat.example.test/oauth/oidc/callback"]}' scope-groups
  cp "$tmp/last-client.json" "$tmp/client-b.json"
) || fail "ensure_client / ensure_otp_flow stub run failed"

python3 - "$tmp/client-a.json" "$tmp/client-b.json" "$tmp/otp-configs.jsonl" "$tmp/client-pulse.json" <<'PY' || fail "client mapper or OTP AMR assertions failed"
import json, sys

ca = json.load(open(sys.argv[1]))
mappers_a = ca["protocolMappers"]
aud_m = [m for m in mappers_a if m["protocolMapper"] == "oidc-audience-mapper"]
amr_m = [m for m in mappers_a if m["protocolMapper"] == "oidc-amr-mapper"]
assert len(aud_m) == 1 and aud_m[0]["config"]["included.custom.audience"] == "assistant-openwebui", aud_m
assert aud_m[0]["config"]["access.token.claim"] == "true" and aud_m[0]["config"]["id.token.claim"] == "false"
assert "included.client.audience" not in aud_m[0]["config"]
assert len(amr_m) == 1 and amr_m[0]["config"] == {"id.token.claim": "true", "access.token.claim": "true", "claim.name": "amr"}, amr_m
assert ca["attributes"]["backchannel.logout.url"] == "http://open-webui.hub.svc.cluster.local:8080/oauth/backchannel-logout", ca["attributes"]
assert ca["attributes"]["backchannel.logout.session.required"] == "true", ca["attributes"]
assert ca["attributes"]["backchannel.logout.revoke.offline.tokens"] == "true", ca["attributes"]
assert "authenticationFlowBindingOverrides" not in ca

cb = json.load(open(sys.argv[2]))
amr_b = [m for m in cb["protocolMappers"] if m["protocolMapper"] == "oidc-amr-mapper"]
assert len(amr_b) == 1, f"duplicate amr mapper when requireOtp and includeAmr both set: {amr_b}"
assert cb["authenticationFlowBindingOverrides"]["browser"]

cfgs = [json.loads(line) for line in open(sys.argv[3]) if line.strip()]
by_alias = {c["alias"]: c["config"] for c in cfgs}
assert by_alias["operator-otp-auth-username-password-form"] == {"default.reference.value": "pwd", "default.reference.maxAge": "86400"}, by_alias
assert by_alias["operator-otp-auth-otp-form"] == {"default.reference.value": "otp", "default.reference.maxAge": "86400"}, by_alias
pulse = json.load(open(sys.argv[4]))
assert pulse["attributes"]["backchannel.logout.revoke.offline.tokens"] == "true", pulse["attributes"]
print("ensure_client customAudiences + oidc-amr-mapper + operator-otp AMR config ok")
PY

# 6. Optional openwebui.hubAgents config renders into ASSISTANT_QUEUE_DOORS and rejects duplicate persona ids.
cat > "$tmp/hub-agents-values.yaml" <<'YAML'
assistantQueue:
  enabled: true
  doors:
    openwebui:
      enabled: true
      clientId: hub-chat
      audience: assistant-openwebui
      responders:
        - name: poller
          priority: 1
          route: queue
          kinds: [turn]
      hubAgents:
        enabled: true
        personas:
          - id: main
            name: Hub Main
            description: Hub coordinator agent
        limits:
          turnsPerMinute: 10
          turnsPerDay: 150
          maxTurnSeconds: 600
YAML
render "${BASE[@]}" -f "$tmp/hub-agents-values.yaml" > "$tmp/hub-agents.yaml"
python3 - "$tmp/hub-agents.yaml" <<'PY' || fail "hubAgents door render check failed"
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
doors = json.loads(env["ASSISTANT_QUEUE_DOORS"])
ha = doors["openwebui"]["hubAgents"]
assert ha["enabled"] is True, ha
assert ha["personas"] == [{"id": "main", "name": "Hub Main", "description": "Hub coordinator agent"}], ha
assert ha["limits"]["turnsPerMinute"] == 10 and ha["limits"]["maxTurnSeconds"] == 600, ha
print("assistantQueue.doors.openwebui.hubAgents render ok")
PY

cat > "$tmp/dup-personas.yaml" <<'YAML'
assistantQueue:
  enabled: true
  doors:
    openwebui:
      enabled: true
      clientId: hub-chat
      audience: assistant-openwebui
      responders:
        - name: poller
          priority: 1
          route: queue
          kinds: [turn]
      hubAgents:
        enabled: true
        personas:
          - id: main
          - id: main
YAML
if render "${BASE[@]}" -f "$tmp/dup-personas.yaml" >/dev/null 2>"$tmp/dup.err"; then
  fail "duplicate hubAgents persona ids must fail render"
fi
grep -q 'duplicates persona main' "$tmp/dup.err" || fail "expected duplicate persona error, got: $(cat "$tmp/dup.err")"

# Keycloak hub-chat egress is additive: platform default-deny still selects every
# platform pod for DNS and extraCidrs, so enabling the door does not isolate Keycloak.
PLATFORM_CHART="$(cd "$(dirname "$0")/../../axle-platform" && pwd)"
"${HELM}" template platform "${PLATFORM_CHART}" \
  --set 'platformNetwork.egress.extraCidrs[0].cidr=10.9.8.7/32' \
  --set 'platformNetwork.egress.extraCidrs[0].ports={5432}' \
  > "$tmp/platform.yaml"
python3 - "$tmp/on.yaml" "$tmp/platform.yaml" <<'PY' || fail "Keycloak must keep platform DNS and database egress when the hub-chat door is on"
import sys, yaml

def docs(path):
    return [d for d in yaml.safe_load_all(open(path)) if d]

hub = docs(sys.argv[1])
platform = docs(sys.argv[2])
kc = next(d for d in hub if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "axle-egress-keycloak-hub-chat")
assert kc["spec"]["podSelector"]["matchLabels"], kc["spec"]["podSelector"]
deny = next(d for d in platform if d["kind"] == "NetworkPolicy" and d["metadata"]["name"].endswith("-default-deny"))
assert deny["spec"]["podSelector"] == {}, deny["spec"]["podSelector"]
assert "Egress" in deny["spec"]["policyTypes"], deny["spec"]["policyTypes"]
dns = next(d for d in platform if d["kind"] == "NetworkPolicy" and d["metadata"]["name"].endswith("-egress-dns"))
assert dns["spec"]["podSelector"] == {}, dns["spec"]["podSelector"]
assert any(p.get("port") == 53 for rule in dns["spec"]["egress"] for p in rule.get("ports", [])), dns
db = next(d for d in platform if d["kind"] == "NetworkPolicy" and d["metadata"]["name"].endswith("-egress-cidr-0"))
assert db["spec"]["podSelector"] == {}, db["spec"]["podSelector"]
assert db["spec"]["egress"][0]["to"][0]["ipBlock"]["cidr"] == "10.9.8.7/32", db
print("keycloak hub-chat egress stays additive with platform DNS and extraCidrs")
PY

pass
