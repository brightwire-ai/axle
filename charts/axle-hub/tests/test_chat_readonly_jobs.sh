#!/usr/bin/env bash
# chat.network.databaseReadonlyJobs: off by default. On, one NetworkPolicy
# selects only the configured pod labels and allows the same chat-database
# CIDRs and port as axle-egress-mattermost-database. DNS stays the
# namespace-wide axle-egress-dns policy (podSelector {}); this policy does
# not open port 53.
source "$(dirname "$0")/lib.sh"
skip_without_helm

CHAT=(--set chat.enabled=true --set chat.database.host=10.0.0.5
  --set 'chat.network.edgeCidrs[0]=203.0.113.0/24'
  --set 'chat.network.keycloakCidrs[0]=198.51.100.7/32')

off=$(mktemp)
off_explicit=$(mktemp)
off_labels=$(mktemp)
chat_off=$(mktemp)
chat_off_flag=$(mktemp)
render "${CHAT[@]}" > "$off"
render "${CHAT[@]}" --set chat.network.databaseReadonlyJobs.enabled=false > "$off_explicit"
render "${CHAT[@]}" --set chat.network.databaseReadonlyJobs.enabled=false \
  --set chat.network.databaseReadonlyJobs.podLabels.app=other-job > "$off_labels"
render > "$chat_off"
render --set chat.network.databaseReadonlyJobs.enabled=true > "$chat_off_flag"
cmp -s "$off" "$off_explicit" || fail "enabled false is not byte-identical to the default chat render"
cmp -s "$off" "$off_labels" || fail "setting podLabels while disabled changed the render"
cmp -s "$chat_off" "$chat_off_flag" || fail "the flag changed the render while chat.enabled is false"
assert_not_grep 'database-readonly-jobs' "$off" "disabled render"
assert_eq "$(count_kind NetworkPolicy < "$off")" 6 "keycloak ingress + chat default-deny, dns, database, keycloak, ingress"

on=$(mktemp)
render "${CHAT[@]}" --set chat.network.databaseReadonlyJobs.enabled=true > "$on"
assert_eq "$(count_kind NetworkPolicy < "$on")" 7 "readonly-jobs policy added"

python3 - "$on" <<'PY' || fail "default readonly-jobs policy"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
db = by[("NetworkPolicy", "axle-egress-mattermost-database")]
ro = by[("NetworkPolicy", "axle-egress-mattermost-database-readonly-jobs")]
dns = by[("NetworkPolicy", "axle-egress-dns")]
assert ro["metadata"]["namespace"] == "hub"
assert ro["spec"]["policyTypes"] == ["Egress"]
assert ro["spec"]["podSelector"] == {"matchLabels": {"app": "ca0-psql"}}
assert db["spec"]["podSelector"] == {"matchLabels": {"app.kubernetes.io/name": "mattermost"}}
assert ro["spec"]["podSelector"] != db["spec"]["podSelector"]
assert ro["spec"]["egress"] == db["spec"]["egress"]
assert ro["spec"]["egress"] == [{
    "to": [{"ipBlock": {"cidr": "10.0.0.5/32"}}],
    "ports": [{"port": 5432, "protocol": "TCP"}],
}]
assert dns["spec"]["podSelector"] == {}
dns_ports = {p["port"] for rule in dns["spec"]["egress"] for p in rule["ports"]}
assert dns_ports == {53}
ro_ports = {p["port"] for rule in ro["spec"]["egress"] for p in rule["ports"]}
assert 53 not in ro_ports
assert "Ingress" not in ro["spec"]["policyTypes"]
print("readonly-jobs: app=ca0-psql, same database egress, DNS stays namespace-wide")
PY

# Explicit CIDRs and a non-default label. The readonly policy must copy the
# database policy's egress and must not gain the hook metadata or API allows.
custom=$(mktemp)
render "${CHAT[@]}" \
  --set chat.database.host=db.example.test \
  --set 'chat.database.cidrs[0]=10.117.0.0/20' \
  --set 'chat.database.cidrs[1]=10.20.0.8/32' \
  --set chat.database.port=5433 \
  --set chat.network.databaseReadonlyJobs.enabled=true \
  --set chat.network.databaseReadonlyJobs.podLabels.app=measure-psql \
  --set chat.network.databaseReadonlyJobs.podLabels.role=readonly \
  --set chat.hooks.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set chat.hooks.serviceAccountName=gateway \
  --set chat.restore.fromObject=gs://example-bucket/legacy/x/mattermost.sql.gz \
  > "$custom"

python3 - "$custom" <<'PY' || fail "custom readonly-jobs policy"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
db = by[("NetworkPolicy", "axle-egress-mattermost-database")]
ro = by[("NetworkPolicy", "axle-egress-mattermost-database-readonly-jobs")]
hooks = by[("NetworkPolicy", "axle-egress-mattermost-hooks")]
assert ro["spec"]["podSelector"]["matchLabels"] == {"app": "measure-psql", "role": "readonly"}
assert "app.kubernetes.io/name" not in ro["spec"]["podSelector"]["matchLabels"]
assert ro["spec"]["egress"] == db["spec"]["egress"]
want = {
    "to": [
        {"ipBlock": {"cidr": "10.117.0.0/20"}},
        {"ipBlock": {"cidr": "10.20.0.8/32"}},
    ],
    "ports": [{"port": 5433, "protocol": "TCP"}],
}
assert ro["spec"]["egress"] == [want]
assert hooks["spec"]["podSelector"]["matchLabels"] == {"axle.dev/component": "chat-hook"}
assert len(hooks["spec"]["egress"]) > 1
assert ro["spec"]["egress"] != hooks["spec"]["egress"]
print("readonly-jobs: custom labels and chat.database.cidrs, no hook egress")
PY

# chat.network.enabled false renders no chat policies, including this one.
net_off=$(mktemp)
render "${CHAT[@]}" --set chat.network.enabled=false \
  --set chat.network.databaseReadonlyJobs.enabled=true > "$net_off"
assert_not_grep 'database-readonly-jobs' "$net_off" "network disabled"
assert_not_grep 'name: axle-egress-dns' "$net_off" "network disabled drops the dns allow too"

# An empty selector would match every pod. A blank label value fails the schema.
# Helm drops an explicit null before schema validation and overrides the chart
# default, so the template refuses that shape itself.
if render "${CHAT[@]}" --set chat.network.databaseReadonlyJobs.enabled=true \
  --set chat.network.databaseReadonlyJobs.podLabels.app= >/dev/null 2>"$off.err"; then
  fail "empty label value must not render"
fi
grep -q 'podLabels/app' "$off.err" || fail "empty label value must fail schema: $(cat "$off.err")"
nil=$(mktemp)
cat > "$nil" <<'YAML'
chat:
  network:
    databaseReadonlyJobs:
      enabled: true
      podLabels: null
YAML
if render "${CHAT[@]}" -f "$nil" >/dev/null 2>"$nil.err"; then
  fail "null podLabels must not render"
fi
grep -q 'databaseReadonlyJobs.podLabels must name at least one label' "$nil.err" \
  || fail "template error must name the selector: $(cat "$nil.err")"

if [ -n "${KUBECONFORM}" ]; then
  kubeconform_validate -strict -ignore-missing-schemas -kubernetes-version 1.31.0 "$on" || fail "kubeconform"
  kubeconform_validate -strict -ignore-missing-schemas -kubernetes-version 1.31.0 "$custom" || fail "kubeconform custom labels"
fi

pass
