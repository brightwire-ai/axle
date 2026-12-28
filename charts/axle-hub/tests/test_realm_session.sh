#!/usr/bin/env bash
# Hub SSO session timeouts reach realms.json and the realm PUT. Tenant realms
# omit them unless that entry sets the keys. Bounds hold with schema validation
# skipped. realm_settings merges only the three timeout fields.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

render > "$work/default.yaml"
python3 - "$work/default.yaml" "$work" <<'PY'
import sys, yaml, json
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d.get("kind") == "ConfigMap" and "realms.json" in d.get("data", {}):
        open(sys.argv[2] + "/realms.json", "w").write(d["data"]["realms.json"])
        open(sys.argv[2] + "/bootstrap.sh", "w").write(d["data"]["bootstrap.sh"])
        break
else:
    raise SystemExit("realms.json not found")
PY

assert_eq "$(jq -c '.hubRealm | {accessTokenLifespan, ssoSessionIdleTimeout, ssoSessionMaxLifespan}' "$work/realms.json")" \
  '{"accessTokenLifespan":300,"ssoSessionIdleTimeout":43200,"ssoSessionMaxLifespan":86400}' \
  "hub realm default SSO timeouts"
grep -qE 'checksum/realm-bootstrap: "?[0-9a-f]{64}"?' "$work/default.yaml" || fail "Job carries checksum/realm-bootstrap"
grep -q 'realm_session ' "$work/bootstrap.sh" || fail "bootstrap calls realm_session"
grep -q 'ssoSessionIdleTimeout' "$work/bootstrap.sh" || fail "bootstrap script names ssoSessionIdleTimeout"

# A string tenant and an object tenant without the keys must not carry them.
# An object tenant that sets them keeps its own, shorter, values. The hub
# defaults stay 12h/24h/300 beside that override.
cat > "$work/tenants.yaml" <<'YAML'
keycloak:
  realmBootstrap:
    tenantRealms:
      - plain
      - slug: alpha
      - slug: beta
        ssoSessionIdleTimeout: 1800
        ssoSessionMaxLifespan: 36000
        accessTokenLifespan: 300
YAML
render -f "$work/tenants.yaml" > "$work/tenants-render.yaml"
python3 - "$work/tenants-render.yaml" <<'PY' || fail "tenant session fields"
import sys, yaml, json
cm = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "ConfigMap" and "realms.json" in d.get("data", {}))
realms = json.loads(cm["data"]["realms.json"])
hub = realms["hubRealm"]
assert hub["ssoSessionIdleTimeout"] == 43200 and hub["ssoSessionMaxLifespan"] == 86400 and hub["accessTokenLifespan"] == 300, hub
by = {r.get("slug", r["name"]): r for r in realms["tenantRealms"]}
for key in ("ssoSessionIdleTimeout", "ssoSessionMaxLifespan", "accessTokenLifespan"):
    assert key not in by["plain"], by["plain"]
    assert key not in by["alpha"], by["alpha"]
assert by["beta"]["ssoSessionIdleTimeout"] == 1800, by["beta"]
assert by["beta"]["ssoSessionMaxLifespan"] == 36000 and by["beta"]["accessTokenLifespan"] == 300, by["beta"]
print("tenant realms omit SSO timeouts unless set")
PY

# The checksum moves when the hub idle timeout changes, so Argo sees a new Job.
c1=$(grep -oE 'checksum/realm-bootstrap: [0-9a-f]{64}' "$work/default.yaml")
render --set keycloak.realmBootstrap.hubRealm.ssoSessionIdleTimeout=7200 \
  --set keycloak.realmBootstrap.hubRealm.ssoSessionMaxLifespan=86400 > "$work/idle.yaml"
c2=$(grep -oE 'checksum/realm-bootstrap: [0-9a-f]{64}' "$work/idle.yaml")
[ -n "$c1" ] && [ "$c1" != "$c2" ] || fail "checksum/realm-bootstrap did not change with the idle timeout"
assert_eq "$(python3 - "$work/idle.yaml" <<'PY'
import sys, yaml, json
cm = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "ConfigMap" and "realms.json" in d.get("data", {}))
print(json.loads(cm["data"]["realms.json"])["hubRealm"]["ssoSessionIdleTimeout"])
PY
)" 7200 "overridden hub idle timeout"

# Bounds: schema and the template (schema skipped) both refuse.
for skip in "" --skip-schema-validation; do
  err=$(render $skip --set keycloak.realmBootstrap.hubRealm.accessTokenLifespan=901 2>&1 >/dev/null || true)
  [ -n "$err" ] || fail "accessTokenLifespan 901 must fail ($skip)"
  grep -q 'accessTokenLifespan' <<<"$err" || fail "the accessTokenLifespan error names the field ($skip)"
  err=$(render $skip --set keycloak.realmBootstrap.hubRealm.ssoSessionMaxLifespan=400 \
    --set keycloak.realmBootstrap.hubRealm.ssoSessionIdleTimeout=43200 2>&1 >/dev/null || true)
  [ -n "$err" ] || fail "max lifespan below idle must fail ($skip)"
  grep -q 'ssoSessionMaxLifespan' <<<"$err" || fail "the max-below-idle error names ssoSessionMaxLifespan ($skip)"
  err=$(render $skip --set 'keycloak.realmBootstrap.tenantRealms[0].slug=alpha' \
    --set 'keycloak.realmBootstrap.tenantRealms[0].ssoSessionIdleTimeout=60' 2>&1 >/dev/null || true)
  [ -n "$err" ] || fail "tenant idle below 300 must fail ($skip)"
  grep -q 'ssoSessionIdleTimeout' <<<"$err" || fail "the tenant idle error names ssoSessionIdleTimeout ($skip)"
done

# realm_settings merges the three fields and drops anything else. Mail still
# attaches smtpServer. An empty session leaves Keycloak's timeouts untouched.
sed -n '/^realm_session() {$/,/^}$/p' "$work/bootstrap.sh" > "$work/fns.sh"
sed -n '/^realm_settings() {$/,/^}$/p' "$work/bootstrap.sh" >> "$work/fns.sh"
# shellcheck disable=SC1091
source "$work/fns.sh"
CFG="$work/cfg.json"
printf '%s\n' '{"mail":{"enabled":false}}' > "$CFG"
session=$(realm_session "$(jq -c .hubRealm "$work/realms.json")")
assert_eq "$(jq -cS . <<<"$session")" \
  '{"accessTokenLifespan":300,"ssoSessionIdleTimeout":43200,"ssoSessionMaxLifespan":86400}' \
  "realm_session from hubRealm"
body=$(realm_settings "" "$session")
assert_eq "$(jq -c '{enabled, registrationAllowed, accessTokenLifespan, ssoSessionIdleTimeout, ssoSessionMaxLifespan}' <<<"$body")" \
  '{"enabled":true,"registrationAllowed":false,"accessTokenLifespan":300,"ssoSessionIdleTimeout":43200,"ssoSessionMaxLifespan":86400}' \
  "realm PUT carries the hub timeouts"
body=$(realm_settings "" '{"ssoSessionIdleTimeout":43200,"password":"nope"}')
assert_eq "$(jq -c 'has("password"), has("ssoSessionIdleTimeout"), .ssoSessionIdleTimeout' <<<"$body" | paste -sd' ')" \
  'false true 43200' "realm_settings drops keys other than the three timeouts"
body=$(realm_settings "" '{}')
assert_eq "$(jq -c '[has("ssoSessionIdleTimeout"), has("ssoSessionMaxLifespan"), has("accessTokenLifespan")]' <<<"$body")" \
  '[false,false,false]' "empty session does not send timeout fields"
assert_eq "$(realm_session '{"name":"client-alpha","smtpFrom":""}')" '{}' "tenant without keys yields an empty session"
printf '%s\n' '{"mail":{"enabled":true,"fromDisplayName":"Example","starttls":"true","ssl":"false","resetPasswordAllowed":true,"verifyEmail":false}}' > "$CFG"
export SMTP_HOST=smtp.example.test SMTP_PORT=587 SMTP_USERNAME=user SMTP_PASSWORD=secret SMTP_FROM=noreply@example.test
body=$(realm_settings "books@example.test" "$session")
assert_eq "$(jq -c '{from: .smtpServer.from, idle: .ssoSessionIdleTimeout, access: .accessTokenLifespan, reset: .resetPasswordAllowed}' <<<"$body")" \
  '{"from":"books@example.test","idle":43200,"access":300,"reset":true}' \
  "mail and session timeouts share one realm PUT"
unset SMTP_HOST SMTP_PORT SMTP_USERNAME SMTP_PASSWORD SMTP_FROM

pass
