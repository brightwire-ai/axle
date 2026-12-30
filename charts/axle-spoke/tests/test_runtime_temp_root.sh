#!/usr/bin/env bash
# OpenClaw 2026.10.35 rejects temp workspace ancestors that are group/world
# writable without the sticky bit (assertSafeTempAncestors, issue #2135).
# On Kubernetes, /tmp is an emptyDir (0777, no +t, root-owned) so OpenClaw
# falls back to $OPENCLAW_STATE_DIR/tmp (/home/node/.openclaw/runtime/tmp),
# while kubelet fsGroup: 1000 sets g+ws (2775/2770) on PVC dirs before
# initContainers run. compose-config must tighten runtime (0750) and
# runtime/tmp (0700) on every boot, and refuse symlinks.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
trap 'rm -f "$out"' EXIT

# shellcheck disable=SC2119  # render chart defaults; helm overrides are written at the call
render > "$out"

python3 - "$out" <<'PY' || fail "runtime temp root layout and compose-config tightening failed"
import json, os, shutil, stat, subprocess, sys, tempfile, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
env = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "gateway-env")["data"]
assert env["OPENCLAW_STATE_DIR"] == "/home/node/.openclaw/runtime", env
assert env["TMPDIR"] == "/tmp", env

pod_sc = dep["spec"]["template"]["spec"]["securityContext"]
assert pod_sc.get("runAsNonRoot") is True, pod_sc
assert pod_sc.get("runAsUser") == 1000, pod_sc
assert pod_sc.get("fsGroup") == 1000, pod_sc

gw = next(c for c in dep["spec"]["template"]["spec"]["containers"] if c["name"] == "gateway")
assert {"configMapRef": {"name": "gateway-env"}} in gw.get("envFrom", []), gw.get("envFrom")
rt_mount = next((m for m in gw["volumeMounts"] if m["mountPath"] == "/home/node/.openclaw/runtime"), None)
assert rt_mount and rt_mount.get("subPath") == "runtime", rt_mount
tmp_mount = next((m for m in gw["volumeMounts"] if m["mountPath"] == "/tmp"), None)
assert tmp_mount and tmp_mount.get("name") == "tmp", tmp_mount
tmp_vol = next((v for v in dep["spec"]["template"]["spec"]["volumes"] if v["name"] == "tmp"), None)
assert tmp_vol and "emptyDir" in tmp_vol and tmp_vol["emptyDir"].get("sizeLimit"), tmp_vol

mig = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "agent-db-migrate")
assert {"configMapRef": {"name": "gateway-env"}} in mig.get("envFrom", []), mig.get("envFrom")
mig_rt_mount = next((m for m in mig["volumeMounts"] if m["mountPath"] == "/home/node/.openclaw/runtime"), None)
assert mig_rt_mount and mig_rt_mount.get("subPath") == "runtime", mig_rt_mount

cc = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")
for name, ctr in (("gateway", gw), ("compose-config", cc)):
    sc = ctr.get("securityContext") or {}
    assert sc.get("readOnlyRootFilesystem") is True, (name, sc)
    assert sc.get("runAsNonRoot") is True, (name, sc)
    assert sc.get("runAsUser") == 1000, (name, sc)
    assert sc.get("allowPrivilegeEscalation") is False, (name, sc)
    assert (sc.get("capabilities") or {}).get("drop") == ["ALL"], (name, sc)
script = cc["args"][0]
body_tpl = script.split("<<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]
cfgsrc = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")["data"]["openclaw.json"]


def run_compose(tmp, state, defaults):
    base = os.path.join(tmp, "base.json")
    body = (
        body_tpl
        .replace('"/axle/base/openclaw.json"', json.dumps(base))
        .replace('"/home/node/.openclaw"', json.dumps(state))
        .replace('"/home/node/.openclaw/overlay"', json.dumps(os.path.join(state, "overlay")))
        .replace('"/axle/pack/defaults"', json.dumps(defaults))
        .replace('"/opt/mempalace/home/.cache/chroma"', json.dumps(os.path.join(tmp, "chroma")))
        .replace('"/home/node/.cache"', json.dumps(os.path.join(tmp, "home-cache")))
    )
    os.makedirs(defaults, exist_ok=True)
    os.makedirs(os.path.join(tmp, "home-cache"), exist_ok=True)
    open(base, "w").write(cfgsrc.replace("/home/node/.openclaw/overlay", os.path.join(state, "overlay")))
    return subprocess.run([sys.executable, "-c", body], capture_output=True, text=True)


def mode_bits(path):
    return stat.S_IMODE(os.lstat(path).st_mode)


def assert_safe_ancestor(path, want):
    st = os.lstat(path)
    assert stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode), f"{path} must be a real directory"
    bits = stat.S_IMODE(st.st_mode)
    assert bits == want, f"{path}: expected mode {oct(want)}, got {oct(bits)}"
    assert (bits & 0o022) == 0, f"{path}: mode {oct(bits)} is still group/world writable"


# 1. Existing PVC with kubelet fsGroup: 1000 permissions (2775/2770) on runtime, runtime/tmp, and openclaw-<uid>.
tmp = tempfile.mkdtemp()
try:
    state = os.path.join(tmp, "state")
    defaults = os.path.join(tmp, "pack", "defaults")
    rt = os.path.join(state, "runtime")
    rt_tmp = os.path.join(rt, "tmp")
    oc_dir = os.path.join(rt_tmp, f"openclaw-{os.getuid()}")
    stale_ro = os.path.join(oc_dir, "openclaw-sqlite-readonly-v2-orphan")
    keep_file = os.path.join(oc_dir, "keep.txt")
    os.makedirs(stale_ro, exist_ok=True)
    open(os.path.join(stale_ro, ".fs-safe-copy.tmp"), "w").write("orphan")
    open(keep_file, "w").write("keep")
    os.makedirs(os.path.join(rt, "state"), exist_ok=True)
    sentinel = os.path.join(rt, "state", "openclaw.sqlite")
    open(sentinel, "w").write("keep-me")
    os.chmod(state, 0o2775)
    os.chmod(rt, 0o2775)
    os.chmod(rt_tmp, 0o2775)
    os.chmod(oc_dir, 0o2770)

    res = run_compose(tmp, state, defaults)
    assert res.returncode == 0, res.stderr
    assert_safe_ancestor(rt, 0o0750)
    assert_safe_ancestor(rt_tmp, 0o0700)
    assert_safe_ancestor(oc_dir, 0o0700)
    assert not os.path.exists(stale_ro), "compose-config must sweep stale readonly-v2 dir (#2155)"
    assert os.path.isfile(keep_file), "compose-config must keep unrelated runtime/tmp files"
    assert open(sentinel).read() == "keep-me", "existing runtime state must be preserved"

    # Idempotent second boot.
    res2 = run_compose(tmp, state, defaults)
    assert res2.returncode == 0, res2.stderr
    assert_safe_ancestor(rt, 0o0750)
    assert_safe_ancestor(rt_tmp, 0o0700)
    assert_safe_ancestor(oc_dir, 0o0700)
    print("existing fsGroup PVC tightening + idempotency ok")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

# 2. Fresh PVC with setgid state root (2775): runtime and runtime/tmp must not inherit setgid or g+w.
tmp = tempfile.mkdtemp()
try:
    state = os.path.join(tmp, "state")
    defaults = os.path.join(tmp, "pack", "defaults")
    os.makedirs(state, exist_ok=True)
    os.chmod(state, 0o2775)

    res = run_compose(tmp, state, defaults)
    assert res.returncode == 0, res.stderr
    assert_safe_ancestor(os.path.join(state, "runtime"), 0o0750)
    assert_safe_ancestor(os.path.join(state, "runtime", "tmp"), 0o0700)
    print("fresh setgid PVC tightening ok")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

# 3. Symlink defense: runtime/tmp as a symlink must fail closed without following the target.
tmp = tempfile.mkdtemp()
try:
    state = os.path.join(tmp, "state")
    defaults = os.path.join(tmp, "pack", "defaults")
    target = os.path.join(tmp, "external-target")
    os.makedirs(os.path.join(state, "runtime"), exist_ok=True)
    os.makedirs(target, exist_ok=True)
    os.chmod(target, 0o0755)
    os.symlink(target, os.path.join(state, "runtime", "tmp"))

    res = run_compose(tmp, state, defaults)
    assert res.returncode != 0, "symlink runtime/tmp must fail closed"
    assert mode_bits(target) == 0o0755, f"symlink target mode was modified: {oct(mode_bits(target))}"
    print("symlink fail-closed ok")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

# 4. Broken symlink defense: dangling symlink at openclaw-<uid> must fail closed.
tmp = tempfile.mkdtemp()
try:
    state = os.path.join(tmp, "state")
    defaults = os.path.join(tmp, "pack", "defaults")
    os.makedirs(os.path.join(state, "runtime", "tmp"), exist_ok=True)
    os.symlink(os.path.join(tmp, "does-not-exist"), os.path.join(state, "runtime", "tmp", f"openclaw-{os.getuid()}"))

    res = run_compose(tmp, state, defaults)
    assert res.returncode != 0, "dangling symlink openclaw-<uid> must fail closed"
    print("broken symlink fail-closed ok")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

# 5. Non-directory defense: regular file at runtime/tmp must fail closed.
tmp = tempfile.mkdtemp()
try:
    state = os.path.join(tmp, "state")
    defaults = os.path.join(tmp, "pack", "defaults")
    os.makedirs(os.path.join(state, "runtime"), exist_ok=True)
    open(os.path.join(state, "runtime", "tmp"), "w").write("not a dir")

    res = run_compose(tmp, state, defaults)
    assert res.returncode != 0, "regular file runtime/tmp must fail closed"
    print("non-directory fail-closed ok")
finally:
    shutil.rmtree(tmp, ignore_errors=True)
PY
if command -v node >/dev/null 2>&1; then
  node --test "${REPO_DIR}/services/gateway-image/patches/safe-temp-fallback-dedupe/temp-fallback.test.mjs" \
    || fail "bounded temp-fallback notification test failed"
else
  echo "SKIP: node not installed (skipping safe-temp-fallback-dedupe bounded notification test)"
fi
pass
