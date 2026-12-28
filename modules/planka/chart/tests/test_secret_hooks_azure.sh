#!/usr/bin/env bash
# projects.sh (private projects) and human-admins.sh (humanAdmins.apiKeys) on azure (plan unit A1c): the owner persona's
# key is read from Key Vault and the human keys are written there, under names.js in-vault names with the axle-name tag,
# through scripts/secret-store.sh; no Secret Manager call, no credential printed. fake_planka_sm.py plays Planka,
# Entra and Key Vault.
source "$(dirname "$0")/lib.sh"
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
cfg=$(mktemp); out=$(mktemp); fed=$(mktemp); trap 'rm -f "$cfg" "$out" "$fed"; kill $(jobs -p) 2>/dev/null || true' EXIT
printf 'header.payload.signature' > "$fed"
azure_env() { # $1 port, $2 slug
  printf '%s\n' AXLE_CLOUD_PROVIDER=azure AZURE_TENANT_ID=00000000-0000-0000-0000-000000000000 \
    AZURE_CLIENT_ID=11111111-1111-1111-1111-111111111111 AZURE_FEDERATED_TOKEN_FILE="$fed" \
    AZURE_AUTHORITY_HOST="http://127.0.0.1:$1" AXLE_KEYVAULT_URL="http://127.0.0.1:$1/kv" TENANT_SLUG="$2"
}
run() { # $1 script, $2 port, $3 slug
  local -a e; mapfile -t e < <(azure_env "$2" "$3")
  env -u SECRETS_PROJECT_ID PLANKA_URL="http://127.0.0.1:$2" PLANKA_ADMIN_EMAIL=axle-admin@boards.example PLANKA_ADMIN_PASSWORD=admin-secret \
      CONFIG_FILE="$cfg" HOME=/tmp "${e[@]}" bash "${CHART_DIR}/scripts/$1" > "$out" 2>&1
}
state() { curl -fsS "http://127.0.0.1:$1/__state"; }

# A. private project: the owner persona's key comes from int--planka--COACH-ONE-API-KEY in the tenant vault.
cat > "$cfg" <<'JSON'
{"projects": [], "privateProjects": [{"name": "Coaching — Owner", "owner": "coach-one", "humans": [], "humanRole": "editor"}],
 "boardRole": "editor", "emailDomain": "boards.alpha.spokes.example.com"}
JSON
start_fake FAKE_USERS="coach_one:coach_one@boards.alpha.spokes.example.com:projectOwner" FAKE_API_KEYS="coach_one:PKEY-one" \
  FAKE_KV_VALUES="int--planka--COACH-ONE-API-KEY:PKEY-one"
run projects.sh "$P" alpha || { cat "$out"; fail "private projects on azure failed"; }
! grep -qE 'PKEY-|admin-secret|FAKE-AZ-TOKEN|FAKE-ACCESS-TOKEN' "$out" || fail "credential in projects output"
python3 - "$(state "$P")" <<'PY' || fail "private project state"
import json, sys
s = json.loads(sys.argv[1]); uid = next(u["id"] for u in s["users"] if u["username"] == "coach_one")
assert s["counters"].get(f"projects.create.by.{uid}") == 1, s["counters"]
assert s["counters"].get("kv.get") == 1 and not s["counters"].get("sm.access"), s["counters"]
PY
stop_fake

# B. human keys on the hub: int--planka--hub--* keep the slug (platform vault); the tenant key owner is skipped.
cat > "$cfg" <<'JSON'
{"humans": [{"email": "Owner@Example.com", "username": "owner", "name": "Example Owner"},
            {"email": "second@example.com", "username": "second", "name": "Second Admin"}],
 "managerPersonas": [], "createMissing": false, "shareAdminProjects": true, "boardRole": "",
 "apiKeys": true, "ssoRoles": false, "ssoAdminRoles": "", "emailDomain": "boards.example.com", "privateProjects": []}
JSON
start_fake FAKE_USERS="owner:owner@example.com:admin,second:second@example.com:admin" FAKE_API_KEYS="owner:tenant-key-value" \
  FAKE_KV_VALUES="int--planka--hub--API-KEY:tenant-key-value" FAKE_PROJECTS="Axle platform:shared:0"
run human-admins.sh "$P" hub || { cat "$out"; fail "human keys on azure failed"; }
! grep -qE 'tenant-key-value|FAKEKEY|admin-secret|FAKE-AZ-TOKEN' "$out" || fail "credential in human-admins output"
grep -q 'owns int--planka--hub--API_KEY' "$out" || { cat "$out"; fail "tenant-key owner was not skipped"; }
python3 - "$(state "$P")" <<'PY' || fail "human key state"
import json, sys
s = json.loads(sys.argv[1]); kv = s["kv"]
second = next(u["id"] for u in s["users"] if u["username"] == "second")
assert sorted(kv) == ["int--planka--hub--API-KEY", "int--planka--hub--HUMAN-SECOND-27B67768-API-KEY"], sorted(kv)
v = kv["int--planka--hub--HUMAN-SECOND-27B67768-API-KEY"]
assert len(v) == 1 and v[0]["value"].startswith("FAKEKEY-" + second), v
assert v[0]["tags"]["axle-name"] == "int--planka--hub--HUMAN_SECOND_27B67768_API_KEY", v[0]["tags"]
assert not s["counters"].get("sm.addVersion"), s["counters"]
PY
run human-admins.sh "$P" hub || { cat "$out"; fail "second human keys run failed"; }
assert_eq "$(state "$P" | jq -r '.counters["kv.set"]')" 1 "the second run keeps the key"
stop_fake
pass
