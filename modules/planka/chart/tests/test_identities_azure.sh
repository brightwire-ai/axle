#!/usr/bin/env bash
# identities.sh on azure (plan unit A1c): persona keys go to Key Vault through scripts/secret-store.sh under their
# in-vault names (names.js: slug dropped on a spoke, kept for the hub's own int-- names, KEY with dashes), tagged
# axle-name=<logical name>, with an Entra token for the vault scope; idempotent, the tenant-key guard reads the vault,
# a 403 names the Key Vault role, and nothing secret is printed. Runs against fake_planka_sm.py (Planka + Entra + KV).
source "$(dirname "$0")/lib.sh"
SCRIPT="${CHART_DIR}/scripts/identities.sh"
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
roster=$(mktemp); out=$(mktemp); fed=$(mktemp); trap 'rm -f "$roster" "$out" "$fed"; kill $(jobs -p) 2>/dev/null || true' EXIT
printf 'header.payload.signature' > "$fed"
cat > "$roster" <<'JSON'
{"personas": ["default"], "emailDomain": "boards.alpha.spokes.example.com", "seedTemplates": false}
JSON
run_hook() { # $1 port, $2 slug, rest extra env
  env -u SECRETS_PROJECT_ID PLANKA_URL="http://127.0.0.1:$1" PLANKA_ADMIN_EMAIL=axle-admin@boards.example PLANKA_ADMIN_PASSWORD=admin-secret \
      TENANT_SLUG="$2" ROSTER_FILE="$roster" AXLE_CLOUD_PROVIDER=azure AZURE_TENANT_ID=00000000-0000-0000-0000-000000000000 \
      AZURE_CLIENT_ID=11111111-1111-1111-1111-111111111111 AZURE_FEDERATED_TOKEN_FILE="$fed" AZURE_AUTHORITY_HOST="http://127.0.0.1:$1" \
      AXLE_KEYVAULT_URL="http://127.0.0.1:$1/kv/" HOME=/tmp "${@:3}" bash "$SCRIPT" > "$out" 2>&1
}
state() { curl -fsS "http://127.0.0.1:$1/__state"; }
counter() { state "$1" | jq -r --arg k "$2" '.counters[$k] // 0'; }
no_leak() {
  for k in $(state "$1" | jq -r '.issued_keys[]'); do ! grep -q -- "$k" "$out" || fail "API key printed by the hook ($2)"; done
  ! grep -qE 'FAKEKEY|admin-secret|FAKE-AZ-TOKEN|FAKE-ACCESS-TOKEN|header\.payload' "$out" || fail "credential-looking string in hook output ($2)"
}

# A. spoke alpha: two keys under in-vault names in the tenant vault; second run writes nothing.
start_fake
run_hook "$P" alpha || { cat "$out"; fail "first azure run failed"; }
no_leak "$P" "first run"
assert_eq "$(counter "$P" kv.set)" 2 "one Key Vault write per persona plus coding-agent"
assert_eq "$(counter "$P" sm.addVersion)" 0 "no Secret Manager call on azure"
python3 - "$(state "$P")" <<'PY' || fail "Key Vault state after the first run"
import json, sys
s = json.loads(sys.argv[1])
kv = s["kv"]
assert sorted(kv) == ["int--planka--CODING-AGENT-API-KEY", "int--planka--DEFAULT-API-KEY"], sorted(kv)
for name, logical in (("int--planka--DEFAULT-API-KEY", "int--planka--alpha--DEFAULT_API_KEY"),
                      ("int--planka--CODING-AGENT-API-KEY", "int--planka--alpha--CODING_AGENT_API_KEY")):
    v = kv[name][-1]
    assert v["value"].startswith("FAKEKEY-") and v["contentType"] == "text/plain", (name, v["contentType"])
    assert v["tags"] == {"axle-name": logical, "axle-managed-by": "module-planka"}, v["tags"]
assert s["scopes"] and all(x == "https://vault.azure.net/.default" for x in s["scopes"]), s["scopes"]
PY
grep -q 'key for default stored as int--planka--DEFAULT-API-KEY/versions/v1' "$out" || { cat "$out"; fail "log names the in-vault secret and version"; }
run_hook "$P" alpha || { cat "$out"; fail "second azure run failed"; }
assert_eq "$(counter "$P" kv.set)" 2 "second run keeps both keys"
stop_fake

# B. hub: the hub's own int-- names keep the slug (platform vault, names.js DEFAULT_HUB_SLUG).
start_fake
run_hook "$P" hub || { cat "$out"; fail "hub azure run failed"; }
assert_eq "$(state "$P" | jq -r '.kv | keys | sort | join(",")')" "int--planka--hub--CODING-AGENT-API-KEY,int--planka--hub--DEFAULT-API-KEY" "hub names keep the slug"
stop_fake

# C. tenant-key guard through the vault: the persona that owns int--planka--alpha--API_KEY shares it, no mint.
start_fake FAKE_USERS=default:default@boards.alpha.spokes.example.com:boardUser FAKE_API_KEYS="default:tenant-key-value" \
  FAKE_KV_VALUES="int--planka--API-KEY:tenant-key-value"
run_hook "$P" alpha || { cat "$out"; fail "guard run failed"; }
assert_eq "$(state "$P" | jq -r '.kv["int--planka--DEFAULT-API-KEY"][-1].value')" "tenant-key-value" "the tenant key owner shares the tenant key"
assert_eq "$(counter "$P" apiKey.create)" 1 "only coding-agent is minted"
! grep -q tenant-key-value "$out" || fail "tenant key printed"
stop_fake

# D. a 403 names the Key Vault role; no vault URL is refused.
start_fake FAKE_KV_DENY=int--planka--DEFAULT-API-KEY
if run_hook "$P" alpha; then fail "a denied vault must fail the hook"; fi
grep -q 'permission denied for the module identity (Key Vault Secrets Officer on http://127.0.0.1:[0-9]*/kv' "$out" || { cat "$out"; fail "403 names the role"; }
if run_hook "$P" alpha AXLE_KEYVAULT_URL=; then fail "no vault URL must fail"; fi
grep -q 'AXLE_KEYVAULT_URL is required on azure' "$out" || { cat "$out"; fail "missing vault URL is named"; }
stop_fake
pass
