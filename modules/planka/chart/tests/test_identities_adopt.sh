#!/usr/bin/env bash
# identities.sh: roster `usernames` (adopt an existing Planka user for a persona instead of creating a
# duplicate) and `keepKeys` (never mint or write the key of a persona whose existing key is in use).
# Hub shape: persona main is the chief of staff, whose manually created user `chief` already holds the hub tenant
# key (Planka 2.1: one API key per user, so a mint would replace it). Fake Planka + Secret Manager +
# metadata server (fake_planka_sm.py), same harness as test_identities.sh.
source "$(dirname "$0")/lib.sh"
SCRIPT="${CHART_DIR}/scripts/identities.sh"
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
roster=$(mktemp); out=$(mktemp); trap 'rm -f "$roster" "$out"; kill $(jobs -p) 2>/dev/null || true' EXIT
run_hook() { # $1 port, rest extra env
  env PLANKA_URL="http://127.0.0.1:$1" PLANKA_ADMIN_EMAIL=axle-admin@boards.example PLANKA_ADMIN_PASSWORD=admin-secret \
      TENANT_SLUG=hub SECRETS_PROJECT_ID=example-project ROSTER_FILE="$roster" \
      SM_URL="http://127.0.0.1:$1" METADATA_URL="http://127.0.0.1:$1" HOME=/tmp "${@:2}" bash "$SCRIPT" > "$out" 2>&1
}
counter() { curl -fsS "http://127.0.0.1:$1/__state" | jq -r --arg k "$2" '.counters[$k] // 0'; }
no_key_leak() {
  for k in $(curl -fsS "http://127.0.0.1:$1/__state" | jq -r '.issued_keys[]'); do ! grep -q -- "$k" "$out" || fail "API key printed by the hook ($2)"; done
  ! grep -qE 'FAKEKEY|admin-secret|FAKE-GCP-TOKEN|FAKE-ACCESS-TOKEN' "$out" || fail "credential-looking string in hook output ($2)"
}
write_roster() { # $1 usernames json, $2 keepKeys json
  jq -cn --argjson u "$1" --argjson k "$2" \
    '{personas: ["main", "engineering", "reviewer", "coding-agent"], usernames: $u, keepKeys: $k,
      emailDomain: "boards.example.com", seedTemplates: false, templates: {}}' > "$roster"
}
# No MAIN container on purpose: a kept persona's secret is never read or written.
SECRETS='int--planka--hub--ENGINEERING_API_KEY,int--planka--hub--REVIEWER_API_KEY,int--planka--hub--CODING_AGENT_API_KEY'
USERS='chief:chief@people.example.com:admin,critic:critic@boards.example.com:boardUser'

# A. main -> chief (kept), reviewer -> critic (adopted, key minted under the persona's secret name).
write_roster '{"main":"chief","reviewer":"critic"}' '["main"]'
start_fake FAKE_SECRETS="$SECRETS" FAKE_USERS="$USERS"
run_hook "$P" || { cat "$out"; fail "adopt run failed"; }
no_key_leak "$P" "adopt run"
assert_eq "$(counter "$P" users.create)" 2 "only engineering and coding_agent are created (chief and critic adopted)"
assert_eq "$(counter "$P" apiKey.create)" 3 "keys for engineering, reviewer, coding-agent; none for main"
assert_eq "$(counter "$P" sm.addVersion)" 3 "three versions, none for main"
grep -q 'persona main: user chief adopted, key kept' "$out" || fail "kept persona not reported"
python3 - "$(curl -fsS "http://127.0.0.1:$P/__state")" <<'PY' || fail "state after adopt run"
import json, sys
s = json.loads(sys.argv[1])
names = [u["username"] for u in s["users"]]
assert names.count("chief") == 1 and "main" not in names, names                        # no duplicate for the chief of staff
assert names.count("critic") == 1 and "reviewer" not in names, names
assert {"engineering", "coding_agent"} <= set(names), names
assert {n: len(v) for n, v in s["secrets"].items()} == {
    "int--planka--hub--ENGINEERING_API_KEY": 1, "int--planka--hub--REVIEWER_API_KEY": 1, "int--planka--hub--CODING_AGENT_API_KEY": 1}, s["secrets"]
print("adopt state ok")
PY
# Second run and rotate: still nothing for main, nothing created.
run_hook "$P" || { cat "$out"; fail "second adopt run failed"; }
assert_eq "$(counter "$P" apiKey.create)" 3 "second run mints nothing"
run_hook "$P" IDENTITIES_ROTATE=true || { cat "$out"; fail "rotate run failed"; }
no_key_leak "$P" "rotate run"
assert_eq "$(counter "$P" apiKey.create)" 6 "rotate re-mints the three non-kept keys only"
assert_eq "$(counter "$P" users.create)" 2 "rotate creates no user"
stop_fake

# B. keepKeys for a user that does not exist: fail, naming the persona and the user; nothing minted.
write_roster '{"main":"chief"}' '["main"]'
start_fake FAKE_SECRETS="$SECRETS"
run_hook "$P" && fail "keepKeys without the existing user must fail"
grep -q 'persona main: keepKeys needs the existing Planka user chief' "$out" || { cat "$out"; fail "failure does not name the persona and user"; }
assert_eq "$(counter "$P" apiKey.create)" 0 "nothing minted before the failure"
stop_fake

# C. usernames without keepKeys: the adopted user's key is minted into the persona-named secret.
write_roster '{"main":"chief"}' '[]'
start_fake FAKE_SECRETS="$SECRETS,int--planka--hub--MAIN_API_KEY" FAKE_USERS="$USERS"
run_hook "$P" || { cat "$out"; fail "adopt-and-mint run failed"; }
assert_eq "$(counter "$P" apiKey.create)" 4 "every persona minted, main on chief"
python3 - "$(curl -fsS "http://127.0.0.1:$P/__state")" <<'PY' || fail "secret named after the persona id"
import json, sys
s = json.loads(sys.argv[1])
assert len(s["secrets"]["int--planka--hub--MAIN_API_KEY"]) == 1 and "int--planka--hub--CHIEF_API_KEY" not in s["secrets"], s["secrets"].keys()
assert [u["username"] for u in s["users"]].count("chief") == 1
PY
stop_fake

# D. no maps (the spoke default): behaviour unchanged, usernames derived from the persona ids.
write_roster '{}' '[]'
start_fake FAKE_SECRETS="$SECRETS,int--planka--hub--MAIN_API_KEY"
run_hook "$P" || { cat "$out"; fail "default run failed"; }
assert_eq "$(counter "$P" users.create)" 4 "four users created"
curl -fsS "http://127.0.0.1:$P/__state" | jq -e '[.users[].username] | index("main") != null' >/dev/null || fail "persona main created as user main by default"
stop_fake
pass
