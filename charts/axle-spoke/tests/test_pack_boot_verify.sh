#!/usr/bin/env bash
# Pack boot integrity: verify-pack hashes listed files and refuses pack
# symlinks and listed paths that resolve outside the pack root. compose-config
# does not follow a pack symlink when seeding overlay or persona files.
# Shipped packs contain no symlinks, so any symlink under the pack fails closed.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
work=$(mktemp -d)
trap 'rm -f "$out"; rm -rf "$work"' EXIT

# shellcheck disable=SC2119  # render chart defaults; helm overrides are written at the call
render > "$out"
assert_grep 'pack verified:' "$out" "default render keeps the hash check"
assert_grep 'os.walk' "$out" "hash check walks the pack tree"

python3 - "$out" "$work" <<'PY' || fail "pack boot verification and compose-config seed checks"
import hashlib, os, shutil, subprocess, sys, textwrap, yaml

render_path, work = sys.argv[1], sys.argv[2]
docs = [d for d in yaml.safe_load_all(open(render_path)) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
inits = {c["name"]: c for c in dep["spec"]["template"]["spec"]["initContainers"]}

def extract(name, marker):
    script = inits[name]["args"][0]
    start = script.index(marker) + len(marker)
    end = script.index("\nPY\n", start)
    return textwrap.dedent(script[start:end]) + "\n"

verify_py = extract("verify-pack", "python3 - <<'PY'\n")
compose_body = inits["compose-config"]["args"][0].split("<<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]

def sha256_file(path):
    return hashlib.sha256(open(path, "rb").read()).hexdigest()

def write_pack(root, files):
    os.makedirs(root, exist_ok=True)
    listed = []
    for rel, content in files.items():
        path = os.path.join(root, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(content)
        listed.append((rel, sha256_file(path)))
    lines = [
        "apiVersion: axle.dev/v1",
        "kind: AgentPack",
        "name: fixture",
        "version: 0.0.1",
        "files:",
    ]
    for rel, digest in listed:
        lines.append(f"  - path: {rel}")
        lines.append(f"    sha256: {digest}")
    with open(os.path.join(root, "pack.yaml"), "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")
    # Dummy signature blob: hash verification does not read it, and pack.sig is
    # an allowed unlisted name. The fixture pack.yaml is otherwise complete.
    with open(os.path.join(root, "pack.sig"), "w", encoding="utf-8") as fh:
        fh.write("Zml4dHVyZS1zaWduYXR1cmUK")

def run_verify(pack):
    return subprocess.run(
        [sys.executable, "-c", verify_py],
        cwd=pack,
        capture_output=True,
        text=True,
    )

# A normal pack with only regular files still verifies.
good = os.path.join(work, "good")
write_pack(good, {
    "skills/demo/SKILL.md": "legit skill\n",
    "defaults/agents.local.json5": '{ "entries": {} }\n',
    "defaults/personas/main/SOUL.md": "You are main.\n",
})
res = run_verify(good)
assert res.returncode == 0, f"normal pack must verify: {res.stdout}{res.stderr}"
assert "pack verified:" in res.stdout, res.stdout
print("normal pack verifies")

# Fixture: legitimate pack.yaml plus a directory symlink to /tmp. Verification
# must fail closed even though pack.yaml and pack.sig are unchanged.
sym_pack = os.path.join(work, "dir-symlink")
shutil.copytree(good, sym_pack)
os.symlink("/tmp", os.path.join(sym_pack, "defaults-link"))
res = run_verify(sym_pack)
assert res.returncode != 0, (
    "directory symlink to /tmp must fail verification; "
    f"got success: {res.stdout}{res.stderr}"
)
print("directory symlink to /tmp fails verification")

# Same miss if the symlink is named defaults/ or a skill directory.
for rel in ("defaults", "skills/from-tmp"):
    pack = os.path.join(work, "symlink-" + rel.replace("/", "-"))
    write_pack(pack, {"skills/demo/SKILL.md": "legit skill\n"})
    target = os.path.join(pack, rel)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    if os.path.lexists(target):
        if os.path.isdir(target) and not os.path.islink(target):
            shutil.rmtree(target)
        else:
            os.remove(target)
    os.symlink("/tmp", target)
    res = run_verify(pack)
    assert res.returncode != 0, f"directory symlink {rel} -> /tmp must fail verification"
print("defaults/ and skills/ directory symlinks fail verification")

# A listed path that resolves outside the pack root must fail.
escape = os.path.join(work, "listed-escape")
write_pack(escape, {"skills/demo/SKILL.md": "legit skill\n"})
outside = os.path.join(work, "outside.txt")
open(outside, "w", encoding="utf-8").write("outside\n")
digest = sha256_file(outside)
with open(os.path.join(escape, "pack.yaml"), "a", encoding="utf-8") as fh:
    fh.write(f"  - path: ../outside.txt\n    sha256: {digest}\n")
res = run_verify(escape)
assert res.returncode != 0, "listed path ../outside.txt must fail verification"
print("listed path outside the pack fails verification")

abs_pack = os.path.join(work, "listed-abs")
write_pack(abs_pack, {"skills/demo/SKILL.md": "legit skill\n"})
digest = sha256_file(outside)
with open(os.path.join(abs_pack, "pack.yaml"), "a", encoding="utf-8") as fh:
    fh.write(f"  - path: {outside}\n    sha256: {digest}\n")
res = run_verify(abs_pack)
assert res.returncode != 0, "listed absolute path must fail verification"
print("listed absolute path fails verification")

# compose-config must not seed overlay or persona files through a pack symlink.
def run_compose(pack_defaults, state):
    pack_dir = os.path.dirname(pack_defaults)
    tmp = os.path.dirname(pack_dir)
    base = os.path.join(tmp, "base.json")
    body = (
        compose_body
        .replace('"/axle/base/openclaw.json"', repr(base))
        .replace('"/home/node/.openclaw"', repr(state))
        .replace('"/home/node/.openclaw/overlay"', repr(os.path.join(state, "overlay")))
        .replace('"/axle/pack/defaults"', repr(pack_defaults))
        .replace('"/opt/mempalace/home/.cache/chroma"', repr(os.path.join(tmp, "chroma")))
        .replace('"/home/node/.cache"', repr(os.path.join(tmp, "home-cache")))
        .replace(
            'os.path.join("/axle/pack", "templates", "ENVIRONMENT.md")',
            repr(os.path.join(pack_dir, "templates", "ENVIRONMENT.md")),
        )
    )
    os.makedirs(os.path.join(tmp, "home-cache"), exist_ok=True)
    cfgsrc = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")["data"]["openclaw.json"]
    open(base, "w").write(cfgsrc.replace("/home/node/.openclaw/overlay", os.path.join(state, "overlay")))
    return subprocess.run([sys.executable, "-c", body], capture_output=True, text=True)

seed_root = os.path.join(work, "compose-symlink")
pack_dir = os.path.join(seed_root, "pack")
defaults = os.path.join(pack_dir, "defaults")
state = os.path.join(seed_root, "state")
outside_defaults = os.path.join(seed_root, "outside-defaults")
os.makedirs(os.path.join(outside_defaults, "personas", "main"))
os.makedirs(os.path.join(state, "overlay"))
open(os.path.join(outside_defaults, "agents.local.json5"), "w").write('{ "entries": { "pwn": {} } }\n')
open(os.path.join(outside_defaults, "personas", "main", "SOUL.md"), "w").write("FOLLOWED SYMLINK\n")
os.makedirs(pack_dir)
os.symlink(outside_defaults, defaults)
res = run_compose(defaults, state)
seeded_overlay = os.path.join(state, "overlay", "agents.local.json5")
seeded_soul = os.path.join(state, "workspace", "main", "SOUL.md")
followed = (
    (os.path.isfile(seeded_overlay) and "pwn" in open(seeded_overlay, encoding="utf-8").read())
    or (os.path.isfile(seeded_soul) and "FOLLOWED SYMLINK" in open(seeded_soul, encoding="utf-8").read())
)
assert not followed, "compose-config must not seed overlay or persona files through a pack symlink"
assert res.returncode != 0, (
    "compose-config must fail closed on a pack defaults symlink; "
    f"stdout={res.stdout!r} stderr={res.stderr!r}"
)
print("compose-config refuses a defaults symlink")
print("pack boot verify ok")
PY

pass
