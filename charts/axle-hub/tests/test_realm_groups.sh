#!/usr/bin/env bash
# Tenant realm Pulse groups: the rendered config lists pulse-admins / pulse-viewers for every tenant realm plus
# any groupMembers keys, and ensure_group_members (run against a stub admin API) creates the groups, adds users
# found by exact e-mail, and creates an address that has no user yet so the first sign-in can link it.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
render \
  --set 'keycloak.realmBootstrap.tenantRealms[0].slug=alpha' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].groupMembers.pulse-admins[0]=owner@alpha.example' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].groupMembers.pulse-admins[1]=new@alpha.example' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].groupMembers.finance[0]=owner@alpha.example' \
  --set 'keycloak.realmBootstrap.tenantRealms[1]=client-beta' > "$work/render.yaml"
python3 - "$work/render.yaml" "$work" <<'PY'
import json, sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "ConfigMap":
        data = d.get("data", {})
        if "bootstrap.sh" in data: open(f"{sys.argv[2]}/bootstrap.sh", "w").write(data["bootstrap.sh"])
        if "realms.json" in data: open(f"{sys.argv[2]}/realms.json", "w").write(data["realms.json"])
PY
[ -s "$work/realms.json" ] || fail "realms.json not rendered"
got=$(jq -c '[.tenantRealms[] | {name, groups}]' "$work/realms.json")
[ "$got" = '[{"name":"client-alpha","groups":["pulse-admins","pulse-viewers","spoke-admins","spoke-users","finance"]},{"name":"client-beta","groups":["pulse-admins","pulse-viewers","spoke-admins","spoke-users"]}]' ] \
  || fail "tenant realm groups: $got"
grep -q 'oidc-hardcoded-claim-mapper' "$work/bootstrap.sh" || fail "spoke claim mapper missing from bootstrap.sh"
grep -q 'ensure_spoke_claim' "$work/bootstrap.sh" || fail "ensure_spoke_claim missing from bootstrap.sh"
for fn in ensure_group ensure_group_members; do
  sed -n "/^$fn() {\$/,/^}\$/p" "$work/bootstrap.sh" >> "$work/fns.sh"
  grep -q "^$fn() {\$" "$work/fns.sh" || fail "$fn not found in bootstrap.sh"
done
: > "$work/calls"
(
  WORK="$work/api"; mkdir -p "$WORK"
  # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
  log() { :; }
  # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
  fail() { echo "ensure_group_members: $*" >&2; exit 1; }
  # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
  expect() { [[ "$1" =~ ^($2)$ ]] || fail "$3: HTTP $1"; }
  # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
  api() {
    printf '%s %s\n' "$1" "$2" >> "$work/calls"
    case "$1 $2" in
      "GET /realms/alpha/groups?search=pulse-admins&exact=true") echo '[{"id":"g-admins","name":"pulse-admins"}]' > "$WORK/out"; echo 200 ;;
      "GET /realms/alpha/groups?search=finance&exact=true") if grep -q '^POST /realms/alpha/groups$' "$work/calls"; then echo '[{"id":"g-fin","name":"finance"}]'; else echo '[]'; fi > "$WORK/out"; echo 200 ;;
      "GET /realms/alpha/users?email=owner%40alpha.example&exact=true") echo '[{"id":"u-owner"}]' > "$WORK/out"; echo 200 ;;
      "GET /realms/alpha/users?email=new%40alpha.example&exact=true") if grep -q '^POST /realms/alpha/users$' "$work/calls"; then echo '[{"id":"u-new"}]'; else echo '[]'; fi > "$WORK/out"; echo 200 ;;
      POST*) echo 201 ;;
      PUT*) echo 204 ;;
      *) echo "unexpected $1 $2" >&2; echo 500 ;;
    esac
  }
  # shellcheck disable=SC1091
  source "$work/fns.sh"
  ensure_group_members alpha "$(jq -c '.tenantRealms[0].groupMembers' "$work/realms.json")"
) || fail "ensure_group_members failed"
grep -qx 'POST /realms/alpha/groups' "$work/calls" || fail "finance group not created"
grep -qx 'PUT /realms/alpha/users/u-owner/groups/g-admins' "$work/calls" || fail "owner not added to pulse-admins"
grep -qx 'PUT /realms/alpha/users/u-owner/groups/g-fin' "$work/calls" || fail "owner not added to finance"
grep -qx 'POST /realms/alpha/users' "$work/calls" || fail "missing admin was not created"
grep -qx 'PUT /realms/alpha/users/u-new/groups/g-admins' "$work/calls" || fail "new admin not added to pulse-admins"
[ "$(grep -c '^PUT ' "$work/calls")" = 3 ] || fail "unexpected membership writes: $(grep '^PUT' "$work/calls")"
echo "ok realm groups"
