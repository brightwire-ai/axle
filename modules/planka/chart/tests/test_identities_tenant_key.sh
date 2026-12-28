#!/usr/bin/env bash
# identities.sh tenant-key guard: Planka 2.1.1 holds one API key per user, so minting a persona key for
# the user that owns the tenant integration key (int--planka--<slug>--API_KEY, used by mcp-planka)
# would silently break it. The hook asks Planka who the tenant key is (GET /api/users/me) and never
# mints for that user: the persona gets a copy of the tenant key instead. Unknown owner: no mint for
# anyone, exit 0, loud warnings. Fake Planka + Secret Manager + metadata server (fake_planka_sm.py,
# which replaces a user's key on every mint like Planka 2.1.1 does).
source "$(dirname "$0")/lib.sh"
SCRIPT="${CHART_DIR}/scripts/identities.sh"
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
roster=$(mktemp); out=$(mktemp); trap 'rm -f "$roster" "$out"; kill $(jobs -p) 2>/dev/null || true' EXIT
run_hook() { # $1 port, rest extra env
  env PLANKA_URL="http://127.0.0.1:$1" PLANKA_ADMIN_EMAIL=axle-admin@boards.example PLANKA_ADMIN_PASSWORD=admin-secret \
      TENANT_SLUG=alpha SECRETS_PROJECT_ID=example-project ROSTER_FILE="$roster" \
      SM_URL="http://127.0.0.1:$1" METADATA_URL="http://127.0.0.1:$1" HOME=/tmp "${@:2}" bash "$SCRIPT" > "$out" 2>&1
}
state() { curl -fsS "http://127.0.0.1:$1/__state"; }
counter() { state "$1" | jq -r --arg k "$2" '.counters[$k] // 0'; }
no_key_leak() { # neither a minted key nor the tenant key may appear in the hook output
  for k in $(state "$1" | jq -r '.issued_keys[]') "$TK"; do ! grep -q -- "$k" "$out" || fail "API key printed by the hook ($2)"; done
  ! grep -qE 'FAKEKEY|admin-secret|FAKE-GCP-TOKEN|FAKE-ACCESS-TOKEN' "$out" || fail "credential-looking string in hook output ($2)"
}
whoami_tk() { # Planka username the tenant key authenticates as, or the HTTP code when it is rejected
  local hdr="X-Api-Key: $TK" code  # header from a variable (gitleaks curl-auth-header)
  code=$(curl -s -o "$out.me" -w '%{http_code}' -H "$hdr" "http://127.0.0.1:$1/api/users/me")
  if [ "$code" = 200 ]; then jq -r '.item.username' "$out.me"; else echo "$code"; fi; rm -f "$out.me"
}
secret_values() { # $1 port, $2 secret -> decoded versions, one per line
  state "$1" | jq -r --arg n "$2" '.secrets[$n][]? | @base64d'
}
jq -cn '{personas: ["main", "engineering", "coding-agent"], emailDomain: "boards.example.com", seedTemplates: false, templates: {}}' > "$roster"
PFX=int--planka--alpha--
SECRETS="${PFX}MAIN_API_KEY,${PFX}ENGINEERING_API_KEY,${PFX}CODING_AGENT_API_KEY"
TK="tk$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"  # generated tenant key, never a literal

# A. tenant key owned by persona user main (legacy spoke): main is never minted, its secret gets the
#    tenant key, the tenant key keeps working; second run idle; rotate copies again, still no mint.
start_fake FAKE_SECRETS="$SECRETS" FAKE_USERS=main:main@boards.example.com:boardUser \
  FAKE_API_KEYS="main:$TK" FAKE_SECRET_VALUES="${PFX}API_KEY:$TK"
assert_eq "$(whoami_tk "$P")" main "fixture: tenant key is main's"
run_hook "$P" || { cat "$out"; fail "owner-persona run failed"; }
no_key_leak "$P" "owner-persona run"
assert_eq "$(counter "$P" apiKey.create)" 2 "keys minted for engineering and coding_agent only"
assert_eq "$(counter "$P" apiKey.replaced)" 0 "no existing key replaced"
assert_eq "$(whoami_tk "$P")" main "tenant key still valid after the run"
assert_eq "$(secret_values "$P" ${PFX}MAIN_API_KEY)" "$TK" "main's secret holds the tenant key"
assert_eq "$(counter "$P" sm.access)" 1 "tenant key read once"
grep -q 'persona main: user main owns the tenant key int--planka--alpha--API_KEY; not minted' "$out" || { cat "$out"; fail "shared key not reported"; }
grep -q '1 tenant key(s) shared' "$out" || fail "summary does not count the shared key"
run_hook "$P" || { cat "$out"; fail "second owner-persona run failed"; }
assert_eq "$(counter "$P" apiKey.create)" 2 "second run mints nothing"
assert_eq "$(counter "$P" sm.access)" 1 "steady state does not read the tenant key"
run_hook "$P" IDENTITIES_ROTATE=true || { cat "$out"; fail "rotate run failed"; }
no_key_leak "$P" "rotate run"
assert_eq "$(counter "$P" apiKey.create)" 4 "rotate re-mints engineering and coding_agent only"
assert_eq "$(whoami_tk "$P")" main "tenant key still valid after rotate"
assert_eq "$(secret_values "$P" ${PFX}MAIN_API_KEY | sort -u)" "$TK" "rotate copies the tenant key again, never a minted key"
stop_fake

# B. same for coding-agent (username coding_agent), the persona every tenant has.
start_fake FAKE_SECRETS="$SECRETS" FAKE_USERS=coding_agent:coding_agent@boards.example.com:boardUser \
  FAKE_API_KEYS="coding_agent:$TK" FAKE_SECRET_VALUES="${PFX}API_KEY:$TK"
run_hook "$P" || { cat "$out"; fail "coding_agent-owner run failed"; }
no_key_leak "$P" "coding_agent-owner run"
assert_eq "$(counter "$P" apiKey.create)" 2 "keys minted for main and engineering only"
assert_eq "$(whoami_tk "$P")" coding_agent "tenant key still valid"
assert_eq "$(secret_values "$P" ${PFX}CODING_AGENT_API_KEY)" "$TK" "coding-agent's secret holds the tenant key"
stop_fake

# C. tenant key owned by a non-persona user: normal minting for every persona, tenant key untouched.
start_fake FAKE_SECRETS="$SECRETS" FAKE_USERS=ops:ops@people.example.com:admin \
  FAKE_API_KEYS="ops:$TK" FAKE_SECRET_VALUES="${PFX}API_KEY:$TK"
run_hook "$P" || { cat "$out"; fail "non-persona-owner run failed"; }
no_key_leak "$P" "non-persona-owner run"
assert_eq "$(counter "$P" apiKey.create)" 3 "every persona minted"
assert_eq "$(whoami_tk "$P")" ops "tenant key still valid"
for s in MAIN ENGINEERING CODING_AGENT; do
  v=$(secret_values "$P" "${PFX}${s}_API_KEY"); [ -n "$v" ] && [ "$v" != "$TK" ] || fail "$s holds a minted key, not the tenant key"
done
stop_fake

# D. tenant key unreadable (403, grant not applied yet): owner unknown, so nothing is minted for anyone;
#    users are still created, the hook exits 0 and warns per persona. The tenant key stays valid.
start_fake FAKE_SECRETS="$SECRETS" FAKE_USERS=main:main@boards.example.com:boardUser \
  FAKE_API_KEYS="main:$TK" FAKE_SECRET_VALUES="${PFX}API_KEY:$TK" FAKE_SM_DENY="${PFX}API_KEY"
run_hook "$P" || { cat "$out"; fail "unreadable tenant key must not fail the hook"; }
no_key_leak "$P" "unreadable run"
assert_eq "$(counter "$P" apiKey.create)" 0 "no mint while the owner is unknown"
assert_eq "$(counter "$P" sm.addVersion)" 0 "no secret written while the owner is unknown"
assert_eq "$(counter "$P" users.create)" 2 "users are still created"
assert_eq "$(whoami_tk "$P")" main "tenant key still valid"
grep -q 'WARNING tenant key int--planka--alpha--API_KEY: permission denied' "$out" || { cat "$out"; fail "403 not reported"; }
assert_eq "$(grep -c 'WARNING persona .*key NOT minted' "$out")" 3 "one warning per held persona"
grep -q '3 mint(s) held' "$out" || fail "summary does not count held mints"
stop_fake

# E. tenant key present but rejected by Planka (401): nothing to protect, normal minting, warned.
start_fake FAKE_SECRETS="$SECRETS" FAKE_SECRET_VALUES="${PFX}API_KEY:$TK"
run_hook "$P" || { cat "$out"; fail "invalid tenant key run failed"; }
no_key_leak "$P" "invalid tenant key run"
assert_eq "$(counter "$P" apiKey.create)" 3 "every persona minted"
grep -q 'WARNING tenant key int--planka--alpha--API_KEY is not a valid Planka key' "$out" || { cat "$out"; fail "401 not reported"; }
stop_fake

# F. no tenant key container (spokes without the legacy key): normal minting, logged once.
start_fake FAKE_SECRETS="$SECRETS"
run_hook "$P" || { cat "$out"; fail "no tenant key run failed"; }
assert_eq "$(counter "$P" apiKey.create)" 3 "every persona minted"
grep -q 'tenant key int--planka--alpha--API_KEY absent' "$out" || { cat "$out"; fail "absent tenant key not reported"; }
stop_fake

# G. regression guard for the fake itself: a mint replaces the user's previous key (Planka 2.1.1).
start_fake FAKE_USERS=main:main@boards.example.com:boardUser FAKE_API_KEYS="main:$TK"
auth="Authorization: Bearer FAKE-ACCESS-TOKEN"  # the fake's admin token; a variable keeps gitleaks curl-auth-header quiet
mid=$(state "$P" | jq -r '.users[] | select(.username=="main") | .id')
curl -fsS -o /dev/null -X POST -H "$auth" -H 'Content-Type: application/json' -d '{}' "http://127.0.0.1:$P/api/users/$mid/api-key"
assert_eq "$(whoami_tk "$P")" 401 "a mint replaces the previous key"
stop_fake
pass
