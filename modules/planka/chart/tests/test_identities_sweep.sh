#!/usr/bin/env bash
# Dedicated non-human Planka sweep identity (issue #1490):
#   - opt-in (`identities.sweepIdentity.enabled: true`): default renders stay unchanged
#   - identities.sh creates a dedicated non-human boardUser (`axle_sweep`), mints its own key into
#     int--planka--<slug>--SWEEP_API_KEY (never aliasing `main` or any persona/human key), is
#     idempotent across runs, rotates only on request, never prints any key
#   - owner protection: refuses SSO/admin accounts, holds mint when tenant key owner is unknown,
#     never overwrites an existing API_KEY owned by another user, never rotates a live API_KEY owned
#     by the sweep user when writing SWEEP_API_KEY
#   - projects.sh seats the sweep user as a read-only viewer on converged shared project boards
#     (never manager, never projectOwner, never private/hidden projects)
#   - Helm template guards reject username/secret collisions with personas, main, coding_agent,
#     HUMAN_*, SEAT_*, or invalid Planka usernames.
source "$(dirname "$0")/lib.sh"
ID_SCRIPT="${CHART_DIR}/scripts/identities.sh"
PR_SCRIPT="${CHART_DIR}/scripts/projects.sh"
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
roster=$(mktemp); pcfg=$(mktemp); out=$(mktemp)
trap 'rm -f "$roster" "$pcfg" "$out"; kill $(jobs -p) 2>/dev/null || true' EXIT

run_id() { # $1 port, rest extra env
  env PLANKA_URL="http://127.0.0.1:$1" PLANKA_ADMIN_EMAIL=axle-admin@boards.example PLANKA_ADMIN_PASSWORD=admin-secret \
      TENANT_SLUG=alpha SECRETS_PROJECT_ID=example-project ROSTER_FILE="$roster" \
      SM_URL="http://127.0.0.1:$1" METADATA_URL="http://127.0.0.1:$1" HOME=/tmp "${@:2}" bash "$ID_SCRIPT" > "$out" 2>&1
}
run_pr() { # $1 port, rest extra env
  env PLANKA_URL="http://127.0.0.1:$1" PLANKA_ADMIN_EMAIL=axle-admin@boards.example PLANKA_ADMIN_PASSWORD=admin-secret \
      CONFIG_FILE="$pcfg" HOME=/tmp "${@:2}" bash "$PR_SCRIPT" > "$out" 2>&1
}
state() { curl -fsS "http://127.0.0.1:$1/__state"; }
counter() { state "$1" | jq -r --arg k "$2" '.counters[$k] // 0'; }
secret_values() { state "$1" | jq -r --arg n "$2" '.secrets[$n][]? | @base64d'; }
whoami_key() {
  local hdr="X-Api-Key: $2" code
  code=$(curl -s -o "$out.me" -w '%{http_code}' -H "$hdr" "http://127.0.0.1:$1/api/users/me")
  if [ "$code" = 200 ]; then jq -r '.item.username' "$out.me"; else echo "$code"; fi
  rm -f "$out.me"
}
no_key_leak() {
  local port=$1; shift
  for k in $(state "$port" | jq -r '.issued_keys[]') "$@"; do
    ! grep -q -- "$k" "$out" || fail "API key printed by the hook"
  done
  ! grep -qE 'FAKEKEY|admin-secret|FAKE-GCP-TOKEN|FAKE-ACCESS-TOKEN' "$out" || fail "credential-looking string in hook output"
}

PFX=int--planka--alpha--
BASE_SECRETS="${PFX}MAIN_API_KEY,${PFX}CODING_AGENT_API_KEY"
ALL_SECRETS="${BASE_SECRETS},${PFX}SWEEP_API_KEY"
TK="tk$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"

jq -cn '{personas: ["main", "coding-agent"], emailDomain: "boards.example.com", seedTemplates: false, templates: {},
         sweepIdentity: {username: "axle_sweep", name: "Axle sweep", secretName: "SWEEP_API_KEY"}}' > "$roster"

# A. Creates dedicated non-human boardUser `axle_sweep`, mints distinct key from `main`, idempotent, rotates cleanly.
start_fake FAKE_SECRETS="$ALL_SECRETS"
run_id "$P" || { cat "$out"; fail "sweep first run failed"; }
no_key_leak "$P"
assert_eq "$(counter "$P" users.create)" 3 "main, coding_agent, and axle_sweep created"
assert_eq "$(counter "$P" apiKey.create)" 3 "one distinct key per user"
assert_eq "$(counter "$P" sm.addVersion)" 3 "one secret version per user"
MAIN_KEY="$(secret_values "$P" "${PFX}MAIN_API_KEY")"
SWEEP_KEY="$(secret_values "$P" "${PFX}SWEEP_API_KEY")"
[ -n "$MAIN_KEY" ] && [ -n "$SWEEP_KEY" ] && [ "$MAIN_KEY" != "$SWEEP_KEY" ] || fail "sweep key must be non-empty and distinct from main"
assert_eq "$(whoami_key "$P" "$MAIN_KEY")" main "main key authenticates as main"
assert_eq "$(whoami_key "$P" "$SWEEP_KEY")" axle_sweep "sweep key authenticates as axle_sweep, never main"
python3 - "$(state "$P")" <<'PY' || fail "sweep user shape"
import json, sys
s = json.loads(sys.argv[1])
u = next(x for x in s["users"] if x["username"] == "axle_sweep")
assert u["role"] == "boardUser" and u["name"] == "Axle sweep" and u["email"] == "axle_sweep@boards.example.com", u
PY
# Second run: completely idempotent.
run_id "$P" || { cat "$out"; fail "sweep second run failed"; }
assert_eq "$(counter "$P" users.create)" 3 "second run creates no user"
assert_eq "$(counter "$P" apiKey.create)" 3 "second run mints no key"
assert_eq "$(counter "$P" sm.addVersion)" 3 "second run adds no version"
# Rotate: re-mints all three cleanly; still distinct.
run_id "$P" IDENTITIES_ROTATE=true || { cat "$out"; fail "sweep rotate run failed"; }
assert_eq "$(counter "$P" apiKey.create)" 6 "rotate re-mints all three users"
MAIN_KEY2="$(secret_values "$P" "${PFX}MAIN_API_KEY" | tail -n1)"
SWEEP_KEY2="$(secret_values "$P" "${PFX}SWEEP_API_KEY" | tail -n1)"
[ "$MAIN_KEY2" != "$SWEEP_KEY2" ] || fail "rotated sweep key must stay distinct from main"
stop_fake

# B. Legacy tenant key owned by `main`: sweep still gets its own dedicated user/key and NEVER copies main's key.
start_fake FAKE_SECRETS="$ALL_SECRETS" FAKE_USERS=main:main@boards.example.com:boardUser \
  FAKE_API_KEYS="main:$TK" FAKE_SECRET_VALUES="${PFX}API_KEY:$TK"
run_id "$P" || { cat "$out"; fail "legacy-main run failed"; }
no_key_leak "$P" "$TK"
assert_eq "$(whoami_key "$P" "$TK")" main "existing main tenant key stays valid"
SWEEP_KEY="$(secret_values "$P" "${PFX}SWEEP_API_KEY")"
[ -n "$SWEEP_KEY" ] && [ "$SWEEP_KEY" != "$TK" ] || fail "sweep key must NEVER alias main's tenant key"
assert_eq "$(whoami_key "$P" "$SWEEP_KEY")" axle_sweep "sweep key authenticates as axle_sweep"
stop_fake

# C. Owner protection: secretName=API_KEY refuses to overwrite an existing API_KEY owned by `main`.
jq -cn '{personas: ["main", "coding-agent"], emailDomain: "boards.example.com", seedTemplates: false, templates: {},
         sweepIdentity: {username: "axle_sweep", name: "Axle sweep", secretName: "API_KEY"}}' > "$roster"
start_fake FAKE_SECRETS="$BASE_SECRETS,${PFX}API_KEY" FAKE_USERS=main:main@boards.example.com:boardUser \
  FAKE_API_KEYS="main:$TK" FAKE_SECRET_VALUES="${PFX}API_KEY:$TK"
run_id "$P" IDENTITIES_ROTATE=true || { cat "$out"; fail "API_KEY owner-protection run must exit 0 with warning"; }
no_key_leak "$P" "$TK"
assert_eq "$(whoami_key "$P" "$TK")" main "existing API_KEY owner main must NOT be rotated or overwritten"
assert_eq "$(secret_values "$P" "${PFX}API_KEY")" "$TK" "API_KEY secret untouched"
grep -qi 'WARNING.*sweep.*API_KEY' "$out" || { cat "$out"; fail "missing owner-protection warning"; }
stop_fake

# D. Owner protection: existing SSO or admin user with sweep username is refused before any mint.
jq -cn '{personas: ["main", "coding-agent"], emailDomain: "boards.example.com", seedTemplates: false, templates: {},
         sweepIdentity: {username: "axle_sweep", name: "Axle sweep", secretName: "SWEEP_API_KEY"}}' > "$roster"
for spec in 'axle_sweep:human@people.example.com:boardUser:sso' 'axle_sweep:ops@people.example.com:admin'; do
  start_fake FAKE_SECRETS="$ALL_SECRETS" FAKE_USERS="$spec"
  run_id "$P" && fail "sweepIdentity pointing at $spec must fail"
  assert_eq "$(counter "$P" sm.addVersion)" 0 "no key written before rejecting $spec"
  stop_fake
done

# D2. Owner protection: if sweep user already owns API_KEY while secretName=SWEEP_API_KEY, never rotate it.
start_fake FAKE_SECRETS="$ALL_SECRETS,${PFX}API_KEY" FAKE_USERS=axle_sweep:axle_sweep@boards.example.com:boardUser \
  FAKE_API_KEYS="axle_sweep:$TK" FAKE_SECRET_VALUES="${PFX}API_KEY:$TK"
run_id "$P" || { cat "$out"; fail "sweep-owns-API_KEY run failed"; }
no_key_leak "$P" "$TK"
assert_eq "$(whoami_key "$P" "$TK")" axle_sweep "sweep user's existing API_KEY must NOT be rotated"
assert_eq "$(secret_values "$P" "${PFX}SWEEP_API_KEY")" "$TK" "copies existing key instead of rotating"
assert_eq "$(counter "$P" apiKey.replaced)" 0 "zero keys replaced"
stop_fake

# D3. Missing SWEEP_API_KEY secret container fails loudly naming the secret and Terraform.
start_fake FAKE_SECRETS="$BASE_SECRETS"
run_id "$P" && fail "missing SWEEP_API_KEY container must fail"
grep -q "${PFX}SWEEP_API_KEY" "$out" || { cat "$out"; fail "missing container error must name secret"; }
grep -qi 'needs-apply\|terraform' "$out" || { cat "$out"; fail "missing container error must mention Terraform"; }
stop_fake

# E. Defense-in-depth: hand-crafted roster colliding sweep username with a persona or main fails closed.
jq -cn '{personas: ["main", "coding-agent"], usernames: {main: "chief"}, emailDomain: "boards.example.com", seedTemplates: false, templates: {},
         sweepIdentity: {username: "chief", name: "Axle sweep", secretName: "SWEEP_API_KEY"}}' > "$roster"
start_fake FAKE_SECRETS="$ALL_SECRETS" FAKE_USERS=chief:chief@people.example.com:boardUser
run_id "$P" && fail "sweepIdentity colliding with usernames.main must fail"
stop_fake

# F. Unknown tenant-key owner (403): sweep mint is held just like persona mints, exit 0.
jq -cn '{personas: ["main", "coding-agent"], emailDomain: "boards.example.com", seedTemplates: false, templates: {},
         sweepIdentity: {username: "axle_sweep", name: "Axle sweep", secretName: "SWEEP_API_KEY"}}' > "$roster"
start_fake FAKE_SECRETS="$ALL_SECRETS" FAKE_USERS=main:main@boards.example.com:boardUser \
  FAKE_API_KEYS="main:$TK" FAKE_SECRET_VALUES="${PFX}API_KEY:$TK" FAKE_SM_DENY="${PFX}API_KEY"
run_id "$P" || { cat "$out"; fail "unknown tenant-key owner must exit 0"; }
assert_eq "$(counter "$P" apiKey.create)" 0 "no mint when tenant key owner is unknown"
assert_eq "$(counter "$P" sm.addVersion)" 0 "no secret written when tenant key owner is unknown"
grep -q 'WARNING sweep identity axle_sweep' "$out" || { cat "$out"; fail "sweep hold warning missing"; }
stop_fake

# G. projects.sh seats `axle_sweep` as read-only viewer on shared project boards (never manager, never projectOwner, never private).
jq -cn '{projects: [{name: "Delivery", managers: ["main", "axle_sweep"]}], privateProjects: [],
         boardRole: "editor", emailDomain: "boards.example.com", sweepUsername: "axle_sweep"}' > "$pcfg"
start_fake FAKE_USERS=main:main@boards.example.com:boardUser,axle_sweep:axle_sweep@boards.example.com:boardUser \
  FAKE_PROJECTS="Delivery:shared:2,Secret:foreign:1"
run_pr "$P" || { cat "$out"; fail "projects.sh with sweepUsername failed"; }
python3 - "$(state "$P")" <<'PY' || fail "projects.sh sweep viewer scope"
import json, sys
s = json.loads(sys.argv[1])
users = {u["username"]: u for u in s["users"]}
assert users["main"]["role"] == "projectOwner", users["main"]
assert users["axle_sweep"]["role"] == "boardUser", "sweep must stay boardUser, never promoted"
delivery = next(p for p in s["projects"] if p["name"] == "Delivery")
assert users["axle_sweep"]["id"] not in s["managers"][delivery["id"]], "sweep must never be a project manager"
d_boards = {b["id"] for b in s["boards"] if b["projectId"] == delivery["id"]}
sw_mem = [m for m in s["memberships"] if m["userId"] == users["axle_sweep"]["id"]]
assert {m["boardId"] for m in sw_mem} == d_boards and all(m["role"] == "viewer" for m in sw_mem), sw_mem
PY
# Second run: idempotent.
cnt=$(counter "$P" boardMemberships.create)
run_pr "$P" || { cat "$out"; fail "projects.sh second run failed"; }
assert_eq "$(counter "$P" boardMemberships.create)" "$cnt" "second run adds no duplicate viewer membership"
stop_fake

# H. Helm chart renders cleanly with and without sweepIdentity, and guards against collisions.
if command -v helm >/dev/null 2>&1; then
  render > "$out"
  assert_not_grep 'sweepIdentity' "$out" "default render omits sweepIdentity"
  assert_not_grep 'sweepUsername' "$out" "default render omits sweepUsername"

  render --set identities.enabled=true --set secrets.projectId=example-project \
    --set 'identities.personas[0]=main' --set identities.sweepIdentity.enabled=true \
    --set projects.enabled=true --set-json 'projects.items=[{"name":"Delivery","managers":["main"]}]' > "$out"
  python3 - "$out" <<'PYR' || fail "helm render with sweepIdentity enabled"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
icm = [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-planka-identities"][0]
roster = json.loads(icm["data"]["roster.json"])
assert roster["sweepIdentity"] == {"username": "axle_sweep", "name": "Axle sweep", "secretName": "SWEEP_API_KEY"}, roster
pcm = [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-planka-projects"][0]
pcfg = json.loads(pcm["data"]["config.json"])
assert pcfg["sweepUsername"] == "axle_sweep", pcfg
PYR

  bad_id() { ! render --set identities.enabled=true --set secrets.projectId=example-project --set 'identities.personas[0]=main' --set identities.sweepIdentity.enabled=true "$@" >/dev/null 2>&1 || fail "must fail render: $*"; }
  bad_id --set identities.sweepIdentity.username=main
  bad_id --set identities.sweepIdentity.username=coding_agent
  bad_id --set identities.sweepIdentity.username=axle-admin
  bad_id --set-json 'identities.usernames={"main":"chief"}' --set identities.sweepIdentity.username=chief
  bad_id --set identities.sweepIdentity.username='bad user'
  bad_id --set identities.sweepIdentity.secretName=MAIN_API_KEY
  bad_id --set identities.sweepIdentity.secretName=CODING_AGENT_API_KEY
  bad_id --set identities.sweepIdentity.secretName=HUMAN_FOO_API_KEY
  bad_id --set identities.sweepIdentity.secretName=SEAT_FOO_API_KEY
fi
pass
