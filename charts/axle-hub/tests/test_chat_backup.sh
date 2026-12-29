#!/usr/bin/env bash
# chat.backup: off by default. On, exactly one CronJob (a read-only pg_dump of
# the chat database whose only datasource is the MM_CONFIG secretKeyRef) and one
# NetworkPolicy (the chat database CIDRs and port, the metadata server and the
# Google APIs; DNS stays the namespace-wide axle-egress-dns allow, port 53 is
# not opened). Enabled without a bucket or a serviceAccountName fails the
# render.
source "$(dirname "$0")/lib.sh"
skip_without_helm

CHAT=(--set chat.enabled=true --set chat.database.host=10.0.0.5
  --set 'chat.network.edgeCidrs[0]=203.0.113.0/24'
  --set 'chat.network.keycloakCidrs[0]=198.51.100.7/32')
ON=(--set chat.backup.enabled=true
  --set chat.backup.bucket=example-hub-chat-backups
  --set chat.backup.serviceAccountName=chat-backup)

off=$(mktemp)
off_explicit=$(mktemp)
off_fields=$(mktemp)
chat_off=$(mktemp)
chat_off_flag=$(mktemp)
render "${CHAT[@]}" > "$off"
render "${CHAT[@]}" --set chat.backup.enabled=false > "$off_explicit"
render "${CHAT[@]}" --set chat.backup.enabled=false \
  --set chat.backup.bucket=example-hub-chat-backups \
  --set chat.backup.serviceAccountName=chat-backup \
  --set chat.backup.schedule='45 4 * * *' > "$off_fields"
render > "$chat_off"
render --set chat.backup.enabled=true \
  --set chat.backup.bucket=example-hub-chat-backups \
  --set chat.backup.serviceAccountName=chat-backup > "$chat_off_flag"
cmp -s "$off" "$off_explicit" || fail "enabled false is not byte-identical to the default chat render"
cmp -s "$off" "$off_fields" || fail "backup fields changed the render while disabled"
cmp -s "$chat_off" "$chat_off_flag" || fail "the flag changed the render while chat.enabled is false"
assert_not_grep 'chat-backup' "$off" "disabled render"
assert_not_grep 'mattermost-backup' "$off" "disabled render"
assert_eq "$(count_kind CronJob < "$off")" 0 "no CronJob while disabled"
assert_eq "$(count_kind NetworkPolicy < "$off")" 6 "keycloak ingress + chat default-deny, dns, database, keycloak, ingress"

on=$(mktemp)
render "${CHAT[@]}" "${ON[@]}" > "$on"
assert_eq "$(count_kind CronJob < "$on")" 1 "one backup CronJob"
assert_eq "$(count_kind NetworkPolicy < "$on")" 7 "backup policy added"

python3 - "$on" <<'PY' || fail "backup CronJob and NetworkPolicy"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
cron = by[("CronJob", "mattermost-backup")]
pol = by[("NetworkPolicy", "axle-egress-mattermost-backup")]
db = by[("NetworkPolicy", "axle-egress-mattermost-database")]
dns = by[("NetworkPolicy", "axle-egress-dns")]
sa = by[("ServiceAccount", "chat-backup")]

assert cron["metadata"]["namespace"] == "hub"
spec = cron["spec"]
assert spec["schedule"] == "30 3 * * *"
assert spec["concurrencyPolicy"] == "Forbid"
assert spec["successfulJobsHistoryLimit"] == 3
assert spec["failedJobsHistoryLimit"] == 3
job = spec["jobTemplate"]["spec"]
assert job["backoffLimit"] == 1
assert job["activeDeadlineSeconds"] == 1800
pod = job["template"]["spec"]
assert pod["restartPolicy"] == "Never"
assert pod["serviceAccountName"] == "chat-backup"
assert pod["automountServiceAccountToken"] is False
assert pod["enableServiceLinks"] is False
labels = job["template"]["metadata"]["labels"]
assert labels["app.kubernetes.io/component"] == "chat-backup"
assert sa["metadata"]["namespace"] == "hub"
assert sa["automountServiceAccountToken"] is False

env = {e["name"]: e for e in pod["containers"][0]["env"]}
# MM_CONFIG comes only through secretKeyRef: no literal datasource anywhere on
# the pod, and the script never echoes it.
assert "value" not in env["MM_CONFIG"]
ref = env["MM_CONFIG"]["valueFrom"]["secretKeyRef"]
assert ref == {"name": "hub-chat-db", "key": "MM_CONFIG"}
assert env["PGOPTIONS"]["value"] == "-c default_transaction_read_only=on"
assert env["BACKUP_BUCKET"]["value"] == "example-hub-chat-backups"
assert env["BACKUP_HUB_SLUG"]["value"] == "hub"
for e in env.values():
    assert "value" not in e or "postgres://" not in e["value"], e
assert pod["containers"][0]["command"] == ["/bin/bash", "/scripts/backup.sh"]

assert pol["spec"]["policyTypes"] == ["Egress"]
assert pol["spec"]["podSelector"] == {"matchLabels": {"app.kubernetes.io/component": "chat-backup"}}
# The database rule is the Mattermost server policy's rule; the other two are
# the metadata server and the Google APIs. Nothing beyond those three, and no
# port 53 (DNS stays the namespace-wide allow).
assert pol["spec"]["egress"][0] == db["spec"]["egress"][0]
assert pol["spec"]["egress"][0] == {
    "to": [{"ipBlock": {"cidr": "10.0.0.5/32"}}],
    "ports": [{"port": 5432, "protocol": "TCP"}],
}
assert pol["spec"]["egress"][1] == {
    "to": [{"ipBlock": {"cidr": "169.254.169.254/32"}}],
    "ports": [{"port": 80, "protocol": "TCP"}, {"port": 988, "protocol": "TCP"}],
}
assert pol["spec"]["egress"][2] == {
    "to": [{"ipBlock": {"cidr": "199.36.153.4/30"}}],
    "ports": [{"port": 443, "protocol": "TCP"}],
}
assert len(pol["spec"]["egress"]) == 3
ports = {p["port"] for rule in pol["spec"]["egress"] for p in rule["ports"]}
assert 53 not in ports
dns_ports = {p["port"] for rule in dns["spec"]["egress"] for p in rule["ports"]}
assert dns_ports == {53}
print("chat-backup: one read-only CronJob, egress only database + metadata + APIs")
PY

# Enabled without a bucket or without a serviceAccountName must not render.
if render "${CHAT[@]}" --set chat.backup.enabled=true \
  --set chat.backup.serviceAccountName=chat-backup >/dev/null 2>"$on.nobucket"; then
  fail "enabled without a bucket must not render"
fi
grep -q 'chat.backup.bucket' "$on.nobucket" || fail "bucket error must name chat.backup.bucket: $(cat "$on.nobucket")"
if render "${CHAT[@]}" --set chat.backup.enabled=true \
  --set chat.backup.bucket=example-hub-chat-backups >/dev/null 2>"$on.nosa"; then
  fail "enabled without a serviceAccountName must not render"
fi
grep -q 'chat.backup.serviceAccountName' "$on.nosa" || fail "serviceAccountName error must name chat.backup.serviceAccountName: $(cat "$on.nosa")"

# Explicit CIDRs: the backup database rule follows the server policy, never the
# readonly-jobs selector.
custom=$(mktemp)
render "${CHAT[@]}" "${ON[@]}" \
  --set chat.database.host=db.example.test \
  --set 'chat.database.cidrs[0]=10.117.0.0/20' \
  --set 'chat.database.cidrs[1]=10.20.0.8/32' \
  --set chat.database.port=5433 \
  --set chat.network.databaseReadonlyJobs.enabled=true > "$custom"
python3 - "$custom" <<'PY' || fail "custom CIDRs backup policy"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
pol = by[("NetworkPolicy", "axle-egress-mattermost-backup")]
db = by[("NetworkPolicy", "axle-egress-mattermost-database")]
ro = by[("NetworkPolicy", "axle-egress-mattermost-database-readonly-jobs")]
assert pol["spec"]["egress"][0] == {
    "to": [{"ipBlock": {"cidr": "10.117.0.0/20"}}, {"ipBlock": {"cidr": "10.20.0.8/32"}}],
    "ports": [{"port": 5433, "protocol": "TCP"}],
}
assert pol["spec"]["egress"][0] == db["spec"]["egress"][0]
assert pol["spec"]["podSelector"] != ro["spec"]["podSelector"]
assert "app" not in pol["spec"]["podSelector"]["matchLabels"]
print("chat-backup: follows chat.database.cidrs, not the readonly-jobs selector")
PY

# chat.network.enabled false renders no chat policies, including this one (the
# CronJob itself still renders; only the egress allow is a chat.network object).
net_off=$(mktemp)
render "${CHAT[@]}" --set chat.network.enabled=false "${ON[@]}" > "$net_off"
assert_not_grep 'axle-egress-mattermost-backup' "$net_off" "network disabled"
assert_not_grep 'name: axle-egress-dns' "$net_off" "network disabled drops the dns allow too"

if [ -n "${KUBECONFORM}" ]; then
  kubeconform_validate -strict -ignore-missing-schemas -kubernetes-version 1.31.0 "$on" || fail "kubeconform"
fi

pass
