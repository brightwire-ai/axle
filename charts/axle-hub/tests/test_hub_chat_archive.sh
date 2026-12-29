#!/usr/bin/env bash
# hubChatArchive (MP19.2): off by default. On, with chat on, exactly one
# CronJob — the memory-archive export: the DSN arrives only through the
# secretKeyRef (Secret hub-chat-db key MM_CONFIG mapped to env MM_DSN), the
# staging prefix is gs://<bucket>/<prefix>, the pod runs as the serviceAccountName
# from values — and one NetworkPolicy (the chat database CIDRs and port, the
# metadata server and the Google APIs; DNS stays the namespace-wide
# axle-egress-dns allow, port 53 is not opened). Enabled without chat, without
# an image, a bucket or a serviceAccountName fails the render.
source "$(dirname "$0")/lib.sh"
skip_without_helm

CHAT=(--set chat.enabled=true --set chat.database.host=10.0.0.5
  --set 'chat.network.edgeCidrs[0]=203.0.113.0/24'
  --set 'chat.network.keycloakCidrs[0]=198.51.100.7/32')
IMAGE=registry.example.com/axle/memory-archive@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
ON=(--set hubChatArchive.enabled=true
  --set hubChatArchive.image="$IMAGE"
  --set hubChatArchive.bucket=example-project-b-hub-backups
  --set hubChatArchive.serviceAccountName=gateway)

off=$(mktemp)
off_fields=$(mktemp)
render "${CHAT[@]}" > "$off"
render "${CHAT[@]}" --set hubChatArchive.enabled=false \
  --set hubChatArchive.bucket=example-project-b-hub-backups \
  --set hubChatArchive.serviceAccountName=gateway > "$off_fields"
cmp -s "$off" "$off_fields" || fail "archive fields changed the render while disabled"
assert_not_grep 'hub-chat-archive' "$off" "disabled render"
assert_eq "$(count_kind CronJob < "$off")" 0 "no CronJob while disabled"
assert_eq "$(count_kind NetworkPolicy < "$off")" 6 "keycloak ingress + chat default-deny, dns, database, keycloak, ingress"

on=$(mktemp)
render "${CHAT[@]}" "${ON[@]}" > "$on"
assert_eq "$(count_kind CronJob < "$on")" 1 "one export CronJob"
assert_eq "$(count_kind NetworkPolicy < "$on")" 7 "archive policy added"

python3 - "$on" <<'PY' || fail "hub-chat-archive CronJob and NetworkPolicy"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
cron = by[("CronJob", "hub-chat-archive-export")]
pol = by[("NetworkPolicy", "axle-egress-hub-chat-archive")]
db = by[("NetworkPolicy", "axle-egress-mattermost-database")]
dns = by[("NetworkPolicy", "axle-egress-dns")]

assert cron["metadata"]["namespace"] == "hub"
spec = cron["spec"]
assert spec["schedule"] == "0 4 * * *"
assert spec["concurrencyPolicy"] == "Forbid"
assert spec["successfulJobsHistoryLimit"] == 3
assert spec["failedJobsHistoryLimit"] == 3
job = spec["jobTemplate"]["spec"]
assert job["backoffLimit"] == 1
assert job["activeDeadlineSeconds"] == 3600
pod = job["template"]["spec"]
assert pod["restartPolicy"] == "Never"
assert pod["serviceAccountName"] == "gateway"
assert pod["automountServiceAccountToken"] is False
assert pod["enableServiceLinks"] is False
labels = job["template"]["metadata"]["labels"]
assert labels["app.kubernetes.io/component"] == "hub-chat-archive"

container = pod["containers"][0]
assert container["image"].endswith("@sha256:" + "a" * 64)
# The image's ENTRYPOINT is tini + memory-archive; the args carry the
# subcommand, the DSN env name, the staging prefix and the exporter bounds.
assert container["args"] == ["hub-chat", "export", "--dsn-env", "MM_DSN",
                             "--out", "gs://example-project-b-hub-backups/chat-archive-staging/hub",
                             "--max-threads", "2000",
                             "--agent-users", "hub-admin-assistant"], container["args"]
env = {e["name"]: e for e in container["env"]}
# MM_DSN comes only through secretKeyRef: no literal datasource anywhere on the
# pod, and the exporter never echoes it.
assert "value" not in env["MM_DSN"]
ref = env["MM_DSN"]["valueFrom"]["secretKeyRef"]
assert ref == {"name": "hub-chat-db", "key": "MM_CONFIG"}, ref
for e in env.values():
    assert "value" not in e or "postgres://" not in e["value"], e
# The Job is not a palace writer and mounts no palace volume: only tmp (+ the
# db CA when the DSN needs one).
mounts = [m["name"] for m in container["volumeMounts"]]
assert mounts == ["tmp"], mounts
volumes = [v["name"] for v in pod["volumes"]]
assert volumes == ["tmp"], volumes

assert pol["spec"]["policyTypes"] == ["Egress"]
assert pol["spec"]["podSelector"] == {"matchLabels": {"app.kubernetes.io/component": "hub-chat-archive"}}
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
print("hub-chat-archive: one read-only export CronJob, egress only database + metadata + APIs")
PY

# Enabled without chat, without an image, without a bucket or without a
# serviceAccountName must not render.
if render --set hubChatArchive.enabled=true "${ON[@]:2}" >/dev/null 2>"$on.nochat"; then
  fail "enabled without chat.enabled must not render"
fi
grep -q 'chat.enabled' "$on.nochat" || fail "chat refusal must name chat.enabled: $(cat "$on.nochat")"
if render "${CHAT[@]}" --set hubChatArchive.enabled=true \
  --set hubChatArchive.bucket=example-project-b-hub-backups \
  --set hubChatArchive.serviceAccountName=gateway >/dev/null 2>"$on.noimage"; then
  fail "enabled without an image must not render"
fi
grep -q 'hubChatArchive.image' "$on.noimage" || fail "image error must name hubChatArchive.image: $(cat "$on.noimage")"
if render "${CHAT[@]}" --set hubChatArchive.enabled=true \
  --set hubChatArchive.image=$IMAGE \
  --set hubChatArchive.serviceAccountName=gateway >/dev/null 2>"$on.nobucket"; then
  fail "enabled without a bucket must not render"
fi
grep -q 'hubChatArchive.bucket' "$on.nobucket" || fail "bucket error must name hubChatArchive.bucket: $(cat "$on.nobucket")"
if render "${CHAT[@]}" --set hubChatArchive.enabled=true \
  --set hubChatArchive.image=$IMAGE \
  --set hubChatArchive.bucket=example-project-b-hub-backups >/dev/null 2>"$on.nosa"; then
  fail "enabled without a serviceAccountName must not render"
fi
grep -q 'hubChatArchive.serviceAccountName' "$on.nosa" || fail "serviceAccountName error must name hubChatArchive.serviceAccountName: $(cat "$on.nosa")"

# Explicit CIDRs: the archive database rule follows the server policy, never the
# readonly-jobs selector.
custom=$(mktemp)
render "${CHAT[@]}" "${ON[@]}" \
  --set chat.database.host=db.example.test \
  --set 'chat.database.cidrs[0]=10.117.0.0/20' \
  --set 'chat.database.cidrs[1]=10.20.0.8/32' \
  --set chat.database.port=5433 \
  --set chat.network.databaseReadonlyJobs.enabled=true > "$custom"
python3 - "$custom" <<'PY' || fail "custom CIDRs archive policy"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
pol = by[("NetworkPolicy", "axle-egress-hub-chat-archive")]
db = by[("NetworkPolicy", "axle-egress-mattermost-database")]
ro = by[("NetworkPolicy", "axle-egress-mattermost-database-readonly-jobs")]
assert pol["spec"]["egress"][0] == {
    "to": [{"ipBlock": {"cidr": "10.117.0.0/20"}}, {"ipBlock": {"cidr": "10.20.0.8/32"}}],
    "ports": [{"port": 5433, "protocol": "TCP"}],
}
assert pol["spec"]["egress"][0] == db["spec"]["egress"][0]
assert pol["spec"]["podSelector"] != ro["spec"]["podSelector"]
print("hub-chat-archive: follows chat.database.cidrs, not the readonly-jobs selector")
PY

# chat.network.enabled false renders no chat policies, including this one (the
# CronJob itself still renders; only the egress allow is a chat.network object).
net_off=$(mktemp)
render "${CHAT[@]}" --set chat.network.enabled=false "${ON[@]}" > "$net_off"
assert_not_grep 'axle-egress-hub-chat-archive' "$net_off" "network disabled"
assert_grep 'kind: CronJob' "$net_off" "the CronJob itself still renders"

if [ -n "${KUBECONFORM}" ]; then
  kubeconform_validate -strict -ignore-missing-schemas -kubernetes-version 1.31.0 "$on" || fail "kubeconform"
fi

pass
