#!/usr/bin/env bash
# Gateway temp root (issue #56): OpenClaw 2026.10.35 prefers /tmp/openclaw and
# rejects a group/world-writable ancestor without the sticky bit. The kube
# emptyDir at /tmp is 0777 and not sticky, so a healthy startup used to log the
# same safe fallback hundreds of times. Point the gateway (and agent-db-migrate)
# at the private 0700 runtime temp directory from the first probe.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
hub_out=$(mktemp)
trap 'rm -f "$out" "$hub_out"' EXIT

# shellcheck disable=SC2119  # render chart defaults; helm overrides are written at the call
render > "$out"
render --set tenant.slug=hub --set hub.enabled=true --set tenant.gsaEmail=hub-gateway@example-project.iam.gserviceaccount.com \
  --set secrets.cluster.name=axle --set secrets.cluster.location=us-central1 --set secrets.cluster.projectId=example-project \
  --set sidecar.identity.workloadPool=example-project.svc.id.goog > "$hub_out"

python3 - "$out" "$hub_out" <<'PY' || fail "gateway TMPDIR and private /tmp mount contract failed"
import os, stat, sys, tempfile, yaml

PRIVATE_TMP = "/home/node/.openclaw/runtime/tmp"


def load(path):
    return [d for d in yaml.safe_load_all(open(path)) if d]


def check_render(docs, label):
    env = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "gateway-env")["data"]
    assert env["TMPDIR"] == PRIVATE_TMP, f"{label}: gateway TMPDIR must be the private runtime temp, got {env.get('TMPDIR')!r}"
    assert env["OPENCLAW_STATE_DIR"] == "/home/node/.openclaw/runtime", env["OPENCLAW_STATE_DIR"]

    dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
    spec = dep["spec"]["template"]["spec"]
    by_name = {c["name"]: c for c in spec["containers"] + spec.get("initContainers", [])}

    def tmp_mount(container):
        mounts = [m for m in container.get("volumeMounts", []) if m["mountPath"] == "/tmp"]
        assert len(mounts) == 1, f"{label}: {container['name']} must mount /tmp once, got {mounts}"
        return mounts[0]

    for name in ("gateway", "agent-db-migrate"):
        if name not in by_name:
            continue
        mount = tmp_mount(by_name[name])
        assert mount.get("name") == "state", f"{label}: {name} /tmp must come from the state volume, got {mount}"
        assert mount.get("subPath") == "runtime/tmp", f"{label}: {name} /tmp must be runtime/tmp, got {mount}"
        assert mount.get("readOnly") is not True, f"{label}: {name} /tmp must be writable"

    # Other containers keep a bounded emptyDir; isolation of /tmp is unchanged for them.
    vols = {v["name"]: v for v in spec["volumes"]}
    for name in ("compose-config", "sidecar"):
        if name not in by_name:
            continue
        mount = tmp_mount(by_name[name])
        vol = vols.get(mount.get("name"))
        assert vol and "emptyDir" in vol, f"{label}: {name} keeps an emptyDir /tmp, got {mount}"

    assert "emptyDir" in vols["tmp"], f"{label}: emptyDir tmp volume must remain for non-gateway containers"
    gw = by_name["gateway"]
    runtime = next(m for m in gw["volumeMounts"] if m["mountPath"] == "/home/node/.openclaw/runtime")
    assert runtime.get("subPath") == "runtime", runtime
    print(f"{label}: rendered TMPDIR and private /tmp mount ok")


check_render(load(sys.argv[1]), "spoke")
check_render(load(sys.argv[2]), "hub")

# Prepared private directory: 0700, writable, ancestors not group/world-writable without sticky.
work = tempfile.mkdtemp()
try:
    runtime = os.path.join(work, "runtime")
    private = os.path.join(runtime, "tmp")
    os.makedirs(private, mode=0o700)
    os.chmod(runtime, 0o750)
    os.chmod(private, 0o700)
    st = os.lstat(private)
    assert stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode)
    assert stat.S_IMODE(st.st_mode) == 0o700
    probe = os.path.join(private, "write-probe")
    open(probe, "w").write("ok")
    os.remove(probe)

    def ancestors_safe(root):
        directory = os.path.dirname(os.path.realpath(root))
        while True:
            mode = os.lstat(directory).st_mode
            if (mode & 0o022) and not (mode & 0o1000):
                return False
            parent = os.path.dirname(directory)
            if parent == directory:
                return True
            directory = parent

    preferred = os.path.join(private, "openclaw")
    os.makedirs(preferred, mode=0o700)
    assert ancestors_safe(preferred), "private runtime temp must be a safe ancestor for /tmp/openclaw"
    print("private temp directory mode and ancestors ok")
finally:
    import shutil
    shutil.rmtree(work, ignore_errors=True)
PY

# Live OpenClaw resolver: with the private directory as /tmp, repeated probes
# emit no fallback warning. The previous emptyDir layout repeats the warning.
# Hard failure is preserved when neither root is safe.
node_bin=$(command -v node || true)
dist=${OPENCLAW_DIST:-}
if [ -z "$dist" ] && [ -f "$REPO_DIR/services/gateway-image/openclaw/dist/tmp-openclaw-dir-B9FzDXh2.mjs" ]; then
  dist="$REPO_DIR/services/gateway-image/openclaw/dist"
fi

if [ -z "$node_bin" ] || [ -z "$dist" ] || [ ! -f "$dist/tmp-openclaw-dir-B9FzDXh2.mjs" ]; then
  echo "SKIP: OpenClaw dist not available for live temp-root probe (set OPENCLAW_DIST)"
else
  fs_safe=""
  if [ -d "$(dirname "$dist")/node_modules/@openclaw/fs-safe" ]; then
    fs_safe="$(dirname "$dist")/node_modules/@openclaw/fs-safe"
  fi
  OPENCLAW_DIST="$dist" FS_SAFE="$fs_safe" "$node_bin" --input-type=module <<'JS' || fail "OpenClaw temp-root integration probe failed"
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const dist = process.env.OPENCLAW_DIST;
const pkgRoot = path.dirname(dist);
const fsSafe = process.env.FS_SAFE;
const hostTmp = fs.realpathSync("/tmp");
if (fsSafe) {
  const dest = path.join(pkgRoot, "node_modules", "@openclaw", "fs-safe");
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try { fs.symlinkSync(fsSafe, dest); } catch (err) {
    if (!fs.existsSync(dest)) throw err;
  }
}
createRequire(path.join(pkgRoot, "package.json")).resolve("@openclaw/fs-safe/secure-temp-root");

const mod = await import(pathToFileURL(path.join(dist, "tmp-openclaw-dir-B9FzDXh2.mjs")).href);
const resolve = mod.n;
if (typeof resolve !== "function") throw new Error("OpenClaw temp-root export n is missing");

function makeTree() {
  const work = fs.mkdtempSync(path.join(hostTmp, "axle-gw-tmp-"));
  const unsafe = path.join(work, "unsafe-tmp");
  const runtime = path.join(work, "runtime");
  const privateTmp = path.join(runtime, "tmp");
  fs.mkdirSync(unsafe, { recursive: true });
  fs.chmodSync(unsafe, 0o777);
  fs.mkdirSync(privateTmp, { recursive: true });
  fs.chmodSync(runtime, 0o750);
  fs.chmodSync(privateTmp, 0o700);
  return { work, unsafe, runtime, privateTmp };
}

function probe(preferredParent, stateDir, n) {
  const warnings = [];
  const roots = [];
  for (let i = 0; i < n; i++) {
    roots.push(resolve({
      stateDir,
      preferredDir: path.join(preferredParent, "openclaw"),
      warn: (msg) => warnings.push(String(msg)),
    }));
  }
  return { roots, warnings };
}

{
  const { work, unsafe, runtime } = makeTree();
  try {
    const { warnings } = probe(unsafe, runtime, 25);
    if (warnings.length < 2) {
      throw new Error(`unsafe emptyDir layout must repeat the fallback warning, got ${warnings.length}`);
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

{
  const { work, runtime, privateTmp } = makeTree();
  const prevTmp = process.env.TMPDIR;
  try {
    process.env.TMPDIR = privateTmp;
    process.env.OPENCLAW_STATE_DIR = runtime;
    const { roots, warnings } = probe(privateTmp, runtime, 25);
    if (warnings.length !== 0) {
      throw new Error(`private temp layout must emit no fallback warning, got ${warnings.length}: ${warnings[0]}`);
    }
    const uniq = [...new Set(roots)];
    if (uniq.length !== 1 || !uniq[0].startsWith(privateTmp + path.sep)) {
      throw new Error(`private temp layout must stay under ${privateTmp}, got ${uniq}`);
    }
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
    fs.rmSync(work, { recursive: true, force: true });
  }
}

{
  const { work, unsafe, runtime } = makeTree();
  const bad = path.join(work, "bad-runtime");
  fs.mkdirSync(path.join(bad, "tmp"), { recursive: true });
  fs.chmodSync(bad, 0o777);
  fs.chmodSync(path.join(bad, "tmp"), 0o777);
  let failed = false;
  try {
    resolve({ stateDir: bad, preferredDir: path.join(unsafe, "openclaw") });
  } catch (err) {
    failed = /No safe OpenClaw temp root is available/.test(String(err));
    if (!failed) throw err;
  }
  fs.rmSync(work, { recursive: true, force: true });
  if (!failed) throw new Error("missing safe directory must fail closed");
}

console.log("OpenClaw live temp-root probe ok");
JS
fi

pass
