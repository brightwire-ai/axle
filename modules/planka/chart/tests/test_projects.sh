#!/usr/bin/env bash
# projects.sh hook against the Planka 2.1.1 rules (fake_planka_sm.py mirrors them): a listed project is
# created as a shared project when missing, a visible private one of the local admin becomes shared,
# listed manager personas become project owners and managers of their project only (and board editors
# on its boards), a second run writes nothing, projects that are not listed (and hidden or foreign ones
# that happen to carry a listed name) are untouched, nothing is ever deleted or renamed, an empty list
# is a no-op, bad admin login fails, no credential echoed. Private items: the owner persona creates its
# own private project with its own key (the local admin never manages or sees it), its humans become
# members of its boards once they have a Planka user, nobody else is added, human-admins leaves it
# alone, and a missing key grant fails loudly before anything is created.
source "$(dirname "$0")/lib.sh"
SCRIPT="${CHART_DIR}/scripts/projects.sh"
[ -f "$SCRIPT" ] || fail "missing ${SCRIPT}"
bash -n "$SCRIPT" || fail "projects.sh does not parse"
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
cfg=$(mktemp); out=$(mktemp); trap 'rm -f "$cfg" "$out"; kill $(jobs -p) 2>/dev/null || true' EXIT
base_cfg() {
  cat > "$cfg" <<'JSON'
{"projects": [{"name": "Marketing", "managers": ["sophia-marketing"]},
              {"name": "Sales", "managers": ["sam-sales"]},
              {"name": "Cross-department", "managers": ["main"]}],
 "boardRole": "editor", "emailDomain": "boards.alpha.spokes.example.com"}
JSON
}
run_hook() { # $1 port, rest extra env
  env PLANKA_URL="http://127.0.0.1:$1" PLANKA_ADMIN_EMAIL=axle-admin@boards.example PLANKA_ADMIN_PASSWORD=admin-secret \
      CONFIG_FILE="$cfg" TENANT_SLUG=alpha SECRETS_PROJECT_ID=example-project SM_URL="http://127.0.0.1:$1" METADATA_URL="http://127.0.0.1:$1" \
      HOME=/tmp "${@:2}" bash "$SCRIPT" > "$out" 2>&1
}
state() { curl -fsS "http://127.0.0.1:$1/__state"; }
counter() { state "$1" | jq -r --arg k "$2" '.counters[$k] // 0'; }
no_leak() { ! grep -qE 'admin-secret|FAKE-ACCESS-TOKEN|PKEY-' "$out" || fail "credential-looking string in hook output ($1)"; }

# A. Spoke shape. Personas: sophia_marketing and main board users (identities hook), sam-sales has no
#    Planka user yet. Existing: "Sales" as the local admin's private project with 2 boards, an unlisted
#    shared "Website" (1 board), the hidden template project. First run: Marketing and Cross-department
#    created shared, Sales converted to shared, sophia + main -> projectOwner, each manager of its own
#    project only, the local admin manager of all three, no board membership (the new projects have no
#    board, Sales' manager does not exist), sam-sales reported. Website and the template project untouched.
base_cfg
start_fake FAKE_USERS="sophia_marketing:sophia_marketing@boards.alpha.spokes.example.com:boardUser,main:main@boards.alpha.spokes.example.com:boardUser" \
  FAKE_PROJECTS="Sales:private:2,Website:shared:1,Axle templates:hidden:2"
run_hook "$P" || { cat "$out"; fail "first run failed"; }
no_leak "first run"
assert_eq "$(counter "$P" projects.create)" 2 "Marketing and Cross-department created"
assert_eq "$(counter "$P" projects.share)" 1 "Sales converted to shared"
assert_eq "$(counter "$P" projects.update)" 0 "no project renamed or otherwise patched"
assert_eq "$(counter "$P" users.update)" 2 "sophia-marketing and main -> projectOwner"
assert_eq "$(counter "$P" projectManagers.create)" 2 "sophia on Marketing, main on Cross-department (the admin already manages all three)"
assert_eq "$(counter "$P" boardMemberships.create)" 0 "no board with an existing manager persona"
grep -q 'persona sam-sales: no Planka user' "$out" || fail "missing persona not reported"
grep -q "project 'Marketing': created (shared)" "$out" || fail "creation not logged"
grep -q 'projects ok: 3 listed, 2 created, 0 renamed, 1 converted to shared' "$out" || fail "no ok line"
python3 - "$(state "$P")" <<'PY' || fail "state after first run"
import json, sys
s = json.loads(sys.argv[1])
users = {u["username"]: u for u in s["users"]}
assert users["sophia_marketing"]["role"] == "projectOwner" and users["main"]["role"] == "projectOwner", users
p = {x["name"]: x for x in s["projects"]}
assert sorted(p) == ["Axle templates", "Cross-department", "Marketing", "Sales", "Website"], sorted(p)
for n in ("Marketing", "Sales", "Cross-department"):
    assert p[n]["type"] == "shared" and p[n]["ownerProjectManagerId"] is None, p[n]
m = s["managers"]
assert set(m[p["Marketing"]["id"]]) == {"1", users["sophia_marketing"]["id"]}, m
assert set(m[p["Cross-department"]["id"]]) == {"1", users["main"]["id"]}, m
assert set(m[p["Sales"]["id"]]) == {"1"}, m
assert m[p["Website"]["id"]] == [], "unlisted shared project untouched"
assert p["Axle templates"]["isHidden"] and p["Axle templates"]["ownerProjectManagerId"] and m[p["Axle templates"]["id"]] == ["1"]
print("first run state ok")
PY
run_hook "$P" || { cat "$out"; fail "second run failed"; }
no_leak "second run"
assert_eq "$(counter "$P" projects.create)" 2 "second run creates nothing"
assert_eq "$(counter "$P" projects.share)" 1 "second run shares nothing"
assert_eq "$(counter "$P" users.update)" 2 "second run changes no role"
assert_eq "$(counter "$P" projectManagers.create)" 2 "second run adds no manager"
grep -q '0 created, 0 renamed, 0 converted to shared, 0 left alone, 0 manager membership(s) added, 0 board membership(s) added, 0 role change(s)' "$out" \
  || { cat "$out"; fail "second run did not report zero writes"; }
stop_fake

# B. Boards and a manager who is already admin: Marketing exists shared with 2 boards and nobody
#    managing it; sophia is already a project owner, cmo-admin an admin. Both become managers (the local
#    admin adds itself first: only managers add board members), both editors on the 2 boards; roles kept.
#    boardRole "" on a second instance adds managers but no board membership.
base_cfg; jq '.projects = [{"name": "Marketing", "managers": ["sophia-marketing", "cmo-admin"]}]' "$cfg" > "$cfg.x"; mv "$cfg.x" "$cfg"
start_fake FAKE_USERS="sophia_marketing:sophia_marketing@boards.alpha.spokes.example.com:projectOwner,cmo_admin:cmo_admin@boards.alpha.spokes.example.com:admin" \
  FAKE_PROJECTS="Marketing:shared:2"
run_hook "$P" || { cat "$out"; fail "boards run failed"; }
assert_eq "$(counter "$P" users.update)" 0 "project owner and admin keep their role"
assert_eq "$(counter "$P" projects.create)" 0 "existing project reused"
assert_eq "$(counter "$P" projectManagers.create)" 3 "local admin + 2 managers"
assert_eq "$(counter "$P" boardMemberships.create)" 4 "2 managers x 2 boards"
python3 - "$(state "$P")" <<'PY' || fail "state after boards run"
import json, sys
s = json.loads(sys.argv[1]); users = {u["username"]: u for u in s["users"]}
got = {(m["boardId"], m["userId"], m["role"]) for m in s["memberships"]}
want = {(b["id"], users[u]["id"], "editor") for b in s["boards"] for u in ("sophia_marketing", "cmo_admin")}
assert got == want, (got, want)
print("boards state ok")
PY
run_hook "$P" || fail "boards second run failed"
assert_eq "$(counter "$P" boardMemberships.create)" 4 "second run adds no member"
stop_fake
jq '.boardRole = ""' "$cfg" > "$cfg.x"; mv "$cfg.x" "$cfg"
start_fake FAKE_USERS="sophia_marketing:sophia_marketing@boards.alpha.spokes.example.com:projectOwner" FAKE_PROJECTS="Marketing:shared:2"
run_hook "$P" || { cat "$out"; fail "no board role run failed"; }
assert_eq "$(counter "$P" boardMemberships.create)" 0 "no board membership with boardRole empty"
assert_eq "$(counter "$P" projectManagers.create)" 2 "local admin + sophia still managers"
stop_fake

# C. A listed name that only a hidden or a foreign private project carries: the hidden one is left
#    alone (reported); the foreign one is invisible to the local admin, so a shared project is created.
#    An ambiguous name (two visible shared projects) converges both and says so.
cat > "$cfg" <<'JSON'
{"projects": [{"name": "Axle templates", "managers": []}, {"name": "Theirs", "managers": []}, {"name": "Twice", "managers": []}],
 "boardRole": "editor", "emailDomain": "boards.alpha.spokes.example.com"}
JSON
start_fake FAKE_PROJECTS="Axle templates:hidden:1,Theirs:foreign:1,Twice:shared:0,Twice:shared:0"
run_hook "$P" || { cat "$out"; fail "hidden/foreign run failed"; }
assert_eq "$(counter "$P" projects.create)" 1 "only the invisible name is created"
assert_eq "$(counter "$P" projects.share)" 0 "the hidden template project stays private"
grep -q "project 'Axle templates' ([0-9]*): private and hidden; left alone" "$out" || fail "hidden project not reported"
grep -q "project 'Twice': 2 projects carry this name" "$out" || fail "ambiguous name not reported"
python3 - "$(state "$P")" <<'PY' || fail "hidden/foreign state"
import json, sys
s = json.loads(sys.argv[1]); m = s["managers"]
theirs = [p for p in s["projects"] if p["name"] == "Theirs"]
assert len(theirs) == 2 and sum(1 for p in theirs if p["ownerProjectManagerId"] is None) == 1, theirs
foreign = next(p for p in theirs if p["ownerProjectManagerId"])
assert m[foreign["id"]] == ["2"], "foreign project untouched"
assert all(m[p["id"]] == ["1"] for p in s["projects"] if p["name"] == "Twice"), m
assert not s["memberships"], s["memberships"]
print("hidden/foreign state ok")
PY
stop_fake

# D. empty list: exit 0 without logging in.
echo '{"projects": [], "boardRole": "editor"}' > "$cfg"
start_fake FAKE_PROJECTS="Website:shared:1"
run_hook "$P" || { cat "$out"; fail "empty list run failed"; }
grep -q 'no project listed: nothing to converge' "$out" || fail "empty list not reported"
assert_eq "$(counter "$P" login)" 0 "no login for an empty list"
stop_fake

# E. admin terms pending on first login: accepted once, then converges.
base_cfg
start_fake FAKE_TERMS=1
run_hook "$P" || { cat "$out"; fail "terms run failed"; }
assert_eq "$(counter "$P" acceptTerms)" 1 "terms accepted once"
assert_eq "$(counter "$P" projects.create)" 3 "all three created after the terms"
stop_fake

# F. wrong admin password: non-zero, nothing echoed.
start_fake
run_hook "$P" PLANKA_ADMIN_PASSWORD=wrong && fail "bad admin login must fail"
! grep -q 'wrong' "$out" || fail "password echoed"
stop_fake
# G. Private coaching projects (spoke brightwire shape, neutral names). coach_one is a board user,
#    coach_two a project owner; owner@example.com has signed in (SSO admin), second@example.com has not.
#    First run: coach-one promoted, each persona creates its own private project with its own key, the
#    local admin is not a manager of either, second@ is reported and skipped. The personas then create a
#    board each (as they do through mcp-planka) and second@ signs in. Second run: owner@ becomes editor on
#    coach-one's board, second@ viewer on coach-two's, nothing else. Third run: no write at all. Then
#    human-admins (humans owner@ + second@, managerPersona main) runs against the same instance and adds
#    nobody to either private project.
PERSONAS="coach_one:coach_one@boards.alpha.spokes.example.com:boardUser,coach_two:coach_two@boards.alpha.spokes.example.com:projectOwner,main:main@boards.alpha.spokes.example.com:projectOwner,owner:owner@example.com:admin:sso"
cat > "$cfg" <<'JSON'
{"projects": [{"name": "Cross-department", "managers": ["main"]}],
 "privateProjects": [{"name": "Coaching — Owner", "owner": "coach-one", "humans": ["owner@example.com"], "humanRole": "editor"},
                     {"name": "Coaching — Second", "owner": "coach-two", "humans": ["second@example.com"], "humanRole": "viewer"}],
 "boardRole": "editor", "emailDomain": "boards.alpha.spokes.example.com"}
JSON
start_fake FAKE_USERS="$PERSONAS" FAKE_API_KEYS="coach_one:PKEY-one,coach_two:PKEY-two,main:PKEY-main" \
  FAKE_SECRET_VALUES="int--planka--alpha--COACH_ONE_API_KEY:PKEY-one,int--planka--alpha--COACH_TWO_API_KEY:PKEY-two"
run_hook "$P" || { cat "$out"; fail "private first run failed"; }
no_leak "private first run"
assert_eq "$(counter "$P" projects.create)" 3 "Cross-department + two private projects"
grep -q "private project 'Coaching — Owner': created by coach-one" "$out" || fail "private creation not logged"
grep -q "private project 'Coaching — Second': second@example.com has no Planka user yet" "$out" || fail "missing human not reported"
grep -q "persona coach-one: promoted to project owner" "$out" || fail "owner persona not promoted"
python3 - "$(state "$P")" <<'PY2' || fail "private state after first run"
import json, sys
s = json.loads(sys.argv[1]); users = {u["username"]: u for u in s["users"]}
p = {x["name"]: x for x in s["projects"]}
for n, owner in (("Coaching — Owner", "coach_one"), ("Coaching — Second", "coach_two")):
    uid = users[owner]["id"]
    assert p[n]["type"] == "private" and p[n]["ownerProjectManagerId"] == f"pm-{p[n]['id']}-{uid}", p[n]
    assert s["managers"][p[n]["id"]] == [uid], ("only the owner persona manages it", s["managers"][p[n]["id"]])
    assert s["counters"].get(f"projects.create.by.{uid}") == 1, "created with the persona's own key"
assert s["counters"].get("projects.create.by.1") == 1, "the local admin created only Cross-department"
assert users["coach_one"]["role"] == "projectOwner"
print(p["Coaching — Owner"]["id"], p["Coaching — Second"]["id"])
PY2
read -r P1 P2 < <(python3 -c 'import json,sys; s=json.loads(sys.argv[1]); p={x["name"]:x["id"] for x in s["projects"]}; print(p["Coaching — Owner"], p["Coaching — Second"])' "$(state "$P")")
KEY_ONE=PKEY-one KEY_TWO=PKEY-two KEY_MAIN=PKEY-main ADMIN_TOKEN=FAKE-ACCESS-TOKEN  # the fake server's fixture credentials
curl -fsS -X POST -H "X-Api-Key: $KEY_ONE" -H 'Content-Type: application/json' -d '{"name":"Weekly check-in","position":65536}' "http://127.0.0.1:$P/api/projects/$P1/boards" >/dev/null || fail "coach-one cannot create a board in its private project"
curl -fsS -X POST -H "X-Api-Key: $KEY_TWO" -H 'Content-Type: application/json' -d '{"name":"Goals","position":65536}' "http://127.0.0.1:$P/api/projects/$P2/boards" >/dev/null || fail "coach-two cannot create a board in its private project"
code=$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "X-Api-Key: $KEY_MAIN" -H 'Content-Type: application/json' -d '{"name":"x","position":1}' "http://127.0.0.1:$P/api/projects/$P1/boards")
assert_eq "$code" 404 "another persona (main) cannot create a board in a private project"
curl -fsS -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"email":"second@example.com","username":"second","name":"Second","password":"xxxxxxxx","role":"admin"}' "http://127.0.0.1:$P/api/users" >/dev/null || fail "second sign-in"
run_hook "$P" || { cat "$out"; fail "private second run failed"; }
no_leak "private second run"
assert_eq "$(counter "$P" projects.create)" 3 "second run creates no project"
assert_eq "$(counter "$P" boardMemberships.create)" 2 "owner@ and second@ added to their boards"
run_hook "$P" || { cat "$out"; fail "private third run failed"; }
assert_eq "$(counter "$P" projects.create)" 3 "third run creates no project"
assert_eq "$(counter "$P" boardMemberships.create)" 2 "third run adds no member"
grep -q 'private projects ok: 2 listed, 0 created, 0 skipped, 0 board membership(s) added' "$out" || { cat "$out"; fail "third run not a no-op"; }
# human-admins against the same instance: sees Cross-department only; the private projects are neither
# listed to the local admin nor touched.
HA_CFG=$(mktemp)
cat > "$HA_CFG" <<'JSON'
{"humans": [{"email": "owner@example.com"}, {"email": "second@example.com"}], "managerPersonas": ["main"], "createMissing": false,
 "shareAdminProjects": true, "boardRole": "editor", "ssoRoles": false, "ssoAdminRoles": "", "emailDomain": "boards.alpha.spokes.example.com",
 "privateProjects": ["Coaching — Owner", "Coaching — Second"]}
JSON
env PLANKA_URL="http://127.0.0.1:$P" PLANKA_ADMIN_EMAIL=axle-admin@boards.example PLANKA_ADMIN_PASSWORD=admin-secret CONFIG_FILE="$HA_CFG" HOME=/tmp \
  bash "${CHART_DIR}/scripts/human-admins.sh" > "$out" 2>&1 || { cat "$out"; rm -f "$HA_CFG"; fail "human-admins run failed"; }
rm -f "$HA_CFG"
grep -q 'human-admins ok: 1 project(s)' "$out" || { cat "$out"; fail "human-admins saw a private project"; }
python3 - "$(state "$P")" <<'PY3' || fail "leak into a private project"
import json, sys
s = json.loads(sys.argv[1]); users = {u["username"]: u for u in s["users"]}
p = {x["name"]: x for x in s["projects"]}
one, two = p["Coaching — Owner"], p["Coaching — Second"]
assert s["managers"][one["id"]] == [users["coach_one"]["id"]] and s["managers"][two["id"]] == [users["coach_two"]["id"]], s["managers"]
assert one["ownerProjectManagerId"] and two["ownerProjectManagerId"], "still private"
bid = {b["projectId"]: b["id"] for b in s["boards"]}
mem = {(m["boardId"], m["userId"], m["role"]) for m in s["memberships"] if m["boardId"] in (bid[one["id"]], bid[two["id"]])}
assert mem == {(bid[one["id"]], users["owner"]["id"], "editor"), (bid[two["id"]], users["second"]["id"], "viewer")}, mem
print("no leak into the private projects")
PY3
# Visibility as Planka computes it: the local admin, main and the other coach list neither / only their own.
vis() { curl -fsS -H "$2" "http://127.0.0.1:$1/api/projects" | jq -r '[.items[].name] | sort | join(",")'; }
assert_eq "$(vis "$P" 'Authorization: Bearer FAKE-ACCESS-TOKEN')" "Cross-department" "the local admin sees no private project"
assert_eq "$(vis "$P" 'X-Api-Key: PKEY-main')" "Cross-department" "main sees no private project"
assert_eq "$(vis "$P" 'X-Api-Key: PKEY-one')" "Coaching — Owner" "coach-one sees its own project only"
stop_fake

# H. Missing key grant (403) or no key yet (404): the hook fails before creating the private project.
cat > "$cfg" <<'JSON'
{"projects": [], "privateProjects": [{"name": "Coaching — Owner", "owner": "coach-one", "humans": [], "humanRole": "editor"}], "emailDomain": "boards.alpha.spokes.example.com"}
JSON
start_fake FAKE_USERS="$PERSONAS" FAKE_API_KEYS="coach_one:PKEY-one" FAKE_SECRET_VALUES="int--planka--alpha--COACH_ONE_API_KEY:PKEY-one" FAKE_SM_DENY=int--planka--alpha--COACH_ONE_API_KEY
run_hook "$P" && fail "a denied key read must fail"
grep -q 'no read access to int--planka--alpha--COACH_ONE_API_KEY (Terraform tenant_planka_private_owners' "$out" || { cat "$out"; fail "403 not explained"; }
assert_eq "$(counter "$P" projects.create)" 0 "nothing created without the key"
stop_fake
start_fake FAKE_USERS="$PERSONAS"
run_hook "$P" && fail "a missing key must fail"
grep -q 'has no key yet' "$out" || { cat "$out"; fail "404 not explained"; }
stop_fake
# I. Legacy names (renameFrom). Visible: shared "Sales RevOps" (2 boards, main editor on one), shared
#    "Delivery Ops" and a shared "Delivery" (both exist), private "Finance Accounting Dashboard" of the
#    local admin, hidden "Legal Old", two shared "IT Ops"/"IT Support" (several aliases). First run:
#    Sales RevOps renamed to Sales (same id, boards and memberships kept, sam made manager); Delivery:
#    warning, nothing renamed, Delivery converged; Finance: the private alias is not renamed and Finance
#    is created; Legal: the hidden alias is not renamed and Legal is created; IT: warning, skipped, nothing
#    created. Second run: no rename, no create.
cat > "$cfg" <<'JSON'
{"projects": [{"name": "Sales", "managers": ["sam-sales"], "renameFrom": ["Sales RevOps"]},
              {"name": "Delivery", "managers": [], "renameFrom": ["Delivery Ops"]},
              {"name": "Finance", "managers": [], "renameFrom": ["Finance Accounting Dashboard"]},
              {"name": "Legal", "managers": [], "renameFrom": ["Legal Old"]},
              {"name": "IT", "managers": [], "renameFrom": ["IT Ops", "IT Support"]}],
 "privateProjects": [], "boardRole": "editor", "emailDomain": "boards.alpha.spokes.example.com"}
JSON
start_fake FAKE_USERS="sam_sales:sam_sales@boards.alpha.spokes.example.com:projectOwner,main:main@boards.alpha.spokes.example.com:projectOwner" \
  FAKE_PROJECTS="Sales RevOps:shared:2,Delivery Ops:shared:1,Delivery:shared:0,Finance Accounting Dashboard:private:1,Legal Old:hidden:1,IT Ops:shared:0,IT Support:shared:0"
SALES_ID=$(state "$P" | jq -r '.projects[] | select(.name == "Sales RevOps") | .id')
B1=$(state "$P" | jq -r --arg p "$SALES_ID" '[.boards[] | select(.projectId == $p) | .id][0]')
MAIN_ID=$(state "$P" | jq -r '.users[] | select(.username == "main") | .id')
# An existing member on a legacy board (seeded directly: the local admin does not manage it yet).
curl -fsS -X POST "http://127.0.0.1:$P/__seed_membership?board=$B1&user=$MAIN_ID" >/dev/null || fail "seed membership"
run_hook "$P" || { cat "$out"; fail "rename run failed"; }
grep -q "project 'Sales RevOps' ($SALES_ID): renamed to 'Sales' (boards, members and id kept)" "$out" || { cat "$out"; fail "rename not logged"; }
grep -q "WARNING project 'Delivery': exists and legacy project(s) 'Delivery Ops'" "$out" || fail "both-exist warning missing"
grep -q "WARNING project 'IT': 2 legacy projects match renameFrom" "$out" || fail "several-aliases warning missing"
grep -q "project 'Finance': legacy project 'Finance Accounting Dashboard' ([0-9]*) is private; never renamed" "$out" || fail "private alias not reported"
grep -q "project 'Legal': legacy project 'Legal Old' ([0-9]*) is hidden; never renamed" "$out" || fail "hidden alias not reported"
grep -q 'projects ok: 5 listed, 2 created, 1 renamed' "$out" || { cat "$out"; fail "rename ok line"; }
python3 - "$(state "$P")" "$SALES_ID" "$B1" <<'PY4' || fail "state after rename"
import json, sys
s = json.loads(sys.argv[1]); sid, b1 = sys.argv[2], sys.argv[3]
users = {u["username"]: u for u in s["users"]}
names = sorted(p["name"] for p in s["projects"])
assert names == ["Delivery", "Delivery Ops", "Finance", "Finance Accounting Dashboard", "IT Ops", "IT Support", "Legal", "Legal Old", "Sales"], names
p = {x["name"]: x for x in s["projects"]}
assert p["Sales"]["id"] == sid, "renamed in place, same id"
assert sorted(b["id"] for b in s["boards"] if b["projectId"] == sid) and b1 in [b["id"] for b in s["boards"] if b["projectId"] == sid], "boards kept"
assert (b1, users["main"]["id"], "editor") in {(m["boardId"], m["userId"], m["role"]) for m in s["memberships"]}, "existing member kept"
assert users["sam_sales"]["id"] in s["managers"][sid], "the item's manager added after the rename"
assert s["managers"][p["Delivery Ops"]["id"]] == [], "the both-exist legacy project is untouched"
assert p["Finance Accounting Dashboard"]["ownerProjectManagerId"] and p["Legal Old"]["isHidden"], "private and hidden aliases untouched"
assert s["managers"][p["IT Ops"]["id"]] == [] and s["managers"][p["IT Support"]["id"]] == [], "ambiguous aliases untouched"
print("rename state ok")
PY4
run_hook "$P" || { cat "$out"; fail "rename second run failed"; }
grep -q 'projects ok: 5 listed, 0 created, 0 renamed' "$out" || { cat "$out"; fail "second run renamed or created"; }
stop_fake

# J. A legacy private project owned by another user (the legacy bot) is invisible to the local admin:
#    not renamed, and the item is created under its own name (the owner has to share it first).
cat > "$cfg" <<'JSON'
{"projects": [{"name": "Sales", "managers": [], "renameFrom": ["Sales RevOps"]}], "privateProjects": [], "emailDomain": "boards.alpha.spokes.example.com"}
JSON
start_fake FAKE_USERS="orchestrator:orchestrator@x:admin" FAKE_PROJECTS="Sales RevOps:owner=orchestrator:1"
run_hook "$P" || { cat "$out"; fail "invisible legacy run failed"; }
python3 - "$(state "$P")" <<'PY5' || fail "invisible legacy project touched"
import json, sys
s = json.loads(sys.argv[1]); p = {x["name"]: x for x in s["projects"]}
assert p["Sales RevOps"]["ownerProjectManagerId"] and len(s["managers"][p["Sales RevOps"]["id"]]) == 1, p["Sales RevOps"]
assert "Sales" in p and p["Sales"]["id"] != p["Sales RevOps"]["id"]
print("invisible legacy untouched")
PY5
stop_fake

# K. coding-agent is a board editor on every board of a converged shared project, and never a
#    project manager. The user stays a boardUser. A project-manager post for that user is refused
#    (Planka 2.1: only an admin or a project owner). An unlisted project is not given the seat.
#    boardRole empty still seats coding-agent and still adds no manager membership. A second run
#    writes nothing.
cat > "$cfg" <<'JSON'
{"projects": [{"name": "Engineering", "managers": ["main", "coding-agent"]}, {"name": "Empty", "managers": []}],
 "boardRole": "editor", "emailDomain": "boards.alpha.spokes.example.com"}
JSON
start_fake FAKE_USERS="main:main@boards.alpha.spokes.example.com:projectOwner,coding_agent:coding_agent@boards.alpha.spokes.example.com:boardUser" \
  FAKE_PROJECTS="Engineering:shared:2,Website:shared:1,Empty:shared:0"
run_hook "$P" || { cat "$out"; fail "coding-agent seat run failed"; }
assert_eq "$(counter "$P" users.update)" 0 "coding-agent is not promoted to project owner"
assert_eq "$(counter "$P" projectManagers.create)" 3 "local admin on Engineering and Empty, main on Engineering; coding-agent is not a manager"
assert_eq "$(counter "$P" boardMemberships.create)" 4 "main and coding-agent on Engineering's two boards"
grep -q 'coding-agent added as editor' "$out" || { cat "$out"; fail "editor seat not logged"; }
python3 - "$(state "$P")" <<'PY6' || fail "coding-agent seat state"
import json, sys
s = json.loads(sys.argv[1]); users = {u["username"]: u for u in s["users"]}
ca, main = users["coding_agent"]["id"], users["main"]["id"]
assert users["coding_agent"]["role"] == "boardUser", users["coding_agent"]
p = {x["name"]: x for x in s["projects"]}
assert ca not in s["managers"][p["Engineering"]["id"]], s["managers"]
assert ca not in s["managers"][p["Empty"]["id"]], s["managers"]
assert ca not in s["managers"][p["Website"]["id"]], "unlisted project untouched"
eng = {b["id"] for b in s["boards"] if b["projectId"] == p["Engineering"]["id"]}
web = {b["id"] for b in s["boards"] if b["projectId"] == p["Website"]["id"]}
seated = {(m["boardId"], m["userId"], m["role"]) for m in s["memberships"]}
assert {(b, ca, "editor") for b in eng} <= seated, seated
assert {(b, main, "editor") for b in eng} <= seated, seated
assert not any(m["boardId"] in web and m["userId"] == ca for m in s["memberships"]), "unlisted board has no coding-agent seat"
print("coding-agent editor, not manager")
PY6
ENG_ID=$(state "$P" | jq -r '.projects[] | select(.name == "Engineering") | .id')
CA_ID=$(state "$P" | jq -r '.users[] | select(.username == "coding_agent") | .id')
assert_eq "$(counter "$P" projectManagers.create)" 3 "the hook itself posted no project-manager grant for coding-agent"
auth="Authorization: Bearer FAKE-ACCESS-TOKEN"  # the fake's token; a variable keeps gitleaks curl-auth-header quiet
pm_code=$(curl -sS -o "$out.pm" -w '%{http_code}' -X POST -H "$auth" -H 'Content-Type: application/json' \
  -d "{\"userId\":\"$CA_ID\"}" "http://127.0.0.1:$P/api/projects/$ENG_ID/project-managers")
assert_eq "$pm_code" 422 "a project-manager post for coding-agent is refused"
grep -q 'project owner' "$out.pm" || { cat "$out.pm"; fail "refusal did not say the user must be a project owner"; }
rm -f "$out.pm"
# The fake counts the refused POST. The hook's second run must not add another.
after_refusal=$(counter "$P" projectManagers.create)
run_hook "$P" || { cat "$out"; fail "coding-agent second run failed"; }
assert_eq "$(counter "$P" boardMemberships.create)" 4 "second run adds no editor"
assert_eq "$(counter "$P" projectManagers.create)" "$after_refusal" "second run adds no manager"
grep -q '0 created, 0 renamed, 0 converted to shared, 0 left alone, 0 manager membership(s) added, 0 board membership(s) added, 0 role change(s)' "$out" \
  || { cat "$out"; fail "second run did not report zero writes"; }
stop_fake
jq '.boardRole = ""' "$cfg" > "$cfg.x"; mv "$cfg.x" "$cfg"
start_fake FAKE_USERS="main:main@boards.alpha.spokes.example.com:projectOwner,coding_agent:coding_agent@boards.alpha.spokes.example.com:boardUser" \
  FAKE_PROJECTS="Engineering:shared:2"
run_hook "$P" || { cat "$out"; fail "coding-agent with empty boardRole failed"; }
assert_eq "$(counter "$P" projectManagers.create)" 2 "local admin and main are still managers"
python3 - "$(state "$P")" <<'PY7' || fail "empty boardRole still seats coding-agent only"
import json, sys
s = json.loads(sys.argv[1]); users = {u["username"]: u for u in s["users"]}
ca, main = users["coding_agent"]["id"], users["main"]["id"]
got = {(m["userId"], m["role"]) for m in s["memberships"]}
assert got == {(ca, "editor")}, got
assert ca not in {u for ids in s["managers"].values() for u in ids}
assert main in {u for ids in s["managers"].values() for u in ids}
print("empty boardRole: coding-agent editor, managers have no board seat")
PY7
stop_fake

# L. Strict username resolution: a decoy user whose display name is "coding-agent" (different
#    username) is not seated as coding_agent; when no user has username == "coding_agent",
#    seating is skipped cleanly.
cat > "$cfg" <<'JSON'
{"projects": [{"name": "Engineering", "managers": []}], "boardRole": "editor", "emailDomain": "boards.alpha.spokes.example.com"}
JSON
start_fake FAKE_USERS="decoy_user:decoy@boards.alpha.spokes.example.com:boardUser" FAKE_PROJECTS="Engineering:shared:1"
decoy_id=$(state "$P" | jq -r '.users[] | select(.username == "decoy_user") | .id')
auth_header="Authorization: Bearer FAKE-ACCESS-TOKEN"
curl -fsS -X PATCH -H "$auth_header" -H 'Content-Type: application/json' \
  -d '{"name":"coding-agent"}' "http://127.0.0.1:$P/api/users/$decoy_id" >/dev/null || fail "patch decoy display name"
run_hook "$P" || { cat "$out"; fail "decoy display-name run failed"; }
assert_eq "$(counter "$P" boardMemberships.create)" 0 "display name coding-agent is not matched as username coding_agent"
grep -q 'coding-agent: no Planka user' "$out" || { cat "$out"; fail "missing coding_agent user not logged"; }
stop_fake

# M. Non-manager expectedBoardRoles & explicit boardMembers (#2417):
#    1) expectedBoardRoles validates non-manager specialist access read-only and reports missing
#       assignments as PREREQUISITE without promoting users, adding projectManagers, or adding
#       board memberships by default.
#    2) strictExpectedBoardRoles: true fails after reporting all missing/mismatched prerequisites.
#    3) Explicit boardMembers seats a non-manager specialist as boardUser on its project's boards
#       without manager access; pre-existing narrower roles (e.g. viewer vs editor) are NEVER
#       broadened on first or repeat deploys, and repeat deploys produce zero writes.
cat > "$cfg" <<'JSON'
{"projects": [{"name": "Delivery", "managers": ["main"]}],
 "expectedBoardRoles": [
   {"project": "Delivery", "persona": "engineering", "role": "editor"},
   {"project": "Delivery", "persona": "reviewer", "role": "viewer"}
 ],
 "strictExpectedBoardRoles": false,
 "boardRole": "editor",
 "emailDomain": "boards.alpha.spokes.example.com"}
JSON
start_fake FAKE_USERS="main:main@boards.alpha.spokes.example.com:projectOwner,engineering:engineering@boards.alpha.spokes.example.com:boardUser,reviewer:reviewer@boards.alpha.spokes.example.com:boardUser" \
  FAKE_PROJECTS="Delivery:shared:2"
run_hook "$P" || { cat "$out"; fail "expectedBoardRoles non-strict run failed"; }
assert_eq "$(counter "$P" users.update)" 0 "specialists stay boardUser (no promotion)"
assert_eq "$(counter "$P" boardMemberships.create)" 2 "only manager main gets board seats; specialists are NOT auto-granted"
grep -q "PREREQUISITE project 'Delivery' board 'Delivery 1'.*persona 'engineering': missing board membership (expected role 'editor')" "$out" \
  || { cat "$out"; fail "missing engineering prerequisite not logged"; }
grep -q "PREREQUISITE project 'Delivery' board 'Delivery 1'.*persona 'reviewer': missing board membership (expected role 'viewer')" "$out" \
  || { cat "$out"; fail "missing reviewer prerequisite not logged"; }
python3 - "$(state "$P")" <<'PY8' || fail "non-manager specialists must stay unprivileged"
import json, sys
s = json.loads(sys.argv[1]); users = {u["username"]: u for u in s["users"]}
for uname in ("engineering", "reviewer"):
    uid = users[uname]["id"]
    assert users[uname]["role"] == "boardUser", users[uname]
    assert not any(uid in ids for ids in s["managers"].values()), s["managers"]
    assert not any(m["userId"] == uid for m in s["memberships"]), s["memberships"]
PY8
jq '.strictExpectedBoardRoles = true' "$cfg" > "$cfg.x"; mv "$cfg.x" "$cfg"
if run_hook "$P"; then
  cat "$out"; fail "strictExpectedBoardRoles=true must fail when board memberships are missing"
fi
grep -q 'expected board role prerequisite(s) failed' "$out" || { cat "$out"; fail "strict prerequisite failure not logged"; }
stop_fake

# Explicit boardMembers seats reviewer (viewer) while preserving existing engineering (viewer) without broadening to editor.
cat > "$cfg" <<'JSON'
{"projects": [{"name": "Delivery", "managers": ["main"], "boardMembers": [{"persona": "engineering", "role": "editor"}, {"persona": "reviewer", "role": "viewer"}]}],
 "expectedBoardRoles": [
   {"project": "Delivery", "persona": "engineering", "role": "editor"},
   {"project": "Delivery", "persona": "reviewer", "role": "viewer"}
 ],
 "strictExpectedBoardRoles": false,
 "boardRole": "editor",
 "emailDomain": "boards.alpha.spokes.example.com"}
JSON
start_fake FAKE_USERS="main:main@boards.alpha.spokes.example.com:projectOwner,engineering:engineering@boards.alpha.spokes.example.com:boardUser,reviewer:reviewer@boards.alpha.spokes.example.com:boardUser" \
  FAKE_PROJECTS="Delivery:shared:1"
ENG_ID=$(state "$P" | jq -r '.users[] | select(.username == "engineering") | .id')
PID=$(state "$P" | jq -r '.projects[0].id')
BID=$(state "$P" | jq -r '.boards[0].id')
# Make local admin ("1") project manager first (Planka 2.1.1 rule), then seed engineering as viewer: hook must NEVER broaden viewer -> editor.
curl -fsS -X POST -H "$auth" -H 'Content-Type: application/json' \
  -d '{"userId":"1"}' "http://127.0.0.1:$P/api/projects/$PID/project-managers" >/dev/null || fail "seed admin manager"
curl -fsS -X POST -H "$auth" -H 'Content-Type: application/json' \
  -d "{\"userId\":\"$ENG_ID\",\"role\":\"viewer\"}" "http://127.0.0.1:$P/api/boards/$BID/board-memberships" >/dev/null || fail "seed engineering viewer"
before_bm=$(counter "$P" boardMemberships.create)
run_hook "$P" || { cat "$out"; fail "explicit boardMembers run failed"; }
assert_eq "$(counter "$P" boardMemberships.create)" "$((before_bm + 2))" "main + reviewer added, engineering kept without broadening"
grep -q "PREREQUISITE project 'Delivery' board 'Delivery 1'.*persona 'engineering': board role is 'viewer', expected 'editor'" "$out" \
  || { cat "$out"; fail "role mismatch prerequisite not logged"; }
python3 - "$(state "$P")" <<'PY9' || fail "existing viewer role must not be broadened"
import json, sys
s = json.loads(sys.argv[1]); users = {u["username"]: u for u in s["users"]}
eng, rev = users["engineering"]["id"], users["reviewer"]["id"]
assert users["engineering"]["role"] == "boardUser" and users["reviewer"]["role"] == "boardUser"
assert not any(eng in ids or rev in ids for ids in s["managers"].values()), s["managers"]
by_uid = {m["userId"]: m["role"] for m in s["memberships"]}
assert by_uid[eng] == "viewer", ("must not broaden viewer->editor", by_uid)
assert by_uid[rev] == "viewer", ("reviewer seated explicitly as viewer", by_uid)
PY9
# Repeat deploy writes nothing and never broadens.
writes_before=$(counter "$P" boardMemberships.create)
run_hook "$P" || { cat "$out"; fail "repeat boardMembers deploy failed"; }
assert_eq "$(counter "$P" boardMemberships.create)" "$writes_before" "repeat deploy adds no board membership"
assert_eq "$(counter "$P" users.update)" 0 "repeat deploy broadens no user role"
stop_fake

# N. Private project converted to shared in the same run must re-fetch /projects before evaluating
#    expectedBoardRoles (strictExpectedBoardRoles=true must pass once converted and seated).
cat > "$cfg" <<'JSON'
{"projects": [{"name": "Delivery", "managers": ["main"], "boardMembers": [{"persona": "engineering", "role": "editor"}]}],
 "expectedBoardRoles": [
   {"project": "Delivery", "persona": "engineering", "role": "editor"}
 ],
 "strictExpectedBoardRoles": true,
 "boardRole": "editor",
 "emailDomain": "boards.alpha.spokes.example.com"}
JSON
start_fake FAKE_USERS="main:main@boards.alpha.spokes.example.com:projectOwner,engineering:engineering@boards.alpha.spokes.example.com:boardUser" \
  FAKE_PROJECTS="Delivery:private:1"
run_hook "$P" || { cat "$out"; fail "private-to-shared conversion with strictExpectedBoardRoles failed"; }
assert_eq "$(counter "$P" projects.share)" 1 "Delivery converted from private to shared"
grep -q 'expected board roles checked: 1 listed, 1 board assignment(s) verified, 0 prerequisite(s) missing' "$out" \
  || { cat "$out"; fail "expectedBoardRoles did not verify newly shared project"; }
stop_fake
pass
