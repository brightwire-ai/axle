#!/usr/bin/env bash
# identities.sh hook (card C15): persona users, API keys into Secret Manager, template boards.
# Runs the script against a fake Planka + Secret Manager + metadata server (fake_planka_sm.py):
# idempotent on the second run, never prints a key, exits non-zero when a persona or a secret
# container is missing, accepts the admin terms once, rotates only on request.
source "$(dirname "$0")/lib.sh"
SCRIPT="${CHART_DIR}/scripts/identities.sh"
[ -f "$SCRIPT" ] || fail "missing ${SCRIPT}"
bash -n "$SCRIPT" || fail "identities.sh does not parse"
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
roster=$(mktemp); out=$(mktemp); trap 'rm -f "$roster" "$out"; kill $(jobs -p) 2>/dev/null || true' EXIT
cat > "$roster" <<'JSON'
{"personas": ["default", "coding-agent"], "emailDomain": "boards.alpha.spokes.example.com", "seedTemplates": true,
 "templates": {"projectName": "Axle templates",
   "boards": [{"name": "Template: project board", "lists": ["Backlog", "In Progress", "QA", "Question", "Blockers", "Admin Review", "Done"]},
              {"name": "Template: workflow board", "lists": ["Backlog", "This Week", "In Progress", "Review", "Published"]}],
   "labels": [{"name": "epic", "color": "berry-red"}, {"name": "planning", "color": "lagoon-blue"}, {"name": "lane:persona", "color": "lilac-eyes"},
              {"name": "lane:coder", "color": "navy-blue"}, {"name": "tier:budget", "color": "light-concrete"}, {"name": "tier:premium", "color": "egg-yellow"},
              {"name": "risk:R0", "color": "fresh-salad"}, {"name": "risk:R1", "color": "light-orange"}, {"name": "risk:R2", "color": "apricot-red"},
              {"name": "needs-admin", "color": "pumpkin-orange"}]}}
JSON
run_hook() { # $1 port, rest extra env
  env PLANKA_URL="http://127.0.0.1:$1" PLANKA_ADMIN_EMAIL=axle-admin@boards.example PLANKA_ADMIN_PASSWORD=admin-secret \
      TENANT_SLUG=alpha SECRETS_PROJECT_ID=example-project ROSTER_FILE="$roster" \
      SM_URL="http://127.0.0.1:$1" METADATA_URL="http://127.0.0.1:$1" HOME=/tmp "${@:2}" bash "$SCRIPT" > "$out" 2>&1
}
counter() { curl -fsS "http://127.0.0.1:$1/__state" | jq -r --arg k "$2" '.counters[$k] // 0'; }
no_key_leak() { # every key the fake issued must be absent from the hook output
  for k in $(curl -fsS "http://127.0.0.1:$1/__state" | jq -r '.issued_keys[]'); do ! grep -q -- "$k" "$out" || fail "API key printed by the hook ($2)"; done
  ! grep -qE 'FAKEKEY|admin-secret|FAKE-GCP-TOKEN|FAKE-ACCESS-TOKEN' "$out" || fail "credential-looking string in hook output ($2)"
}
SECRETS='int--planka--alpha--DEFAULT_API_KEY,int--planka--alpha--CODING_AGENT_API_KEY'

# A. first run creates everything; second run creates nothing; rotate re-mints.
start_fake FAKE_SECRETS="$SECRETS"
run_hook "$P" || { cat "$out"; fail "first run failed"; }
no_key_leak "$P" "first run"
assert_eq "$(counter "$P" users.create)" 2 "one user per persona plus coding-agent"
assert_eq "$(counter "$P" apiKey.create)" 2 "one API key per user"
assert_eq "$(counter "$P" sm.addVersion)" 2 "one Secret Manager version per key"
assert_eq "$(counter "$P" projects.create)" 1 "one template project"
assert_eq "$(counter "$P" projects.update)" 1 "template project hidden"
assert_eq "$(counter "$P" boards.create)" 2 "two template boards"
assert_eq "$(counter "$P" lists.create)" 12 "7 + 5 lists"
assert_eq "$(counter "$P" labels.create)" 20 "10 labels on each template board"
python3 - "$(curl -fsS "http://127.0.0.1:$P/__state")" <<'PY' || fail "state after first run"
import json, sys, base64
s = json.loads(sys.argv[1])
users = {u["username"]: u for u in s["users"]}
assert {"default", "coding_agent"} <= set(users), users.keys()               # Planka forbids '-' in usernames
assert all(users[u]["role"] == "boardUser" and users[u]["email"].endswith("@boards.alpha.spokes.example.com") for u in ("default", "coding_agent")), users
assert users["coding_agent"]["name"] == "coding-agent"
for name, vers in s["secrets"].items():
    assert len(vers) == 1 and base64.b64decode(vers[0]).decode().startswith("FAKEKEY-"), (name, vers)  # the real key, base64 payload
pr = s["projects"][0]; assert pr["type"] == "private" and pr["isHidden"] is True and pr["name"] == "Axle templates", pr
boards = {b["name"]: b for b in s["boards"]}
assert set(boards) == {"Template: project board", "Template: workflow board"}
def lists(b): return [l["name"] for l in sorted((l for l in s["lists"] if l["boardId"] == boards[b]["id"] and l["type"] == "active"), key=lambda l: l["position"])]
assert lists("Template: project board") == ["Backlog", "In Progress", "QA", "Question", "Blockers", "Admin Review", "Done"], lists("Template: project board")
assert lists("Template: workflow board") == ["Backlog", "This Week", "In Progress", "Review", "Published"]
labels = {(l["boardId"], l["name"]): l["color"] for l in s["labels"]}
assert labels[(boards["Template: project board"]["id"], "epic")] == "berry-red" and labels[(boards["Template: workflow board"]["id"], "risk:R2")] == "apricot-red"
assert all(b["projectId"] == pr["id"] for b in boards.values()), boards
ca_uid = users["coding_agent"]["id"]
ca_boards = {m["boardId"] for m in s["memberships"] if m["userId"] == ca_uid and m["role"] == "editor"}
assert ca_boards == {b["id"] for b in boards.values()}, (ca_boards, boards)
print("first run state ok")
PY
run_hook "$P" || { cat "$out"; fail "second run failed"; }
no_key_leak "$P" "second run"
assert_eq "$(counter "$P" users.create)" 2 "second run creates no user"
assert_eq "$(counter "$P" apiKey.create)" 2 "second run mints no key"
assert_eq "$(counter "$P" sm.addVersion)" 2 "second run adds no version"
assert_eq "$(counter "$P" projects.create)" 1 "second run creates no project"
assert_eq "$(counter "$P" boards.create)" 2 "second run creates no board"
assert_eq "$(counter "$P" lists.create)" 12 "second run creates no list"
assert_eq "$(counter "$P" labels.create)" 20 "second run creates no label"
assert_eq "$(counter "$P" boardMemberships.create)" 2 "second run adds no coding_agent membership"
grep -q 'identities\] .*ok' "$out" || fail "second run did not report ok"
run_hook "$P" IDENTITIES_ROTATE=true || { cat "$out"; fail "rotate run failed"; }
no_key_leak "$P" "rotate run"
assert_eq "$(counter "$P" apiKey.create)" 4 "rotate re-mints every key"
assert_eq "$(counter "$P" sm.addVersion)" 4 "rotate adds a version per key"
assert_eq "$(counter "$P" users.create)" 2 "rotate creates no user"
stop_fake

# B. admin terms pending on first login: accepted once, then the run proceeds.
start_fake FAKE_SECRETS="$SECRETS" FAKE_TERMS=1
run_hook "$P" || { cat "$out"; fail "terms run failed"; }
assert_eq "$(counter "$P" acceptTerms)" 1 "terms accepted once"
assert_eq "$(counter "$P" apiKey.create)" 2 "keys minted after the terms"
no_key_leak "$P" "terms run"
stop_fake

# C. secret container missing: non-zero, names the secret, nothing written.
start_fake FAKE_SECRETS=int--planka--alpha--DEFAULT_API_KEY
run_hook "$P" && fail "missing secret container must fail"
grep -q 'int--planka--alpha--CODING_AGENT_API_KEY' "$out" || fail "failure does not name the missing secret"
grep -qi 'needs-apply\|terraform' "$out" || fail "failure does not point at the Terraform step"
no_key_leak "$P" "missing secret"
stop_fake

# D. a persona whose user cannot be created: non-zero, names the persona.
start_fake FAKE_SECRETS="$SECRETS" FAKE_FAIL_USERS=default
run_hook "$P" && fail "persona missing must fail"
grep -q 'persona.*default' "$out" || fail "failure does not name the persona"
no_key_leak "$P" "persona missing"
stop_fake

# E. wrong admin password: non-zero, no credential echoed.
start_fake FAKE_SECRETS="$SECRETS"
run_hook "$P" PLANKA_ADMIN_PASSWORD=wrong && fail "bad admin login must fail"
! grep -q 'wrong' "$out" || fail "password echoed"
stop_fake

# F. Planka 2.1.1 board routes: the fake only accepts POST /api/projects/:projectId/boards with name + position,
#    so a regression to POST /api/boards (absent in 2.1.1) fails section A instead of passing silently.
start_fake FAKE_SECRETS="$SECRETS" FAKE_PROJECTS=Existing,Shared:shared
auth="Authorization: Bearer FAKE-ACCESS-TOKEN"  # the fake's token (fake_planka_sm.py _auth); a variable keeps gitleaks curl-auth-header quiet
post() { curl -s -o /dev/null -w '%{http_code}' -X POST -H "$auth" -H 'Content-Type: application/json' -d "$2" "http://127.0.0.1:$P$1"; }
epid=$(curl -fsS "http://127.0.0.1:$P/__state" | jq -r '.projects[] | select(.name=="Existing") | .id')
spid=$(curl -fsS "http://127.0.0.1:$P/__state" | jq -r '.projects[] | select(.name=="Shared") | .id')
assert_eq "$(post /api/boards "{\"projectId\":\"$epid\",\"name\":\"x\",\"position\":1}")" 404 "POST /api/boards is not a 2.1.1 route"
assert_eq "$(post "/api/projects/$epid/boards" '{"name":"x"}')" 400 "position is required"
assert_eq "$(post "/api/projects/$epid/boards" '{"name":"x","position":-1}')" 400 "position must be >= 0"
assert_eq "$(post /api/projects/nope/boards '{"name":"x","position":1}')" 404 "unknown project"
assert_eq "$(post "/api/projects/$spid/boards" '{"name":"x","position":1}')" 404 "admin not a project manager"
assert_eq "$(post "/api/projects/$epid/boards" '{"name":"x","position":65536}')" 200 "project-scoped create"
! grep -qE 'POST /(api/)?boards\b' "$SCRIPT" || fail "identities.sh still posts to /api/boards"
stop_fake

# G. Hub tickets board setup (#2403): fresh board creates "Needs Admin"; legacy/renamed boards with any
#    of "Needs Admin", "Needs Human", or "Human Review" reuse the existing list without creating a second one.
tickets_roster=$(mktemp); legacy_roster=$(mktemp); human_review_roster=$(mktemp)
trap 'rm -f "$roster" "$out" "$tickets_roster" "$legacy_roster" "$human_review_roster"; kill $(jobs -p) 2>/dev/null || true' EXIT
cat > "$tickets_roster" <<'JSON'
{"personas": ["default", "coding-agent"], "emailDomain": "boards.alpha.spokes.example.com", "seedTemplates": true,
 "templates": {"projectName": "Hub operations",
   "boards": [{"name": "Hub tickets", "lists": ["Open", "Needs Admin", "Approved", "Applied", "Closed", "Rejected", "Cancelled"]}],
   "labels": [{"name": "needs-human", "color": "pumpkin-orange"}]}}
JSON
cat > "$legacy_roster" <<'JSON'
{"personas": ["default", "coding-agent"], "emailDomain": "boards.alpha.spokes.example.com", "seedTemplates": true,
 "templates": {"projectName": "Hub operations",
   "boards": [{"name": "Hub tickets", "lists": ["Open", "Needs Human", "Approved", "Applied", "Closed", "Rejected", "Cancelled"]}],
   "labels": [{"name": "needs-human", "color": "pumpkin-orange"}]}}
JSON
cat > "$human_review_roster" <<'JSON'
{"personas": ["default", "coding-agent"], "emailDomain": "boards.alpha.spokes.example.com", "seedTemplates": true,
 "templates": {"projectName": "Hub operations",
   "boards": [{"name": "Hub tickets", "lists": ["Open", "Human Review", "Approved", "Applied", "Closed", "Rejected", "Cancelled"]}],
   "labels": [{"name": "needs-human", "color": "pumpkin-orange"}]}}
JSON
# G1. Fresh board creates "Needs Admin"; a legacy roster still saying "Needs Human" does NOT create a second list.
start_fake FAKE_SECRETS="$SECRETS"
run_hook "$P" ROSTER_FILE="$tickets_roster" || { cat "$out"; fail "fresh Hub tickets run failed"; }
assert_eq "$(counter "$P" lists.create)" 7 "fresh Hub tickets board creates 7 lists including Needs Admin"
python3 - "$(curl -fsS "http://127.0.0.1:$P/__state")" <<'PY' || fail "fresh Hub tickets state"
import json, sys
s = json.loads(sys.argv[1])
names = [l["name"] for l in sorted((l for l in s["lists"] if l["type"] == "active"), key=lambda l: l["position"])]
assert names == ["Open", "Needs Admin", "Approved", "Applied", "Closed", "Rejected", "Cancelled"], names
PY
run_hook "$P" ROSTER_FILE="$legacy_roster" || { cat "$out"; fail "legacy Needs Human roster on renamed Needs Admin board failed"; }
assert_eq "$(counter "$P" lists.create)" 7 "renamed Needs Admin board reused by legacy Needs Human roster without creating a second list"
stop_fake
# G2. Existing legacy "Needs Human" board + upgraded "Needs Admin" roster creates no second list.
start_fake FAKE_SECRETS="$SECRETS"
run_hook "$P" ROSTER_FILE="$legacy_roster" || { cat "$out"; fail "legacy Hub tickets seed failed"; }
assert_eq "$(counter "$P" lists.create)" 7 "legacy board seeded with 7 lists"
run_hook "$P" ROSTER_FILE="$tickets_roster" || { cat "$out"; fail "upgraded Needs Admin seed on legacy board failed"; }
assert_eq "$(counter "$P" lists.create)" 7 "legacy Needs Human list reused without creating a second Needs Admin list"
python3 - "$(curl -fsS "http://127.0.0.1:$P/__state")" <<'PY' || fail "legacy Hub tickets state"
import json, sys
s = json.loads(sys.argv[1])
names = [l["name"] for l in sorted((l for l in s["lists"] if l["type"] == "active"), key=lambda l: l["position"])]
assert names == ["Open", "Needs Human", "Approved", "Applied", "Closed", "Rejected", "Cancelled"], names
PY
stop_fake
# G3. Existing legacy "Human Review" board + upgraded "Needs Admin" roster creates no second list.
start_fake FAKE_SECRETS="$SECRETS"
run_hook "$P" ROSTER_FILE="$human_review_roster" || { cat "$out"; fail "legacy Human Review seed failed"; }
assert_eq "$(counter "$P" lists.create)" 7 "legacy Human Review board seeded with 7 lists"
run_hook "$P" ROSTER_FILE="$tickets_roster" || { cat "$out"; fail "upgraded Needs Admin seed on Human Review board failed"; }
assert_eq "$(counter "$P" lists.create)" 7 "legacy Human Review list reused without creating a second Needs Admin list"
python3 - "$(curl -fsS "http://127.0.0.1:$P/__state")" <<'PY' || fail "legacy Human Review state"
import json, sys
s = json.loads(sys.argv[1])
names = [l["name"] for l in sorted((l for l in s["lists"] if l["type"] == "active"), key=lambda l: l["position"])]
assert names == ["Open", "Human Review", "Approved", "Applied", "Closed", "Rejected", "Cancelled"], names
PY
stop_fake

# H. Project board Admin Review + needs-admin upgrade idempotency (#84):
#    a legacy board with "Human Review" + "needs-human" re-seeded with upgraded "Admin Review" +
#    "needs-admin" creates zero duplicate lists and zero duplicate labels; 2nd run is a 0-write no-op.
legacy_proj_roster=$(mktemp)
trap 'rm -f "$roster" "$out" "$tickets_roster" "$legacy_roster" "$human_review_roster" "$legacy_proj_roster"; kill $(jobs -p) 2>/dev/null || true' EXIT
cat > "$legacy_proj_roster" <<'JSON'
{"personas": ["default", "coding-agent"], "emailDomain": "boards.alpha.spokes.example.com", "seedTemplates": true,
 "templates": {"projectName": "Axle templates",
   "boards": [{"name": "Template: project board", "lists": ["Backlog", "In Progress", "QA", "Question", "Blockers", "Human Review", "Done"]},
              {"name": "Template: workflow board", "lists": ["Backlog", "This Week", "In Progress", "Review", "Published"]}],
   "labels": [{"name": "epic", "color": "berry-red"}, {"name": "planning", "color": "lagoon-blue"}, {"name": "lane:persona", "color": "lilac-eyes"},
              {"name": "lane:coder", "color": "navy-blue"}, {"name": "tier:budget", "color": "light-concrete"}, {"name": "tier:premium", "color": "egg-yellow"},
              {"name": "risk:R0", "color": "fresh-salad"}, {"name": "risk:R1", "color": "light-orange"}, {"name": "risk:R2", "color": "apricot-red"},
              {"name": "needs-human", "color": "pumpkin-orange"}]}}
JSON
start_fake FAKE_SECRETS="$SECRETS"
run_hook "$P" ROSTER_FILE="$legacy_proj_roster" || { cat "$out"; fail "legacy project board seed failed"; }
assert_eq "$(counter "$P" lists.create)" 12 "legacy seed creates 12 lists"
assert_eq "$(counter "$P" labels.create)" 20 "legacy seed creates 20 labels"
run_hook "$P" ROSTER_FILE="$roster" || { cat "$out"; fail "upgraded Admin Review + needs-admin re-seed failed"; }
assert_eq "$(counter "$P" lists.create)" 12 "re-seeding legacy Human Review with Admin Review creates 0 duplicate lists"
assert_eq "$(counter "$P" labels.create)" 20 "re-seeding legacy needs-human with needs-admin creates 0 duplicate labels"
run_hook "$P" ROSTER_FILE="$roster" || { cat "$out"; fail "second upgraded re-seed failed"; }
assert_eq "$(counter "$P" lists.create)" 12 "second run creates 0 lists"
assert_eq "$(counter "$P" labels.create)" 20 "second run creates 0 labels"
stop_fake
pass
