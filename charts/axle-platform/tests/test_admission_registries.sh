#!/usr/bin/env bash
# Registry allowlist on the image-digest policy (plan unit A6). Empty admission.imageDigest.allowedRegistries
# (the default, GCP fleets) renders no registry variables at all; a list adds a foreignRegistry check that
# admits only images under one of the host[/path] prefixes. The CEL itself is evaluated with cel-python when
# it is installed (CI installs it), so both cases are exercised, not only grepped.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); trap 'rm -f "$out"' EXIT

render > "$out"
block=$(awk '/^  name: axle-image-digest-pinned$/,/^---/' "$out")
! grep -q 'allowedRegistries\|foreignRegistry' <<<"$block" || fail "registry check rendered with an empty allowlist"

render --set-json 'admission.imageDigest.allowedRegistries=["example.azurecr.io/axle/","registry.example.com:5000"]' > "$out"
block=$(awk '/^  name: axle-image-digest-pinned$/,/^---/' "$out")
grep -q '\["example.azurecr.io/axle","registry.example.com:5000"\]' <<<"$block" || fail "allowlist literal (trailing / trimmed)"
grep -q "variables.allowedRegistries.exists(p, c.image.startsWith(p + '/'))" <<<"$block" || fail "prefix match on p + '/'"
grep -q 'size(variables.foreignRegistry) == 0' <<<"$block" || fail "foreignRegistry validation"
grep -q 'size(variables.unpinned) == 0' <<<"$block" || fail "digest validation kept"

for bad in '["https://example.azurecr.io"]' '[""]' '["example.azurecr.io/axle/x@sha256:00"]' '[42]'; do
  ! render --set-json "admission.imageDigest.allowedRegistries=$bad" >/dev/null 2>&1 || fail "allowlist entry $bad must fail the render"
done

python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
pol = next(d for d in docs if d["kind"] == "ValidatingAdmissionPolicy" and d["metadata"]["name"] == "axle-image-digest-pinned")
v = {x["name"]: x["expression"] for x in pol["spec"]["variables"]}
names = [x["name"] for x in pol["spec"]["variables"]]
assert names.index("allContainers") < names.index("allowedRegistries") < names.index("foreignRegistry"), names
assert len(pol["spec"]["validations"]) == 3
try:
    import celpy
except ImportError:
    print("NOTE: cel-python not installed; CEL evaluation skipped (pip install cel-python)")
    sys.exit(0)
env = celpy.Environment()
regs = env.program(env.compile(v["allowedRegistries"])).evaluate({})
# variables.* are activation names in cel-python; rewrite them to plain identifiers.
expr = v["foreignRegistry"].replace("variables.allContainers", "allContainers").replace("variables.allowedRegistries", "allowedRegistries")
prog = env.program(env.compile(expr))
D = "@sha256:" + "a" * 64
def foreign(images):
    cs = celpy.json_to_cel([{"name": f"c{i}", "image": im} for i, im in enumerate(images)])
    return [str(c[celpy.celtypes.StringType("image")]) for c in prog.evaluate({"allContainers": cs, "allowedRegistries": regs})]
ok = ["example.azurecr.io/axle/gateway" + D, "example.azurecr.io/axle/packs/tenants/x" + D, "registry.example.com:5000/sidecar" + D]
bad = ["ghcr.io/example/axle/gateway" + D, "example.azurecr.io/other/gateway" + D, "example.azurecr.io/axleevil/gateway" + D,
       "example.azurecr.io.evil.test/axle/gateway" + D, "registry.example.com:50001/sidecar" + D, "docker.io/library/busybox" + D]
assert foreign(ok) == [], foreign(ok)
assert foreign(bad) == bad, foreign(bad)
assert foreign(ok + bad[:1]) == bad[:1]
print("allowlist CEL ok: %d admitted, %d rejected" % (len(ok), len(bad)))
PY
pass
