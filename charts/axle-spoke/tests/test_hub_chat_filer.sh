#!/usr/bin/env bash
# hubChatArchive (MP19.2, PRD decision D14): off by default. On, hub mode plus
# gateway.memory.mempalace.transport: http render exactly one `hub-chat-filer`
# container in the gateway pod — the memory-archive image, the staging prefix on
# argv, HOME on the (read-only) palace tree so `mempalace mine` forwards to the
# pod's single writer, and verification against the same hub over loopback HTTP
# with the bearer through secretKeyRef only. The mempalace-hub container stays
# the one writer: still exactly one serve container, no stdio child for the live
# palace, and the filer's palace mount is read-only so a registry miss cannot
# become a direct write. Enabled without hub mode, without the http transport,
# without an image or without a bucket fails the render.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
cat > "$tmp/v.yaml" <<YAML
tenant: {hostname: example.test}
YAML

IMAGE=registry.example.com/axle/memory-archive@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb

# Default: no filer, whatever the transport.
render -f "$tmp/v.yaml" > "$tmp/a.yaml"
assert_not_grep "hub-chat-filer" "$tmp/a.yaml" "default render"
render -f "$tmp/v.yaml" --set gateway.memory.mempalace.transport=http > "$tmp/a2.yaml"
assert_not_grep "hub-chat-filer" "$tmp/a2.yaml" "default render with the http transport"

# Enabled without hub mode must not render.
if render -f "$tmp/v.yaml" --set hubChatArchive.enabled=true --set hubChatArchive.image=$IMAGE \
  --set hubChatArchive.bucket=example-project-b-hub-backups --set gateway.memory.mempalace.transport=http \
  >/dev/null 2>"$tmp/nohub.err"; then
  fail "enabled without hub mode must not render"
fi
grep -q "hub mode only" "$tmp/nohub.err" || fail "refusal must say hub mode only: $(cat "$tmp/nohub.err")"

# Enabled in hub mode but with the stdio transport must not render: the filer
# files through the pod's single palace writer.
HUB=(--set tenant.slug=hub --set hub.enabled=true --set secrets.cluster.name=axle
  --set secrets.cluster.location=us-central1 --set secrets.cluster.projectId=example-project
  --set tenant.gsaEmail=hub-gateway@example-project.iam.gserviceaccount.com)
if render -f "$tmp/v.yaml" "${HUB[@]}" --set hubChatArchive.enabled=true --set hubChatArchive.image=$IMAGE \
  --set hubChatArchive.bucket=example-project-b-hub-backups >/dev/null 2>"$tmp/stdio.err"; then
  fail "enabled with transport stdio must not render"
fi
grep -q "gateway.memory.mempalace.transport: http" "$tmp/stdio.err" || fail "refusal must name the transport: $(cat "$tmp/stdio.err")"

# Enabled with the http transport but without an image, or without a bucket.
HTTP=(--set gateway.memory.mempalace.transport=http)
if render -f "$tmp/v.yaml" "${HUB[@]}" --set hubChatArchive.enabled=true \
  --set hubChatArchive.bucket=example-project-b-hub-backups "${HTTP[@]}" \
  >/dev/null 2>"$tmp/noimage.err"; then
  fail "enabled without an image must not render"
fi
grep -q "hubChatArchive.image" "$tmp/noimage.err" || fail "image error must name hubChatArchive.image: $(cat "$tmp/noimage.err")"
if render -f "$tmp/v.yaml" "${HUB[@]}" --set hubChatArchive.enabled=true --set hubChatArchive.image=$IMAGE \
  "${HTTP[@]}" >/dev/null 2>"$tmp/nobucket.err"; then
  fail "enabled without a bucket must not render"
fi
grep -q "hubChatArchive.bucket" "$tmp/nobucket.err" || fail "bucket error must name hubChatArchive.bucket: $(cat "$tmp/nobucket.err")"

# On: one filer container in the gateway pod, still exactly one palace writer.
render -f "$tmp/v.yaml" "${HUB[@]}" --set hubChatArchive.enabled=true \
  --set hubChatArchive.image=$IMAGE --set hubChatArchive.bucket=example-project-b-hub-backups \
  "${HTTP[@]}" > "$tmp/on.yaml"
python3 - "$tmp/on.yaml" "$IMAGE" <<'PY' || fail "hub-chat filer container"
import sys, yaml
IMAGE = sys.argv[2]
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
pod = dep["spec"]["template"]["spec"]
names = [c["name"] for c in pod["containers"]]
assert names.count("hub-chat-filer") == 1, names
# PRD D14: the mempalace-hub container stays the single palace writer, and no
# second serve container or stdio palace writer appears beside the filer.
assert names.count("mempalace-hub") == 1, names
gw = next(c for c in pod["containers"] if c["name"] == "gateway")
filer = next(c for c in pod["containers"] if c["name"] == "hub-chat-filer")
hub = next(c for c in pod["containers"] if c["name"] == "mempalace-hub")

assert filer["image"] == IMAGE, filer["image"]
# tini as PID 1, then the memory-archive CLI: the staging prefix is on argv (no
# secret), the schedule with it.
argv = filer["command"] + filer["args"]
assert argv == ["/usr/bin/tini", "-s", "--", "/opt/py/bin/memory-archive",
                "hub-chat", "file",
                "--staging", "gs://example-project-b-hub-backups/chat-archive-staging/hub",
                "--schedule", "30 5 * * *"], argv
assert "--direct" not in argv, "the filer never mines a palace directly"

env = {e["name"]: e for e in filer["env"]}
# HOME is the palace tree the mempalace-hub container serves from: the mine
# forward resolves the served palace from the registry under it.
state = "/home/node/.openclaw"
assert env["HOME"]["value"] == f"{state}/mempalace", env["HOME"]
assert env["MEMPALACE_CONFIG_DIR"]["value"] == f"{state}/mempalace/config", env
# Verification searches the same loopback hub the gateway client uses; the
# bearer is the gateway-tokens key, secretKeyRef only, never inline. Both names
# the palace code reads are rendered with the same value: MEMPALACE_MCP_HTTP_TOKEN
# for the mine-forward child (the one name 3.11.0's HTTP bearer path reads),
# MEMPALACE_HUB_TOKEN for the filer's own verification client.
assert env["MEMPALACE_HUB_URL"]["value"] == "http://127.0.0.1:8097/mcp", env["MEMPALACE_HUB_URL"]
assert env["MEMPALACE_HUB_TOKEN"]["valueFrom"]["secretKeyRef"] == {
    "name": "gateway-tokens", "key": "MEMPALACE_HUB_TOKEN"}, env["MEMPALACE_HUB_TOKEN"]
assert "value" not in env["MEMPALACE_HUB_TOKEN"], "the bearer is never inline"
assert env["MEMPALACE_MCP_HTTP_TOKEN"]["valueFrom"]["secretKeyRef"] == {
    "name": "gateway-tokens", "key": "MEMPALACE_HUB_TOKEN"}, env["MEMPALACE_MCP_HTTP_TOKEN"]
assert "value" not in env["MEMPALACE_MCP_HTTP_TOKEN"], "the bearer is never inline"
assert env["HUB_CHAT_ARCHIVE_WORK_DIR"]["value"] == "/hub-chat-staging", env
assert env["HUB_CHAT_ARCHIVE_POLL_SECONDS"]["value"] == "300", env
assert env["HUB_CHAT_ARCHIVE_STABLE_SECONDS"]["value"] == "900", env
assert env["TMPDIR"]["value"] == "/tmp" and env["HF_HUB_OFFLINE"]["value"] == "1", env
assert env["ANONYMIZED_TELEMETRY"]["value"] == "False", env

mounts = {m["mountPath"]: m for m in filer["volumeMounts"]}
# The palace tree mounts read-only: a mine that cannot find the registry fails
# on the read-only filesystem instead of opening a second writer.
assert mounts[f"{state}/mempalace"]["subPath"] == "mempalace", mounts
assert mounts[f"{state}/mempalace"]["readOnly"] is True, mounts
assert mounts["/hub-chat-staging"]["name"] == "hub-chat-staging", mounts
assert "readOnly" not in mounts["/hub-chat-staging"], "the filer writes the staged runs"
assert "/tmp" in mounts, mounts
assert filer["securityContext"]["readOnlyRootFilesystem"] is True
assert filer["resources"]["limits"] == {"cpu": "500m", "memory": "512Mi"}, filer["resources"]
# The writer container mounts the staged runs read-only at the same path, so a
# path-forwarded mine can read what the filer staged.
hub_mounts = {m["mountPath"]: m for m in hub["volumeMounts"]}
assert hub_mounts["/hub-chat-staging"]["readOnly"] is True, hub_mounts
volumes = {v["name"]: v for v in pod["volumes"]}
assert volumes["hub-chat-staging"]["emptyDir"]["sizeLimit"] == "4Gi", volumes
print("hub-chat filer: one filer container, one writer, read-only palace mount")
PY

# The filer off: a hub-mode http render without the value carries no trace of
# it (no container, no shared volume, no mounts anywhere in the pod).
render -f "$tmp/v.yaml" "${HUB[@]}" "${HTTP[@]}" > "$tmp/off.yaml"
assert_not_grep "hub-chat-staging" "$tmp/off.yaml" "filer off leaves no shared volume"
assert_not_grep "hub-chat-filer" "$tmp/off.yaml" "filer off renders no container"

if [ -n "${KUBECONFORM}" ]; then
  kubeconform_validate -strict -ignore-missing-schemas -kubernetes-version 1.31.0 "$tmp/on.yaml" || fail "kubeconform"
fi

pass
