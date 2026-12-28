#!/usr/bin/env bash
# humanAdmins.apiKeys: mint HUMAN_<LOCAL>_<HASH>_API_KEY, never the tenant key owner, never print the key.
source "$(dirname "$0")/lib.sh"
SCRIPT="${CHART_DIR}/scripts/human-admins.sh"
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
cfg=$(mktemp); out=$(mktemp); trap 'rm -f "$cfg" "$out"; kill $(jobs -p) 2>/dev/null || true' EXIT
OWNER_SECRET=int--planka--hub--HUMAN_OWNER_C8CD3C64_API_KEY
SECOND_SECRET=int--planka--hub--HUMAN_SECOND_27B67768_API_KEY
TENANT_SECRET=int--planka--hub--API_KEY
cat > "$cfg" <<'JSON'
{"humans": [{"email": "Owner@Example.com", "username": "owner", "name": "Example Owner"},
            {"email": "second@example.com", "username": "second", "name": "Second Admin"}],
 "managerPersonas": [], "createMissing": false, "shareAdminProjects": true, "boardRole": "",
 "apiKeys": true, "ssoRoles": false, "ssoAdminRoles": "", "emailDomain": "boards.example.com",
 "privateProjects": []}
JSON
run_hook() {
  env PLANKA_URL="http://127.0.0.1:$1" PLANKA_ADMIN_EMAIL=axle-admin@boards.example PLANKA_ADMIN_PASSWORD=admin-secret \
      CONFIG_FILE="$cfg" HOME=/tmp TENANT_SLUG=hub SECRETS_PROJECT_ID=example-project \
      SECRET_PREFIX=int--planka--hub-- SM_URL="http://127.0.0.1:$1" METADATA_URL="http://127.0.0.1:$1" \
      bash "$SCRIPT" > "$out" 2>&1
}
start_fake \
  FAKE_USERS="owner:owner@example.com:admin,second:second@example.com:admin" \
  FAKE_API_KEYS="owner:tenant-key-value" \
  FAKE_SECRETS="${TENANT_SECRET},${OWNER_SECRET},${SECOND_SECRET}" \
  FAKE_SECRET_VALUES="${TENANT_SECRET}:tenant-key-value" \
  FAKE_PROJECTS="Axle platform:shared:0"
run_hook "$P" || { cat "$out"; fail "first key run failed"; }
! grep -qE 'tenant-key-value|FAKEKEY|admin-secret|FAKE-GCP-TOKEN|FAKE-ACCESS-TOKEN' "$out" || fail "credential in hook output"
grep -q 'owns int--planka--hub--API_KEY' "$out" || { cat "$out"; fail "tenant-key owner was not skipped"; }
python3 - "$(curl -fsS "http://127.0.0.1:$P/__state")" <<'PY' || fail "key state"
import json, sys, base64
s = json.loads(sys.argv[1])
owner = next(u["id"] for u in s["users"] if u["username"] == "owner")
second = next(u["id"] for u in s["users"] if u["username"] == "second")
assert s["counters"].get("apiKey.create") == 1, s["counters"]
assert all(not k.startswith("FAKEKEY-" + owner) for k in s["issued_keys"]), s["issued_keys"]
sec = s["secrets"]["int--planka--hub--HUMAN_SECOND_27B67768_API_KEY"]
assert len(sec) == 1 and base64.b64decode(sec[0]).decode().startswith("FAKEKEY-" + second), sec
assert s["secrets"]["int--planka--hub--HUMAN_OWNER_C8CD3C64_API_KEY"] == [], s["secrets"]
print("owner skipped, second minted")
PY
run_hook "$P" || { cat "$out"; fail "second key run failed"; }
python3 - "$(curl -fsS "http://127.0.0.1:$P/__state")" <<'PY' || fail "second run reminted"
import json, sys
s = json.loads(sys.argv[1])
assert s["counters"].get("apiKey.create") == 1, s["counters"]
print("second run kept the key")
PY
stop_fake
pass
