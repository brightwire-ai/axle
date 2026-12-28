#!/usr/bin/env bash
# Edge flavours (plan unit A4, templates/_edge.tpl) on the hub's edge objects: chat (route, health check,
# backend timeout), Keycloak health check, mcp-axle and mail inbound routes. gke: today's GKE objects and
# sectionName https everywhere. agc/ngf: chat (namespace hub) names no sectionName; mcp-axle and mail inbound,
# in the Gateway's own namespace, keep https (the *.<domain> listener) so they never bind :80; agc renders the
# AGC HealthCheckPolicy and a RoutePolicy, ngf no health check and a ProxySettingsPolicy.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

cmp -s "${CHART_DIR}/templates/_edge.tpl" "${CHART_DIR}/../axle-spoke/templates/_edge.tpl" \
  || fail "templates/_edge.tpl differs from charts/axle-spoke/templates/_edge.tpl"

D=sha256:1111111111111111111111111111111111111111111111111111111111111111
FQDN=psql-ax1-platform-0a1b2c3d.postgres.database.azure.com
edge=(--set chat.enabled=true --set chat.restore.fromObject=gs://example-bucket/chat.sql.gz --set chat.hooks.serviceAccountName=gateway
  --set chat.hooks.image=registry.example.com/axle/module-tools@"$D" --set chat.backendPolicy.enabled=true
  --set controlApi.enabled=true --set 'controlApi.tenants[0].slug=alpha' --set controlApi.image=registry.example.com/axle/control-api@"$D"
  --set keycloak.hostname=auth.example.test
  --set mcpAxle.enabled=true --set mcpAxle.image=registry.example.com/axle/mcp-axle@"$D" --set mcpAxle.hostname=mcp.example.test
  --set mail.inbound.enabled=true --set mail.inbound.image=registry.example.com/axle/mail-inbound@"$D" --set 'mail.inbound.tenants[0]=alpha')
gcp=(--set chat.database.host=10.0.0.5 --set controlApi.db.host=10.0.0.5
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com)
azure=(--set cloud.provider=azure --set cloud.azure.platformVaultUrl=https://kv-ax1-platform.vault.azure.net
  --set cloud.azure.tenantId=00000000-0000-0000-0000-000000000000 --set cloud.azure.keyVaultPrefix=ax1
  --set cloud.azure.externalSecretsClientId=22222222-2222-2222-2222-222222222222 --set cloud.azure.controlApiClientId=33333333-3333-3333-3333-333333333333
  --set cloud.azure.clientIds.llmProxy=44444444-4444-4444-4444-444444444444 --set cloud.azure.clientIds.mailInbound=55555555-5555-5555-5555-555555555555
  --set chat.database.host="$FQDN" --set 'chat.database.cidrs={10.40.16.0/24}' --set controlApi.db.host="$FQDN"
  --set-string 'chat.database.sslCa=-----BEGIN CERTIFICATE-----' --set-string 'controlApi.db.sslCa=-----BEGIN CERTIFICATE-----')

render "${edge[@]}" "${gcp[@]}" > "$tmp/gke.yaml"
render "${edge[@]}" "${azure[@]}" > "$tmp/agc.yaml"
render "${edge[@]}" "${azure[@]}" --set edge.flavor=ngf > "$tmp/ngf.yaml"
assert_not_grep 'alb.networking.azure.io|gateway.nginx.org' "$tmp/gke.yaml" "no azure CRD on gcp"
for f in agc ngf; do assert_not_grep 'networking.gke.io' "$tmp/$f.yaml" "no GKE CRD on $f"; done

python3 - "$tmp/gke.yaml" "$tmp/agc.yaml" "$tmp/ngf.yaml" <<'PY' || fail "flavour renders"
import sys, yaml
for path, flavor in zip(sys.argv[1:], ("gke", "agc", "ngf")):
    docs = [d for d in yaml.safe_load_all(open(path)) if d]
    routes = {d["metadata"]["name"]: d for d in docs if d["kind"] == "HTTPRoute"}
    assert set(routes) == {"mattermost", "mcp-axle", "mail-inbound"}, sorted(routes)  # chat: chat.service.name
    for name, r in routes.items():
        ref = r["spec"]["parentRefs"][0]
        in_edge_ns = r["metadata"]["namespace"] == ref["namespace"] == "platform"
        if flavor == "gke" or in_edge_ns:
            assert ref.get("sectionName") == "https", (flavor, name, ref)
        else:
            assert "sectionName" not in ref, (flavor, name, ref)
    assert routes["mattermost"]["metadata"]["namespace"] == "hub"
    hcps = {d["metadata"]["name"]: d for d in docs if d["kind"] == "HealthCheckPolicy"}
    timeouts = [d for d in docs if d["kind"] in ("GCPBackendPolicy", "RoutePolicy", "ProxySettingsPolicy")]
    assert len(timeouts) == 1, [d["kind"] for d in timeouts]
    t = timeouts[0]
    if flavor == "gke":
        assert set(hcps) == {"mattermost", "keycloak", "mcp-axle"} and all(h["apiVersion"] == "networking.gke.io/v1" for h in hcps.values())
        assert t["kind"] == "GCPBackendPolicy" and t["spec"]["default"]["timeoutSec"] == 3600
    elif flavor == "agc":
        assert set(hcps) == {"mattermost", "keycloak", "mcp-axle"} and all(h["apiVersion"] == "alb.networking.azure.io/v1" for h in hcps.values())
        kc = hcps["keycloak"]["spec"]
        assert kc["default"]["port"] == 9000 and kc["default"]["http"]["path"] == "/health/ready", kc
        assert kc["targetRef"] == {"group": "", "kind": "Service", "name": "keycloak-http", "namespace": "platform"}, kc["targetRef"]
        assert t["kind"] == "RoutePolicy" and t["apiVersion"] == "alb.networking.azure.io/v1"
        assert t["spec"]["targetRef"] == {"group": "gateway.networking.k8s.io", "kind": "HTTPRoute", "name": "mattermost", "namespace": "hub"}, t["spec"]
        assert t["spec"]["default"]["timeouts"]["routeTimeout"] == "3600s"
    else:
        assert hcps == {}, sorted(hcps)
        assert t["kind"] == "ProxySettingsPolicy" and t["apiVersion"] == "gateway.nginx.org/v1alpha1"
        assert t["spec"]["targetRefs"] == [{"group": "gateway.networking.k8s.io", "kind": "HTTPRoute", "name": "mattermost"}]
        assert t["spec"]["timeout"] == {"read": "3600s", "send": "3600s"}
PY
render "${edge[@]}" "${gcp[@]}" --set edge.flavor=ngf >/dev/null 2>&1 && fail "ngf on gcp must not render"

# Site custom domains (azure): the Control API learns the edge customers point their DNS at; nothing on gcp.
site=(--set controlApi.siteEdge.hostname=fe-ax1.fz42.alb.azure.com --set 'controlApi.siteEdge.addresses={20.10.0.1}')
render "${edge[@]}" "${azure[@]}" "${site[@]}" > "$tmp/site.yaml"
assert_grep 'value: "fe-ax1.fz42.alb.azure.com"' "$tmp/site.yaml" "AXLE_EDGE_HOSTNAME on azure"
assert_grep 'name: FLEET_PLATFORM_VALUES_PATH' "$tmp/site.yaml" "platform values path on azure"
render "${edge[@]}" "${gcp[@]}" "${site[@]}" > "$tmp/site-gcp.yaml"
assert_not_grep 'AXLE_EDGE_|FLEET_PLATFORM_VALUES_PATH' "$tmp/site-gcp.yaml" "no edge env on gcp"
pass
