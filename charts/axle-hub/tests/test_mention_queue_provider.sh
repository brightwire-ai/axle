#!/usr/bin/env bash
# The work queue can run without Mattermost. The mention intake still needs Mattermost.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
DIGEST=sha256:1111111111111111111111111111111111111111111111111111111111111111
OPS='19:hubops0123456789@thread.tacv2'
base=(--set controlApi.enabled=true --set "controlApi.image=registry.example.com/axle/control-api@$DIGEST"
  --set controlApi.db.host=10.0.0.5 --set keycloak.hostname=auth.example.test
  --set mcpAxle.enabled=true --set "mcpAxle.image=registry.example.com/axle/mcp-axle@$DIGEST" --set mcpAxle.hostname=mcp.example.test)
teams=(--set controlApi.chat.provider=teams
  --set controlApi.chat.teams.serviceUrl=https://smba.trafficmanager.net/emea/
  --set-string "controlApi.chat.teams.opsConversationId=$OPS"
  --set controlApi.chat.teams.teamId=00000000-0000-4000-8000-000000000001 --set controlApi.chat.teams.hubHostname=hub.example.test)

# Teams, mention router left off: the render succeeds and the queue flag stays false.
# Hub chat tools default read-only when the fleet does not set them.
render "${base[@]}" "${teams[@]}" > "$tmp/teams.yaml"
python3 - "$tmp/teams.yaml" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["MCP_AXLE_HUB_CHAT_PROVIDER"] == "teams"
assert env["MCP_AXLE_HUB_CHAT_ENABLED"] == "true", env["MCP_AXLE_HUB_CHAT_ENABLED"]
assert env["MCP_AXLE_HUB_CHAT_ALLOW_WRITES"] == "false"
assert env["MCP_AXLE_MENTION_QUEUE_ENABLED"] == "false"
assert env["MCP_AXLE_RUNNERS_ENABLED"] == "true"
assert env["MCP_AXLE_RUNNERS_ALLOW_WRITES"] == "false"
ca = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
names = [e["name"] for e in ca["spec"]["template"]["spec"]["containers"][0]["env"]]
assert "MENTION_ROUTER_ENABLED" not in names
assert "MENTION_ROUTER_RULES" not in names
print("teams render ok")
PY

# Mattermost with the router on: the queue is wired and the MCP flag is true.
render "${base[@]}" --set chat.enabled=true --set chat.database.host=10.0.0.5 --set mentionRouter.enabled=true \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","mention":"hub-admin-assistant","route":{"type":"queue"}}]' \
  > "$tmp/mm.yaml"
python3 - "$tmp/mm.yaml" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
edge = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
env = {e["name"]: e.get("value") for e in edge["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["MCP_AXLE_MENTION_QUEUE_ENABLED"] == "true"
assert "MCP_AXLE_HUB_CHAT_ENABLED" not in env
ca = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
cenv = {e["name"]: e.get("value") for e in ca["spec"]["template"]["spec"]["containers"][0]["env"]}
assert cenv["MENTION_ROUTER_ENABLED"] == "true"
print("mattermost mention queue ok")
PY

# The independent queue renders on Teams and none, including an opted-in door.
for provider in teams none; do
  render "${base[@]}" "${teams[@]}" --set "controlApi.chat.provider=$provider" \
    --set assistantQueue.enabled=true --set assistantQueue.queue.maxWaitSeconds=0 \
    --set-json 'assistantQueue.doors={"fixture":{"enabled":true,"responders":[{"name":"poller","priority":1,"route":"queue","kinds":["turn"]}]}}' \
    > "$tmp/assistant-$provider.yaml"
done
python3 - "$tmp/assistant-teams.yaml" "$tmp/assistant-none.yaml" <<'PYCODE'
import json, sys, yaml
for path in sys.argv[1:]:
    docs = [d for d in yaml.safe_load_all(open(path)) if d]
    def env(name):
        dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == name)
        return {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
    ca = env("control-api")
    assert ca["ASSISTANT_QUEUE_ENABLED"] == "true"
    assert ca["ASSISTANT_QUEUE_MAX_WAIT_SECONDS"] == "0"
    assert json.loads(ca["ASSISTANT_QUEUE_DOORS"])["fixture"]["responders"][0]["kinds"] == ["turn"]
    assert "MENTION_ROUTER_ENABLED" not in ca
    assert env("mcp-axle")["MCP_AXLE_MENTION_QUEUE_ENABLED"] == "true"
print("independent assistant queue renders ok")
PYCODE

# Explicitly off and omitted have identical deployment env, with no new env keys.
render "${base[@]}" "${teams[@]}" --set assistantQueue.enabled=false > "$tmp/off.yaml"
python3 - "$tmp/teams.yaml" "$tmp/off.yaml" <<'PYCODE'
import sys, yaml
def envs(path):
    return {d["metadata"]["name"]: d["spec"]["template"]["spec"]["containers"][0]["env"]
            for d in yaml.safe_load_all(open(path)) if d and d["kind"] == "Deployment"
            and d["metadata"]["name"] in ["control-api", "mcp-axle"]}
assert envs(sys.argv[1]) == envs(sys.argv[2])
for env in envs(sys.argv[1]).values():
    assert not any(e["name"].startswith("ASSISTANT_QUEUE_") for e in env)
print("default env unchanged")
PYCODE

# A standalone door wires the existing signing secret and only its own secret refs.
render "${base[@]}" "${teams[@]}" --set assistantQueue.enabled=true \
  --set-json 'assistantQueue.doors={"fixture":{"enabled":true,"responders":[{"name":"webhook","priority":1,"route":{"type":"webhook","urlSecretKey":"DOOR_URL","authHeader":{"secretKey":"DOOR_AUTH"}},"kinds":["turn"]}]}}' \
  > "$tmp/webhook.yaml"
python3 - "$tmp/webhook.yaml" <<'PYCODE'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
ca = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e for e in ca["spec"]["template"]["spec"]["containers"][0]["env"]}
for name in ["MENTION_ROUTER_SIGNING_SECRET", "DOOR_URL", "DOOR_AUTH"]:
    assert env[name]["valueFrom"]["secretKeyRef"]["key"] == name
assert "MENTION_ROUTER_WEBHOOK_TOKEN" not in env
secret = next(d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "control-api-mention-router")
assert {e["secretKey"] for e in secret["spec"]["data"]} == {"MENTION_ROUTER_SIGNING_SECRET", "DOOR_URL", "DOOR_AUTH"}
print("door webhook secret wiring ok")
PYCODE

# Independent queue config must still name a running control API.
if render --set assistantQueue.enabled=true >"$tmp/no-api.yaml" 2>"$tmp/no-api.err"; then
  fail "assistantQueue without controlApi.enabled must not render"
fi
grep -q 'assistantQueue.enabled requires controlApi.enabled' "$tmp/no-api.err" || fail "expected a control API validation message"

# Teams with the router on: a clear validation failure, not a template error.
# The queue flag does not lift that rule: the same failure with assistantQueue on or off.
router_on_teams_fails() {
  if render "${base[@]}" "${teams[@]}" --set mentionRouter.enabled=true "$@" >"$tmp/bad.yaml" 2>"$tmp/err"; then
    fail "Teams with mentionRouter.enabled must not render ($*)"
  fi
  grep -q 'Mattermost-only' "$tmp/err" || fail "expected a Mattermost-only validation message in: $(cat "$tmp/err")"
  grep -q 'Set mentionRouter.enabled false' "$tmp/err" || fail "expected the fix in the validation message: $(cat "$tmp/err")"
}
router_on_teams_fails
router_on_teams_fails --set assistantQueue.enabled=true

# Turn identity, quotas, and assistant-account refusal are fleet settings.
render "${base[@]}" "${teams[@]}" --set assistantQueue.enabled=true \
  --set-json 'assistantQueue.doors={"fixture":{"enabled":true,"clientId":"fixture-client","audience":"fixture-audience"}}' \
  --set-json 'assistantQueue.assistantAccounts=["human:assistant@example.test"]' \
  --set assistantQueue.limits.turnsPerDay=9 > "$tmp/turn-settings.yaml"
python3 - "$tmp/turn-settings.yaml" <<'PY'
import json, sys, yaml
objects = list(yaml.safe_load_all(open(sys.argv[1])))
ca = next(o for o in objects if o and o.get('kind') == 'Deployment' and o['metadata']['name'].endswith('control-api'))
env = {e['name']: e.get('value') for e in ca['spec']['template']['spec']['containers'][0]['env']}
door = json.loads(env['ASSISTANT_QUEUE_DOORS'])['fixture']
assert door['clientId'] == 'fixture-client' and door['audience'] == 'fixture-audience'
assert json.loads(env['ASSISTANT_QUEUE_ASSISTANT_ACCOUNTS']) == ['human:assistant@example.test']
assert env['ASSISTANT_QUEUE_TURNS_PER_DAY'] == '9'
assert env['ASSISTANT_QUEUE_TURNS_PER_MINUTE'] == '6'
assert env['ASSISTANT_QUEUE_MAX_QUEUE_SECONDS'] == '900'
assert env['ASSISTANT_QUEUE_MAX_TURN_SECONDS'] == '900'
assert env['ASSISTANT_QUEUE_CONVERSATION_MESSAGES'] == '20'
assert env['ASSISTANT_QUEUE_CONVERSATION_CHARACTERS'] == '32000'
assert env['ASSISTANT_QUEUE_MAX_FILES'] == '5'
assert env['ASSISTANT_QUEUE_MAX_FILE_BYTES'] == '26214400'
PY
if render "${base[@]}" --set assistantQueue.enabled=true --set assistantQueue.limits.turnsPerMinute=7 > "$tmp/bad-limit.yaml" 2> "$tmp/bad-limit.err"; then
  fail "assistant turn limits cannot exceed defaults"
fi
if render "${base[@]}" --set assistantQueue.enabled=true --set assistantQueue.doors.fixture.enabled=true --set 'assistantQueue.doors.fixture.clientId=bad client' > "$tmp/bad-client.yaml" 2> "$tmp/bad-client.err"; then
  fail "malformed door client must not render"
fi

# Opt-in bounded pending queue wait up to 1800s and active turn limit up to 3600s.
render "${base[@]}" "${teams[@]}" --set assistantQueue.enabled=true \
  --set assistantQueue.limits.maxQueueSeconds=1800 \
  --set assistantQueue.limits.maxTurnSeconds=3600 \
  --set-json 'assistantQueue.doors={"fixture":{"enabled":true,"clientId":"fixture-client","audience":"fixture-audience"}}' \
  > "$tmp/extended-queue-wait.yaml"
python3 - "$tmp/extended-queue-wait.yaml" <<'PY'
import sys, yaml
objects = list(yaml.safe_load_all(open(sys.argv[1])))
ca = next(o for o in objects if o and o.get('kind') == 'Deployment' and o['metadata']['name'].endswith('control-api'))
env = {e['name']: e.get('value') for e in ca['spec']['template']['spec']['containers'][0]['env']}
assert env['ASSISTANT_QUEUE_MAX_QUEUE_SECONDS'] == '1800', env['ASSISTANT_QUEUE_MAX_QUEUE_SECONDS']
assert env['ASSISTANT_QUEUE_MAX_TURN_SECONDS'] == '3600', env['ASSISTANT_QUEUE_MAX_TURN_SECONDS']
print("extended maxQueueSeconds=1800 maxTurnSeconds=3600 chart render ok")
PY
if render "${base[@]}" --set assistantQueue.enabled=true --set assistantQueue.limits.maxQueueSeconds=1801 > "$tmp/bad-queue-hi.yaml" 2> "$tmp/bad-queue-hi.err"; then
  fail "assistantQueue.limits.maxQueueSeconds above 1800 must fail schema validation"
fi
if render "${base[@]}" --set assistantQueue.enabled=true --set assistantQueue.limits.maxQueueSeconds=0 > "$tmp/bad-queue-lo.yaml" 2> "$tmp/bad-queue-lo.err"; then
  fail "assistantQueue.limits.maxQueueSeconds below 1 must fail schema validation"
fi
if render "${base[@]}" --set assistantQueue.enabled=true --set assistantQueue.limits.maxTurnSeconds=3601 > "$tmp/bad-turn-hi.yaml" 2> "$tmp/bad-turn-hi.err"; then
  fail "assistantQueue.limits.maxTurnSeconds above 3600 must fail schema validation"
fi
pass
