#!/usr/bin/env bash
# Object storage (plan unit A3): on azure every egress rule that carries network.googleApis on gcp carries
# network.azureApis instead (Entra token endpoint + Blob endpoint CIDRs) and the Google range is gone; the hook
# scripts ConfigMap ships axle-objects.sh next to identity-token.sh; restore.fromObject accepts az:// and the
# uninstall retention marker records the az:// backup prefix. The gcp render keeps the Google range.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
ids=(--set tenant.azure.clientId=11111111-1111-1111-1111-111111111111 --set secrets.azure.tenantId=00000000-0000-0000-0000-000000000000)
dbca=(--set-string 'database.sslCa=-----BEGIN CERTIFICATE-----')
azure=(--set cloud.provider=azure "${ids[@]}" "${dbca[@]}" --set 'network.azureApis.cidrs[0]=10.20.4.0/24')

cidr_map() { # $1 rendered file -> "<policy> <cidr>" lines for every egress ipBlock
python3 - "$1" <<'PY'
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if not d or d["kind"] != "NetworkPolicy": continue
    for rule in d["spec"].get("egress") or []:
        for to in rule.get("to") or []:
            if "ipBlock" in to: print(d["metadata"]["name"], to["ipBlock"]["cidr"])
PY
}

render > "$tmp/gcp.yaml"
gcp_policies=$(cidr_map "$tmp/gcp.yaml" | awk '$2 == "199.36.153.4/30" {print $1}' | sort -u)
[ -n "$gcp_policies" ] || fail "gcp: no egress rule carries network.googleApis"
render "${azure[@]}" > "$tmp/azure.yaml"
az=$(cidr_map "$tmp/azure.yaml")
! grep -q ' 199\.36\.153\.4/30$' <<< "$az" || fail "azure: the Google APIs range is still rendered"
for p in $gcp_policies; do
  grep -qx "$p 10.20.4.0/24" <<< "$az" || fail "azure: $p lacks network.azureApis"
done
python3 - "$tmp/azure.yaml" <<'PY'
import sys, yaml
cms = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "ConfigMap" and "identity-token.sh" in (d.get("data") or {})]
assert cms, "no hook scripts ConfigMap"
for cm in cms:
    assert "axle_objects()" in cm["data"].get("axle-objects.sh", ""), (cm["metadata"]["name"], "axle-objects.sh missing")
PY
if grep -q 'define "module.backupPrefixUrl"' "${CHART_DIR}/templates/_helpers.tpl"; then
  obj=az://stax1prod/acme-backups/acme/modules/x/pre-upgrade-20261022T000000Z.sql.gz
  render "${azure[@]}" --set "restore.fromObject=$obj" > "$tmp/restore.yaml"
  grep -qF "value: \"$obj\"" "$tmp/restore.yaml" || grep -qF "value: $obj" "$tmp/restore.yaml" || fail "az:// restore object not passed to the restore hook"
  render "${azure[@]}" --set module.state=uninstall --set module.retainDataUntil=2027-01-01 --set backup.bucket=az://stax1prod/acme-backups > "$tmp/uninstall.yaml"
  grep -qE 'backupPrefix: "az://stax1prod/acme-backups/[^"]+/modules/' "$tmp/uninstall.yaml" || fail "retention marker lacks the az:// backup prefix"
  render --set module.state=uninstall --set module.retainDataUntil=2027-01-01 --set backup.bucket=example-acme-backups > "$tmp/uninstall-gcp.yaml"
  grep -qE 'backupPrefix: "gs://example-acme-backups/' "$tmp/uninstall-gcp.yaml" || fail "gcp retention marker changed"
fi
pass
