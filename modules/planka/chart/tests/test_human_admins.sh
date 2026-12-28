#!/usr/bin/env bash
# human-admins.sh hook against the Planka 2.1.1 rules (fake_planka_sm.py mirrors them): humans become
# admins (or keep the role SSO gives them), manager personas become project owners, the local admin's
# visible private projects become shared (hidden ones stay private), humans and personas become
# managers of every shared project and board members of every board, idempotent on the second run, a
# human without a Planka user is skipped unless createMissing, a foreign private project is untouched,
# bad admin login fails, no credential echoed.
source "$(dirname "$0")/lib.sh"
SCRIPT="${CHART_DIR}/scripts/human-admins.sh"
[ -f "$SCRIPT" ] || fail "missing ${SCRIPT}"
bash -n "$SCRIPT" || fail "human-admins.sh does not parse"
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
cfg=$(mktemp); out=$(mktemp); trap 'rm -f "$cfg" "$out"; kill $(jobs -p) 2>/dev/null || true' EXIT
base_cfg() {
  cat > "$cfg" <<'JSON'
{"humans": [{"email": "Owner@Example.com", "username": "owner", "name": "Example Owner"},
            {"email": "second@example.com", "username": "second", "name": "Second Admin"}],
 "managerPersonas": ["main"], "createMissing": false, "shareAdminProjects": true, "boardRole": "editor",
 "ssoRoles": false, "ssoAdminRoles": "hub-admins", "emailDomain": "boards.alpha.spokes.example.com"}
JSON
}
run_hook() { # $1 port, rest extra env
  env PLANKA_URL="http://127.0.0.1:$1" PLANKA_ADMIN_EMAIL=axle-admin@boards.example PLANKA_ADMIN_PASSWORD=admin-secret \
      CONFIG_FILE="$cfg" HOME=/tmp "${@:2}" bash "$SCRIPT" > "$out" 2>&1
}
counter() { curl -fsS "http://127.0.0.1:$1/__state" | jq -r --arg k "$2" '.counters[$k] // 0'; }
no_leak() { ! grep -qE 'admin-secret|FAKE-ACCESS-TOKEN' "$out" || fail "credential-looking string in hook output ($1)"; }

# A. Local roles (ssoRoles false). Owner exists as boardUser with a differently-cased e-mail, persona
#    main exists as boardUser, second has never signed in. Projects: two private ones owned by the
#    local admin (2 + 1 boards) and the hidden template project (2 boards). First run: owner -> admin,
#    main -> projectOwner, both visible projects shared, owner + main managers on both, members of the
#    3 boards; template project untouched; second reported. Second run: no writes.
base_cfg
start_fake FAKE_USERS="owner:owner@example.com:boardUser,main:main@boards.alpha.spokes.example.com:boardUser" \
  FAKE_PROJECTS="Axle platform:private:2,Website:private:1,Axle templates:hidden:2"
run_hook "$P" || { cat "$out"; fail "first run failed"; }
no_leak "first run"
assert_eq "$(counter "$P" users.update)" 2 "owner -> admin, main -> projectOwner"
assert_eq "$(counter "$P" users.create)" 0 "no user created without createMissing"
assert_eq "$(counter "$P" projects.share)" 2 "both visible private projects shared"
assert_eq "$(counter "$P" projectManagers.create)" 4 "2 managers x 2 shared projects"
assert_eq "$(counter "$P" boardMemberships.create)" 6 "2 members x 3 boards of the shared projects"
grep -q 'second@example.com: no Planka user' "$out" || fail "missing human not reported"
grep -q 'human-admins ok' "$out" || fail "no ok line"
python3 - "$(curl -fsS "http://127.0.0.1:$P/__state")" <<'PY' || fail "state after first run"
import json, sys
s = json.loads(sys.argv[1])
users = {u["username"]: u for u in s["users"]}
assert users["owner"]["role"] == "admin", users["owner"]
assert users["main"]["role"] == "projectOwner", "a manager persona must be a project owner (Planka 2.1)"
projects = {p["name"]: p for p in s["projects"]}
for n in ("Axle platform", "Website"):
    assert projects[n]["ownerProjectManagerId"] is None, projects[n]
    assert set(s["managers"][projects[n]["id"]]) == {"1", users["owner"]["id"], users["main"]["id"]}, (n, s["managers"])
tpl = projects["Axle templates"]
assert tpl["ownerProjectManagerId"] and tpl["isHidden"], "hidden template project stays private"
assert s["managers"][tpl["id"]] == ["1"], s["managers"][tpl["id"]]
shared_boards = {b["id"] for b in s["boards"] if b["projectId"] != tpl["id"]}
got = {(m["boardId"], m["userId"], m["role"]) for m in s["memberships"]}
want = {(b, u, "editor") for b in shared_boards for u in (users["owner"]["id"], users["main"]["id"])}
assert got == want, (got, want)
print("first run state ok")
PY
run_hook "$P" || { cat "$out"; fail "second run failed"; }
no_leak "second run"
assert_eq "$(counter "$P" users.update)" 2 "second run changes no role"
assert_eq "$(counter "$P" projects.share)" 2 "second run shares nothing"
assert_eq "$(counter "$P" projectManagers.create)" 4 "second run adds no manager"
assert_eq "$(counter "$P" boardMemberships.create)" 6 "second run adds no member"
grep -q '0 manager membership(s) added, 0 board membership(s) added' "$out" || fail "second run did not report zero additions"
stop_fake

# B. createMissing without board memberships: second is created as admin and made manager; owner is
#    already admin; the missing persona is reported; boardRole "" adds no membership.
base_cfg; jq '.createMissing = true | .boardRole = ""' "$cfg" > "$cfg.x"; mv "$cfg.x" "$cfg"
start_fake FAKE_USERS="owner:owner@example.com:admin" FAKE_PROJECTS="Axle platform:private:1"
run_hook "$P" || { cat "$out"; fail "createMissing run failed"; }
no_leak "createMissing"
assert_eq "$(counter "$P" users.create)" 1 "second human created"
assert_eq "$(counter "$P" users.update)" 0 "owner already admin"
assert_eq "$(counter "$P" boardMemberships.create)" 0 "no board membership with boardRole empty"
python3 - "$(curl -fsS "http://127.0.0.1:$P/__state")" <<'PY' || fail "state after createMissing"
import json, sys
s = json.loads(sys.argv[1]); users = {u["username"]: u for u in s["users"]}
assert users["second"]["role"] == "admin" and users["second"]["email"] == "second@example.com", users["second"]
pid = next(iter(s["managers"])); assert set(s["managers"][pid]) == {"1", users["owner"]["id"], users["second"]["id"]}, s["managers"]
print("createMissing state ok")
PY
grep -q 'persona main: no Planka user' "$out" || fail "missing persona not reported"
stop_fake

# C. SSO roles (hub posture): Planka refuses role writes on SSO users. Owner signed in without the
#    admin group (boardUser): reported, not promoted, not a manager, still a board member. Second
#    signed in with it (admin): manager. The shared project was not managed by the local admin, which
#    adds itself first (Planka lets only managers add board members).
base_cfg; jq '.ssoRoles = true | .managerPersonas = []' "$cfg" > "$cfg.x"; mv "$cfg.x" "$cfg"
start_fake FAKE_SSO_ROLES=1 FAKE_USERS="owner:owner@example.com:boardUser:sso,second:second@example.com:admin:sso" \
  FAKE_PROJECTS="Team:shared:1"
run_hook "$P" || { cat "$out"; fail "sso roles run failed"; }
assert_eq "$(counter "$P" users.update)" 0 "no role write on SSO users"
grep -q "Owner@Example.com: role boardUser comes from SSO; add them to Keycloak group(s) 'hub-admins'" "$out" || fail "SSO role gap not reported"
assert_eq "$(counter "$P" projectManagers.create)" 2 "local admin + second"
assert_eq "$(counter "$P" boardMemberships.create)" 2 "owner + second on the board"
python3 - "$(curl -fsS "http://127.0.0.1:$P/__state")" <<'PY' || fail "state after sso roles run"
import json, sys
s = json.loads(sys.argv[1]); users = {u["username"]: u for u in s["users"]}
pid = s["projects"][0]["id"]
assert set(s["managers"][pid]) == {"1", users["second"]["id"]}, s["managers"]
print("sso roles state ok")
PY
stop_fake

# D. A private project owned by someone else is invisible to the local admin and left alone.
base_cfg
start_fake FAKE_USERS="owner:owner@example.com:admin" FAKE_PROJECTS="Theirs:foreign:1,Axle platform:private:0"
run_hook "$P" || { cat "$out"; fail "foreign project run failed"; }
assert_eq "$(counter "$P" projects.share)" 1 "only the local admin's project is shared"
python3 - "$(curl -fsS "http://127.0.0.1:$P/__state")" <<'PY' || fail "foreign project touched"
import json, sys
s = json.loads(sys.argv[1]); p = {x["name"]: x for x in s["projects"]}
assert p["Theirs"]["ownerProjectManagerId"] and s["managers"][p["Theirs"]["id"]] == ["2"], p["Theirs"]
assert not s["memberships"], s["memberships"]
print("foreign project untouched")
PY
stop_fake

# E. no project yet: exit 0 with a clear line, no membership.
base_cfg
start_fake
run_hook "$P" || { cat "$out"; fail "empty instance run failed"; }
grep -q 'nothing to converge' "$out" || fail "empty instance did not report nothing to converge"
assert_eq "$(counter "$P" projectManagers.create)" 0 "no membership on an empty instance"
stop_fake

# F. admin terms pending on first login: accepted once, then converges.
start_fake FAKE_TERMS=1 FAKE_USERS="owner:owner@example.com:boardUser" FAKE_PROJECTS="Axle platform"
run_hook "$P" || { cat "$out"; fail "terms run failed"; }
assert_eq "$(counter "$P" acceptTerms)" 1 "terms accepted once"
assert_eq "$(counter "$P" projectManagers.create)" 1 "owner made manager after the terms"
stop_fake

# G. wrong admin password: non-zero, nothing echoed.
start_fake
run_hook "$P" PLANKA_ADMIN_PASSWORD=wrong && fail "bad admin login must fail"
! grep -q 'wrong' "$out" || fail "password echoed"
stop_fake
# H. Private projects of projects.items (config privateProjects) are excluded by name even when the local
#    admin can see a lookalike: its own private one is not shared, a shared one gets no manager and no
#    board member; the other projects converge as usual. A persona-owned private project is not listed
#    to the local admin at all.
base_cfg; jq '.privateProjects = ["Coaching — Owner", "Coaching — Second"]' "$cfg" > "$cfg.x"; mv "$cfg.x" "$cfg"
start_fake FAKE_USERS="owner:owner@example.com:admin,main:main@boards.alpha.spokes.example.com:projectOwner,coach:coach@x:projectOwner" \
  FAKE_PROJECTS="Coaching — Owner:private:1,Coaching — Second:shared:1,Coaching — Third:owner=coach:1,Team:private:1"
run_hook "$P" || { cat "$out"; fail "private exclusion run failed"; }
grep -q "project 'Coaching — Owner': a private project of projects.items; never shared or managed here" "$out" || fail "exclusion not logged"
assert_eq "$(counter "$P" projects.share)" 1 "only Team shared"
python3 - "$(curl -fsS "http://127.0.0.1:$P/__state")" <<'PY' || fail "private project touched by human-admins"
import json, sys
s = json.loads(sys.argv[1]); users = {u["username"]: u for u in s["users"]}
p = {x["name"]: x for x in s["projects"]}
assert p["Coaching — Owner"]["ownerProjectManagerId"] and s["managers"][p["Coaching — Owner"]["id"]] == ["1"], "lookalike stays private, no manager added"
assert s["managers"][p["Coaching — Second"]["id"]] == [], "shared lookalike gets no manager"
assert s["managers"][p["Coaching — Third"]["id"]] == [users["coach"]["id"]], "persona-owned project untouched"
excluded = {b["id"] for b in s["boards"] if b["projectId"] != p["Team"]["id"]}
assert not any(m["boardId"] in excluded for m in s["memberships"]), s["memberships"]
assert set(s["managers"][p["Team"]["id"]]) == {"1", users["owner"]["id"], users["main"]["id"]}, s["managers"]
print("private exclusion ok")
PY
grep -q 'human-admins ok: 3 project(s) (0 private kept, 2 private from projects.items)' "$out" || { cat "$out"; fail "persona-owned project listed to the local admin"; }
stop_fake
pass
