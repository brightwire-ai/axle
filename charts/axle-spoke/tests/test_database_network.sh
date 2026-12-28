#!/usr/bin/env bash
# Provider-neutral database egress (plan unit A5): network.database.{cidrs,ports} feeds the same
# allow-cloudsql-clients rule (label axle.dev/cloudsql-client) as network.cloudSql, key by key, so an Azure spoke
# lists its Flexible Server subnets and a GCP spoke that sets only cloudSql renders exactly as before.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
rule() { python3 - "$1" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
np = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "allow-cloudsql-clients"]
if not np: print("none"); sys.exit()
e = np[0]["spec"]["egress"][0]
assert np[0]["spec"]["podSelector"]["matchLabels"] == {"axle.dev/cloudsql-client": "true"}
print(json.dumps([[b["ipBlock"]["cidr"] for b in e["to"]], [p["port"] for p in e["ports"]]]))
PY
}
render > "$tmp/none.yaml"
assert_eq "$(rule "$tmp/none.yaml")" none "no database CIDRs, no rule"
render --set 'network.cloudSql.cidrs={10.9.8.7/32}' > "$tmp/gcp.yaml"
assert_eq "$(rule "$tmp/gcp.yaml")" '[["10.9.8.7/32"], [5432, 3307]]' "cloudSql alone (gcp fleets)"
render --set 'network.database.cidrs={10.40.16.0/24,10.40.17.0/24}' --set 'network.database.ports={5432,3306}' > "$tmp/azure.yaml"
assert_eq "$(rule "$tmp/azure.yaml")" '[["10.40.16.0/24", "10.40.17.0/24"], [5432, 3306]]' "network.database (azure subnets)"
render --set 'network.cloudSql.cidrs={10.9.8.7/32}' --set 'network.database.cidrs={10.40.16.0/24}' > "$tmp/both.yaml"
assert_eq "$(rule "$tmp/both.yaml")" '[["10.40.16.0/24"], [5432, 3307]]' "database.cidrs wins, ports fall back to cloudSql"
if render --set 'network.database.cidrs={psql.example.com}' >/dev/null 2>&1; then fail "schema must reject a non-CIDR"; fi
pass
