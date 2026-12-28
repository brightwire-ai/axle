#!/usr/bin/env bash
# Per-seat Planka identity for runtime specialists (runtime-specialists D13, website plan U13):
#   off: no seat key, no provisioner key, no Control API env or mount (existing renders unchanged);
#   on:  mcp-planka mounts int--planka--<slug>--SEAT_<ID>_API_KEY for listed seats only; the provisioner key
#        int--planka--<slug>--SEAT_ADMIN_API_KEY reaches the Control API only (never mcp-planka) and only for
#        listed tenants; half configurations and colliding or pack ids fail the render.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
IMG=registry.example.com/axle/mcp@sha256:0000000000000000000000000000000000000000000000000000000000000000
CAPI=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
base=(
  --set governedGateway.enabled=true
  --set 'governedGateway.tenants.acme.servers[0]=planka' --set 'governedGateway.tenants.acme.personas[0]=main'
  --set 'governedGateway.tenants.beta.servers[0]=planka'
  --set mcp.servers.planka.enabled=true --set mcp.servers.planka.image="$IMG"
  --set 'mcp.servers.planka.tenants[0]=acme' --set 'mcp.servers.planka.tenants[1]=beta'
  --set 'mcp.servers.planka.env.PLANKA_URL_TEMPLATE=http://planka.spoke-{slug}.svc.cluster.local:1337/api'
  --set controlApi.enabled=true --set controlApi.image="$CAPI" --set controlApi.db.host=10.0.0.5
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com
  --set 'controlApi.tenants[0].slug=acme' --set 'controlApi.tenants[0].profile=lite'
  --set controlApi.tenantJwt.enabled=true
  --set 'controlApi.network.apiServerCidrs[0]=172.16.0.0/28'
)

render "${base[@]}" > "$out"
assert_not_grep 'SEAT_' "$out" "off: no seat or provisioner key anywhere"
assert_not_grep 'SPECIALIST_PLANKA_SEAT' "$out" "off: no Control API seat env"
assert_not_grep 'planka-seat-admin' "$out" "off: no provisioner mount"
python3 - "$out" <<'PY' || fail "off: Control API egress unchanged"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
np = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"].endswith("egress-control-api-apiserver")][0]
assert not any(p.get("namespaceSelector", {}).get("matchExpressions", [{}])[0].get("operator") == "In" for r in np["spec"]["egress"] for p in r["to"])
assert not any("podSelector" in p and p["podSelector"]["matchLabels"].get("app.kubernetes.io/name") == "governed-gateway" for r in np["spec"]["egress"] for p in r["to"])
PY

render "${base[@]}" \
  --set controlApi.specialistPlankaSeats.enabled=true \
  --set 'controlApi.specialistPlankaSeats.tenants[0]=acme' \
  --set controlApi.specialistPlankaSeats.emailDomain=seats.example.test \
  --set-json 'mcp.servers.planka.specialistSeats={"acme":["marketing","web-site"]}' > "$out"
python3 - "$out" <<'PY' || fail "seat keys and provisioner key routing"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
es = {d["metadata"]["name"]: d for d in docs if d["kind"] == "ExternalSecret"}
remote = {d["spec"]["data"][0]["secretKey"]: d["spec"]["data"][0]["remoteRef"]["key"] for n, d in es.items() if n.startswith("mcp-planka-cred-")}
assert remote["acme__SEAT_MARKETING_API_KEY"] == "int--planka--acme--SEAT_MARKETING_API_KEY", remote
assert remote["acme__SEAT_WEB_SITE_API_KEY"] == "int--planka--acme--SEAT_WEB_SITE_API_KEY", remote
assert not any(k.startswith("beta__SEAT") for k in remote), "only the listed tenant's seats"
assert not any("SEAT_ADMIN" in k for k in remote), "mcp-planka never gets the provisioner key"
admin = es["control-api-planka-seat-admin-acme"]
assert admin["spec"]["data"][0] == {"secretKey": "acme__SEAT_ADMIN_API_KEY", "remoteRef": {"key": "int--planka--acme--SEAT_ADMIN_API_KEY"}}, admin["spec"]["data"]
assert admin["spec"]["target"]["deletionPolicy"] == "Delete"
assert "control-api-planka-seat-admin-beta" not in es, "a tenant not listed gets no provisioner key"
deps = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Deployment"}
mcp = deps["mcp-planka"]["spec"]["template"]["spec"]
mounted = [s["secret"]["name"] for v in mcp["volumes"] if v.get("projected") for s in v["projected"]["sources"] if "secret" in s]
assert "mcp-planka-cred-acme-seat-marketing-api-key" in mounted
assert not any("seat-admin" in m for m in mounted), "provisioner key not in mcp-planka"
capi = deps["control-api"]["spec"]["template"]["spec"]
env = {e["name"]: e.get("value") for e in capi["containers"][0]["env"]}
assert env["SPECIALIST_PLANKA_SEATS"] == "on"
assert env["SPECIALIST_PLANKA_SEAT_SEATING_PERSONA"] == "main", "seating uses the main persona key, not a shared tenant key"
assert env["SPECIALIST_PLANKA_SEAT_TENANTS"] == "acme"
assert env["SPECIALIST_PLANKA_SEAT_EMAIL_DOMAIN"] == "seats.example.test"
assert env["SPECIALIST_PLANKA_SEAT_ADMIN_DIR"] == "/var/run/axle/planka-seat-admin"
assert env["SPECIALIST_PLANKA_SEAT_URL_TEMPLATE"] == "http://planka.spoke-{slug}.svc.cluster.local:1337/api"
vol = [v for v in capi["volumes"] if v["name"] == "planka-seat-admin"][0]
assert [s["secret"] for s in vol["projected"]["sources"]] == [{"name": "control-api-planka-seat-admin-acme", "optional": True}]
m = [x for x in capi["containers"][0]["volumeMounts"] if x["name"] == "planka-seat-admin"][0]
assert m["readOnly"] is True and m["mountPath"] == "/var/run/axle/planka-seat-admin"
assert not any("seat-admin" in s.get("secret", {}).get("name", "") for v in capi["volumes"] if v.get("projected") and v["name"] != "planka-seat-admin" for s in v["projected"]["sources"])
np = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"].endswith("egress-control-api-apiserver")][0]
planka = [r for r in np["spec"]["egress"] for p in r["to"] if p.get("namespaceSelector", {}).get("matchExpressions", [{}])[0].get("operator") == "In"]
assert len(planka) == 1 and planka[0]["to"][0]["namespaceSelector"]["matchExpressions"][0] == {"key": "axle.dev/tenant", "operator": "In", "values": ["acme"]}, planka
assert [p["port"] for p in planka[0]["ports"]] == [1337]
assert any("podSelector" in p and "governed-gateway" in str(p["podSelector"]) for r in np["spec"]["egress"] for p in r["to"]), "seating goes through the governed gateway"
print("seat keys to mcp-planka, provisioner key to the Control API only, egress to the listed tenants' Planka only")
PY

expect_fail() { # message, extra args...
  local msg=$1; shift
  if render "${base[@]}" "$@" > "$out" 2>&1; then fail "render should fail: $msg"; fi
  grep -q "$msg" "$out" || { cat "$out" >&2; fail "expected '$msg'"; }
}
on=(--set controlApi.specialistPlankaSeats.enabled=true --set 'controlApi.specialistPlankaSeats.tenants[0]=acme' --set controlApi.specialistPlankaSeats.emailDomain=seats.example.test)
expect_fail "needs controlApi.tenantJwt.enabled" "${on[@]}" --set controlApi.tenantJwt.enabled=false
expect_fail "emailDomain must be a domain" --set controlApi.specialistPlankaSeats.enabled=true --set 'controlApi.specialistPlankaSeats.tenants[0]=acme'
expect_fail "is not in mcp.servers.planka.tenants" "${on[@]}" --set 'controlApi.specialistPlankaSeats.tenants[1]=gamma'
expect_fail "is a pack persona" --set-json 'mcp.servers.planka.specialistSeats={"acme":["main"]}'
expect_fail "shares the key slot" --set-json 'mcp.servers.planka.specialistSeats={"acme":["web-site","web--site"]}'
expect_fail "provisioner key" --set-json 'mcp.servers.planka.specialistSeats={"acme":["admin"]}'
expect_fail "only mcp-planka holds seat keys" --set mcp.servers.outlook.enabled=true --set mcp.servers.outlook.image=$IMG \
  --set 'mcp.servers.outlook.tenants[0]=acme' --set-json 'mcp.servers.outlook.specialistSeats={"acme":["marketing"]}'
pass
