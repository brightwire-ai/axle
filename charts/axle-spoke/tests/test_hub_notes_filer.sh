#!/usr/bin/env bash
# memoryArchive.hubAdminAssistant (hub-admin-kit 6.10.2, PRD D14): off by
# default. On, hub mode plus gateway.memory.mempalace.transport: http render
# exactly one hub-notes-filer container in the gateway pod. It calls the
# loopback palace hub (mempalace_add_drawer); it does not mount the palace and
# does not pass --direct. The hub tenant token and the palace bearer are
# secretKeyRef only. Enabled without hub mode, without the http transport, or
# without a digest image fails the render.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
cat > "$tmp/v.yaml" <<YAML
tenant: {hostname: example.test}
YAML

IMAGE=registry.example.com/axle/memory-archive@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
HUB=(--set tenant.slug=hub --set hub.enabled=true --set secrets.cluster.name=axle
  --set secrets.cluster.location=us-central1 --set secrets.cluster.projectId=example-project
  --set tenant.gsaEmail=hub-gateway@example-project.iam.gserviceaccount.com)
HTTP=(--set gateway.memory.mempalace.transport=http)
ON=(--set memoryArchive.hubAdminAssistant.enabled=true
  --set memoryArchive.hubAdminAssistant.image="$IMAGE")

render -f "$tmp/v.yaml" > "$tmp/a.yaml"
assert_not_grep "hub-notes-filer" "$tmp/a.yaml" "default render"
render -f "$tmp/v.yaml" "${HTTP[@]}" > "$tmp/a2.yaml"
assert_not_grep "hub-notes-filer" "$tmp/a2.yaml" "http transport alone"

if render -f "$tmp/v.yaml" "${ON[@]}" "${HTTP[@]}" >/dev/null 2>"$tmp/nohub.err"; then
  fail "enabled without hub mode must not render"
fi
grep -q "hub mode only" "$tmp/nohub.err" || fail "refusal must say hub mode only: $(cat "$tmp/nohub.err")"

if render -f "$tmp/v.yaml" "${HUB[@]}" "${ON[@]}" >/dev/null 2>"$tmp/stdio.err"; then
  fail "enabled with transport stdio must not render"
fi
grep -q "gateway.memory.mempalace.transport: http" "$tmp/stdio.err" || fail "refusal must name the transport: $(cat "$tmp/stdio.err")"

if render -f "$tmp/v.yaml" "${HUB[@]}" "${HTTP[@]}" \
  --set memoryArchive.hubAdminAssistant.enabled=true >/dev/null 2>"$tmp/noimage.err"; then
  fail "enabled without an image must not render"
fi
grep -q "memoryArchive.hubAdminAssistant.image" "$tmp/noimage.err" || fail "image error must name the value: $(cat "$tmp/noimage.err")"

if render -f "$tmp/v.yaml" "${HUB[@]}" "${HTTP[@]}" "${ON[@]}" \
  --set memoryArchive.hubAdminAssistant.surprise=true >/dev/null 2>"$tmp/surprise.err"; then
  fail "unknown memoryArchive key accepted"
fi

render -f "$tmp/v.yaml" "${HUB[@]}" "${HTTP[@]}" "${ON[@]}" > "$tmp/on.yaml"
python3 - "$tmp/on.yaml" "$IMAGE" <<'PY' || fail "hub-notes filer container"
import sys, yaml
IMAGE = sys.argv[2]
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
pod = dep["spec"]["template"]["spec"]
names = [c["name"] for c in pod["containers"]]
assert names.count("hub-notes-filer") == 1, names
assert names.count("mempalace-hub") == 1, names
filer = next(c for c in pod["containers"] if c["name"] == "hub-notes-filer")
assert filer["image"] == IMAGE, filer["image"]
assert filer["args"] == [
    "hub-notes", "file",
    "--schedule", "0 4 * * 0",
    "--poll-seconds", "300",
    "--control-url", "http://control-api.platform.svc.cluster.local:8080",
], filer["args"]
assert "--direct" not in filer["args"]
env = {e["name"]: e for e in filer["env"]}
assert env["MEMPALACE_HUB_URL"]["value"] == "http://127.0.0.1:8097/mcp"
assert env["HOME"]["value"] == "/tmp"
assert env["TMPDIR"]["value"] == "/tmp"
for key in ("MEMPALACE_HUB_TOKEN", "HUB_NOTES_TOKEN"):
    assert "value" not in env[key], key
assert env["MEMPALACE_HUB_TOKEN"]["valueFrom"]["secretKeyRef"] == {
    "name": "gateway-tokens", "key": "MEMPALACE_HUB_TOKEN"}
assert env["HUB_NOTES_TOKEN"]["valueFrom"]["secretKeyRef"] == {
    "name": "gateway-tokens", "key": "CONTROL_API_TOKEN"}
mounts = {m["mountPath"]: m for m in filer["volumeMounts"]}
assert list(mounts) == ["/tmp"], mounts
assert filer["securityContext"]["readOnlyRootFilesystem"] is True
assert filer["resources"]["limits"] == {"cpu": "500m", "memory": "512Mi"}, filer["resources"]
blob = yaml.dump(filer)
assert "distinctive" not in blob
assert "mempalace" not in " ".join(mounts)
print("hub-notes filer: one container, one writer, tokens via secretKeyRef")
PY

render -f "$tmp/v.yaml" "${HUB[@]}" "${HTTP[@]}" > "$tmp/off.yaml"
assert_not_grep "hub-notes-filer" "$tmp/off.yaml" "filer off renders no container"

if [ -n "${KUBECONFORM}" ]; then
  kubeconform_validate -strict -ignore-missing-schemas -kubernetes-version 1.31.0 "$tmp/on.yaml" || fail "kubeconform"
fi

pass
