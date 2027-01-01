#!/usr/bin/env bash
# Pre-start OpenClaw agent-DB migration initContainer (issue #2156) and
# stale readonly-v2 temp-copy sweep (issue #2155).
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
trap 'rm -f "$out"' EXIT

# shellcheck disable=SC2119  # render chart defaults; helm overrides are written at the call
render > "$out"

python3 - "$out" <<'PY' || fail "default agent-db-migrate render contract failed"
import json, os, shutil, sqlite3, stat, subprocess, sys, tempfile, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
inits = spec["initContainers"]
names = [c["name"] for c in inits]
assert names == ["unpack-pack", "verify-pack", "compose-config", "agent-db-migrate", "sidecar"], names

mig = next(c for c in inits if c["name"] == "agent-db-migrate")
gw = next(c for c in spec["containers"] if c["name"] == "gateway")

# Same image, securityContext, dedicated migration resources, gateway-env, and no K8s API token.
assert mig["image"] == gw["image"], (mig["image"], gw["image"])
assert mig["securityContext"] == gw["securityContext"]
assert mig["resources"]["requests"]["memory"] == "512Mi", mig["resources"]
assert mig["resources"]["limits"]["memory"] == "2Gi", mig["resources"]
assert {"configMapRef": {"name": "gateway-env"}} in mig.get("envFrom", []), mig.get("envFrom")

mounts = {m["mountPath"]: m for m in mig["volumeMounts"]}
# Must mount subPath: runtime (never PVC root at /home/node/.openclaw, which breaks OpenClaw 2026.10.35 #2135).
assert "/home/node/.openclaw" not in mounts, mounts
assert mounts["/home/node/.openclaw/runtime"]["subPath"] == "runtime", mounts["/home/node/.openclaw/runtime"]
assert mounts["/home/node/.openclaw/runtime.update-captures"]["subPath"] == "runtime.update-captures", mounts["/home/node/.openclaw/runtime.update-captures"]
assert mounts["/home/node/.openclaw/runtime.update-captures"].get("readOnly") is not True, mounts["/home/node/.openclaw/runtime.update-captures"]
assert mounts["/axle/policy"].get("readOnly") is True, mounts["/axle/policy"]
assert "subPath" not in mounts["/axle/policy"], "policy must remain a projected mount without subPath"
assert mounts["/home/node/.openclaw/overlay"].get("readOnly") is True, mounts["/home/node/.openclaw/overlay"]
assert "/var/run/secrets/kubernetes.io/serviceaccount" not in mounts, mounts
gw_mounts = {m["mountPath"]: m for m in gw["volumeMounts"]}
assert "/home/node/.openclaw/runtime.update-captures" not in gw_mounts, "gateway container must not mount runtime.update-captures"

env_map = {e["name"]: e for e in mig.get("env", [])}
assert env_map["AXLE_AGENT_DB_MIGRATE_MAX_MINUTES"]["value"] == "45", env_map.get("AXLE_AGENT_DB_MIGRATE_MAX_MINUTES")
assert env_map["AXLE_AGENT_DB_MIGRATE_HEADROOM_MIB"]["value"] == "1024", env_map.get("AXLE_AGENT_DB_MIGRATE_HEADROOM_MIB")
for secret_key in ("GATEWAY_AUTH_TOKEN", "LLM_PROXY_KEY", "MCP_TOKEN"):
    assert secret_key in env_map and "secretKeyRef" in env_map[secret_key].get("valueFrom", {}), secret_key

script = mig["args"][0]
body = script.split("<<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]


def make_db(path, user_version, payload_bytes=4096):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE IF NOT EXISTS kv (k TEXT, v BLOB)")
    con.execute("INSERT INTO kv VALUES ('pad', ?)", (b"x" * payload_bytes,))
    con.execute(f"PRAGMA user_version = {int(user_version)}")
    con.commit()
    con.close()


def read_ver(path):
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        return con.execute("PRAGMA user_version").fetchone()[0]
    finally:
        con.close()


def write_fake_openclaw(bin_path, version_str, action_py):
    code = f"""#!/usr/bin/env python3
import os, sqlite3, sys
args = sys.argv[1:]
if args == ["--version"]:
    print({version_str!r})
    sys.exit(0)
count_file = os.environ.get("FAKE_CALL_LOG")
if count_file:
    with open(count_file, "a", encoding="utf-8") as fh:
        fh.write(" ".join(args) + "\\n")
{action_py}
"""
    open(bin_path, "w", encoding="utf-8").write(code)
    os.chmod(bin_path, 0o755)


def run_migrate(rt, bin_path, extra_env=None):
    env = dict(os.environ)
    env["OPENCLAW_STATE_DIR"] = rt
    env["AXLE_OPENCLAW_BIN"] = bin_path
    env["AXLE_AGENT_DB_MIGRATE_MAX_MINUTES"] = "1"
    env["AXLE_AGENT_DB_MIGRATE_HEADROOM_MIB"] = "1"
    if extra_env:
        env.update(extra_env)
    return subprocess.run([sys.executable, "-c", body], env=env, capture_output=True, text=True)


# 1. Upgrade v21 -> v27 succeeds even when `openclaw doctor --fix --non-interactive` exits 1
#    (container has no systemd/launchd service); stale readonly-v2 temp dirs are swept first;
#    second boot hits stamp and skips doctor.
tmp = tempfile.mkdtemp()
try:
    rt = os.path.join(tmp, "runtime")
    db_main = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
    db_eng = os.path.join(rt, "agents", "engineering", "agent", "openclaw-agent.sqlite")
    make_db(db_main, 21)
    make_db(db_eng, 21)

    stale = os.path.join(rt, "tmp", "openclaw-1000", "openclaw-sqlite-readonly-v2-orphan")
    keep = os.path.join(rt, "tmp", "openclaw-1000", "keep-file")
    os.makedirs(stale, exist_ok=True)
    open(os.path.join(stale, ".fs-safe-copy.tmp"), "wb").write(b"0" * 65536)
    open(keep, "w").write("keep")

    call_log = os.path.join(tmp, "calls.log")
    fake = os.path.join(tmp, "openclaw")
    write_fake_openclaw(
        fake,
        "OpenClaw 2026.10.35 (eff307f)",
        """
import glob
assert args == ["doctor", "--fix", "--non-interactive"], args
for p in glob.glob(os.path.join(os.environ["OPENCLAW_STATE_DIR"], "agents", "*", "agent", "openclaw-agent.sqlite")):
    con = sqlite3.connect(p)
    con.execute("PRAGMA user_version = 27")
    con.commit()
    con.close()
print("Doctor could not complete maintenance. Check the reported service state.")
sys.exit(1)
""",
    )

    res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": str(100 * 1024 * 1024)})
    assert res.returncode == 0, (res.stdout, res.stderr)
    assert not os.path.exists(stale), "stale readonly-v2 dir must be swept"
    assert os.path.isfile(keep), "unrelated runtime/tmp files must stay"
    assert read_ver(db_main) == 27 and read_ver(db_eng) == 27
    stamp = os.path.join(rt, "state", ".agent-db-migrated-2026.10.35")
    assert os.path.isfile(stamp), "stamp missing"
    assert len(open(call_log).read().splitlines()) == 1

    # Second boot: create another stale dir; stamp must skip doctor while still sweeping stale dir.
    stale2 = os.path.join(rt, "tmp", "openclaw-1000", "openclaw-sqlite-readonly-v2-second")
    os.makedirs(stale2, exist_ok=True)
    res2 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": str(100 * 1024 * 1024)})
    assert res2.returncode == 0, (res2.stdout, res2.stderr)
    assert not os.path.exists(stale2), "second boot must still sweep stale readonly-v2 dir"
    assert len(open(call_log).read().splitlines()) == 1, "second boot must skip doctor"
    print("v21->v27 migration + exit-1 tolerance + stamp skip + readonly-v2 sweep ok")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

# 2. Full disk fails with clear free-space message and leaves DBs untouched without calling doctor.
tmp = tempfile.mkdtemp()
try:
    rt = os.path.join(tmp, "runtime")
    db_main = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
    make_db(db_main, 21, payload_bytes=200000)
    call_log = os.path.join(tmp, "calls.log")
    fake = os.path.join(tmp, "openclaw")
    write_fake_openclaw(fake, "OpenClaw 2026.10.35 (eff307f)", "sys.exit(0)")

    res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
    assert res.returncode != 0, "full disk must fail"
    combined = (res.stdout + res.stderr).lower()
    assert "free space" in combined or "insufficient" in combined, combined
    assert not os.path.exists(call_log), "doctor must not run when disk is full"
    assert read_ver(db_main) == 21, "DB must be untouched"
    assert not os.path.exists(os.path.join(rt, "state", ".agent-db-migrated-2026.10.35"))
    print("full disk fail-closed ok")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

# 2b. Free space that covers one DB copy + headroom is no longer enough: capture
#     snapshots every agent DB onto the same PVC, so the precheck requires
#     2 * db_bytes + headroom.
tmp = tempfile.mkdtemp()
try:
    rt = os.path.join(tmp, "runtime")
    db_main = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
    make_db(db_main, 21, payload_bytes=200000)
    db_bytes = os.path.getsize(db_main)
    for suffix in ("-wal", "-shm"):
        cand = db_main + suffix
        if os.path.isfile(cand) and not os.path.islink(cand):
            db_bytes += os.path.getsize(cand)
    headroom = 1 * 1024 * 1024
    # Enough for the old formula (db_bytes + headroom), not enough for 2 * db_bytes + headroom.
    free_bytes = db_bytes + headroom + 4096
    assert free_bytes < (2 * db_bytes) + headroom
    call_log = os.path.join(tmp, "calls.log")
    fake = os.path.join(tmp, "openclaw")
    write_fake_openclaw(fake, "OpenClaw 2026.10.35 (eff307f)", "sys.exit(0)")

    res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": str(free_bytes)})
    assert res.returncode != 0, "single-copy free space must fail the capture-aware precheck"
    combined = res.stdout + res.stderr
    assert "insufficient free space" in combined.lower() or "free space" in combined.lower(), combined
    assert "2 x agent DBs" in combined, combined
    assert not os.path.exists(call_log), "doctor must not run when capture space is missing"
    assert read_ver(db_main) == 21, "DB must be untouched"
    print("capture-aware free-space precheck ok")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

# 3. Mixed PRAGMA user_version after doctor fails closed and writes no stamp.
tmp = tempfile.mkdtemp()
try:
    rt = os.path.join(tmp, "runtime")
    db_main = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
    db_eng = os.path.join(rt, "agents", "engineering", "agent", "openclaw-agent.sqlite")
    make_db(db_main, 21)
    make_db(db_eng, 21)
    fake = os.path.join(tmp, "openclaw")
    write_fake_openclaw(
        fake,
        "OpenClaw 2026.10.35 (eff307f)",
        """
p = os.path.join(os.environ["OPENCLAW_STATE_DIR"], "agents", "main", "agent", "openclaw-agent.sqlite")
con = sqlite3.connect(p)
con.execute("PRAGMA user_version = 27")
con.commit()
con.close()
sys.exit(0)
""",
    )
    res = run_migrate(rt, fake, {"AXLE_AGENT_DB_MIGRATE_FREE_BYTES": str(100 * 1024 * 1024)})
    assert res.returncode != 0, "mixed schema versions must fail closed"
    assert "mixed" in (res.stdout + res.stderr).lower(), (res.stdout, res.stderr)
    assert not os.path.exists(os.path.join(rt, "state", ".agent-db-migrated-2026.10.35"))
    print("mixed schema versions fail-closed ok")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

# 4. Stuck at v21 on 2026.10.35 fails closed and writes no stamp.
tmp = tempfile.mkdtemp()
try:
    rt = os.path.join(tmp, "runtime")
    make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 21)
    fake = os.path.join(tmp, "openclaw")
    write_fake_openclaw(fake, "OpenClaw 2026.10.35 (eff307f)", "sys.exit(0)")
    res = run_migrate(rt, fake, {"AXLE_AGENT_DB_MIGRATE_FREE_BYTES": str(100 * 1024 * 1024)})
    assert res.returncode != 0, "unmigrated v21 DB on 2026.10.35 must fail closed"
    assert not os.path.exists(os.path.join(rt, "state", ".agent-db-migrated-2026.10.35"))
    print("stuck v21 fail-closed ok")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

# 5. Fresh spoke (0 agent DBs) writes stamp cleanly without calling doctor.
tmp = tempfile.mkdtemp()
try:
    rt = os.path.join(tmp, "runtime")
    os.makedirs(rt, exist_ok=True)
    call_log = os.path.join(tmp, "calls.log")
    fake = os.path.join(tmp, "openclaw")
    write_fake_openclaw(fake, "OpenClaw 2026.10.35 (eff307f)", "sys.exit(1)")
    res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log})
    assert res.returncode == 0, (res.stdout, res.stderr)
    assert not os.path.exists(call_log), "fresh spoke must not call doctor"
    assert os.path.isfile(os.path.join(rt, "state", ".agent-db-migrated-2026.10.35"))
    print("fresh spoke ok")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

# 6. Pre-2026.10 OpenClaw (2026.9.5) on v21 DBs skips doctor and writes its own version stamp.
tmp = tempfile.mkdtemp()
try:
    rt = os.path.join(tmp, "runtime")
    make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 21)
    call_log = os.path.join(tmp, "calls.log")
    fake = os.path.join(tmp, "openclaw")
    write_fake_openclaw(fake, "OpenClaw 2026.9.5 (abc1234)", "sys.exit(1)")
    res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log})
    assert res.returncode == 0, (res.stdout, res.stderr)
    assert not os.path.exists(call_log), "2026.9.5 must not run 2026.10 migration"
    assert os.path.isfile(os.path.join(rt, "state", ".agent-db-migrated-2026.9.5"))
    print("pre-2026.10 skip ok")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

# 7. Signal-killed doctor (e.g. SIGKILL / OOM) fails closed even if DBs happen to be v27.
tmp = tempfile.mkdtemp()
try:
    rt = os.path.join(tmp, "runtime")
    make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 27)
    fake = os.path.join(tmp, "openclaw")
    write_fake_openclaw(fake, "OpenClaw 2026.10.35 (eff307f)", "import signal; os.kill(os.getpid(), signal.SIGKILL)")
    res = run_migrate(rt, fake, {"AXLE_AGENT_DB_MIGRATE_FREE_BYTES": str(100 * 1024 * 1024)})
    assert res.returncode != 0, "signal-killed doctor must fail closed"
    assert not os.path.exists(os.path.join(rt, "state", ".agent-db-migrated-2026.10.35"))
    print("signal-killed fail-closed ok")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

# 8. Symlink defense: symlinked readonly-v2 entry is never followed or deleted through target.
tmp = tempfile.mkdtemp()
try:
    rt = os.path.join(tmp, "runtime")
    os.makedirs(os.path.join(rt, "tmp", "openclaw-1000"), exist_ok=True)
    target = os.path.join(tmp, "outside")
    os.makedirs(target, exist_ok=True)
    victim = os.path.join(target, "keep.txt")
    open(victim, "w").write("safe")
    os.symlink(target, os.path.join(rt, "tmp", "openclaw-1000", "openclaw-sqlite-readonly-v2-link"))
    fake = os.path.join(tmp, "openclaw")
    write_fake_openclaw(fake, "OpenClaw 2026.10.35 (eff307f)", "sys.exit(0)")
    res = run_migrate(rt, fake)
    assert res.returncode == 0, (res.stdout, res.stderr)
    assert os.path.isfile(victim), "symlink target must not be deleted"
    print("symlink sweep safety ok")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

# 9. Projected policy mount (..data symlink) + rotated mount + AXLE_REQUIRE_PRE_MIGRATION_CAPTURE
#    default (1) and explicit break-glass override (0).
tmp = tempfile.mkdtemp()
try:
    rt = os.path.join(tmp, "runtime")
    cap_root = rt + ".update-captures"
    os.makedirs(cap_root, mode=0o700, exist_ok=True)
    db_main = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
    make_db(db_main, 21)

    # Projected ConfigMap layout for /axle/policy/policy.json -> ..data/policy.json -> ..2026_.../policy.json
    policy_dir = os.path.join(tmp, "axle-policy")
    v1_dir = os.path.join(policy_dir, "..2026_12_30_00_00_01.1")
    os.makedirs(v1_dir, exist_ok=True)
    policy_sentinel = "SECRET_POLICY_RULE_SENTINEL_CHART_TEST"
    open(os.path.join(v1_dir, "policy.json"), "w", encoding="utf-8").write(json.dumps({"rule": policy_sentinel}))
    os.symlink("..2026_12_30_00_00_01.1", os.path.join(policy_dir, "..data"))
    os.symlink("..data/policy.json", os.path.join(policy_dir, "policy.json"))

    env_log = os.path.join(tmp, "env.log")
    fake = os.path.join(tmp, "openclaw")
    write_fake_openclaw(
        fake,
        "OpenClaw 2026.10.35 (eff307f)",
        """
import glob, json, os, uuid
req = os.environ.get("AXLE_REQUIRE_PRE_MIGRATION_CAPTURE", "")
with open(os.environ["FAKE_ENV_LOG"], "a", encoding="utf-8") as fh:
    fh.write(req + "\\n")
policy_path = os.path.join(os.environ["FAKE_POLICY_DIR"], "policy.json")
real_before = os.path.realpath(policy_path)
if os.environ.get("FAKE_SIMULATE_ROTATION") == "1":
    v2_dir = os.path.join(os.environ["FAKE_POLICY_DIR"], "..2026_12_30_00_00_02.2")
    os.makedirs(v2_dir, exist_ok=True)
    open(os.path.join(v2_dir, "policy.json"), "w", encoding="utf-8").write(open(policy_path, encoding="utf-8").read())
    tmp_link = os.path.join(os.environ["FAKE_POLICY_DIR"], "..data_tmp")
    os.symlink("..2026_12_30_00_00_02.2", tmp_link)
    os.replace(tmp_link, os.path.join(os.environ["FAKE_POLICY_DIR"], "..data"))
real_after = os.path.realpath(policy_path)
if req == "1" and real_after != real_before:
    print(f"Pre-migration original state capture failed: Cannot capture required config file {policy_path}: include alias changed during capture. State repair has not started.", file=sys.stderr)
    sys.exit(1)
cap_dir = os.environ["OPENCLAW_STATE_DIR"] + ".update-captures"
run_dir = os.path.join(cap_dir, f"doctor-{uuid.uuid4()}")
os.makedirs(run_dir, mode=0o700, exist_ok=True)
with open(os.path.join(run_dir, "manifest.json"), "w", encoding="utf-8") as fh:
    json.dump({"policyCanonicalPath": real_after}, fh)
for p in glob.glob(os.path.join(os.environ["OPENCLAW_STATE_DIR"], "agents", "*", "agent", "openclaw-agent.sqlite")):
    con = sqlite3.connect(p)
    con.execute("PRAGMA user_version = 27")
    con.commit()
    con.close()
sys.exit(0)
""",
    )

    base_env = {
        "FAKE_ENV_LOG": env_log,
        "FAKE_POLICY_DIR": policy_dir,
        "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": str(100 * 1024 * 1024),
    }

    # 9a. Mid-capture ..data rotation fails closed with default AXLE_REQUIRE_PRE_MIGRATION_CAPTURE=1.
    res_rot = run_migrate(rt, fake, {**base_env, "FAKE_SIMULATE_ROTATION": "1"})
    assert res_rot.returncode != 0, "mid-capture rotation must fail closed"
    assert "include alias changed during capture" in (res_rot.stdout + res_rot.stderr)
    assert policy_sentinel not in (res_rot.stdout + res_rot.stderr), "policy contents must not leak"
    assert read_ver(db_main) == 21, "DB must stay at v21 when capture fails"
    assert not os.path.exists(os.path.join(rt, "state", ".agent-db-migrated-2026.10.35"))

    # 9b. Retry after mount settles succeeds and records canonical rotated policy path.
    res_ok = run_migrate(rt, fake, base_env)
    assert res_ok.returncode == 0, (res_ok.stdout, res_ok.stderr)
    assert read_ver(db_main) == 27
    assert os.path.isfile(os.path.join(rt, "state", ".agent-db-migrated-2026.10.35"))
    manifests = [
        os.path.join(cap_root, d, "manifest.json")
        for d in os.listdir(cap_root)
        if os.path.isfile(os.path.join(cap_root, d, "manifest.json"))
    ]
    assert len(manifests) == 1, manifests
    manifest = json.load(open(manifests[0], encoding="utf-8"))
    assert "..2026_12_30_00_00_02.2" in manifest["policyCanonicalPath"], manifest

    # 9c. Default env passed to doctor is "1", and explicit "0" break-glass override is preserved.
    assert open(env_log, encoding="utf-8").read().splitlines() == ["1", "1"]
    os.remove(os.path.join(rt, "state", ".agent-db-migrated-2026.10.35"))
    res_bg = run_migrate(rt, fake, {**base_env, "AXLE_REQUIRE_PRE_MIGRATION_CAPTURE": "0"})
    assert res_bg.returncode == 0, (res_bg.stdout, res_bg.stderr)
    assert open(env_log, encoding="utf-8").read().splitlines() == ["1", "1", "0"]
    print("projected policy mount + rotation + require-capture env ok")
finally:
    shutil.rmtree(tmp, ignore_errors=True)
PY

# Disabled gate omits the init container.
render --set gateway.agentDbMigrate.enabled=false > "$out"
python3 - "$out" <<'PY' || fail "disabled agentDbMigrate still rendered init container"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
names = [c["name"] for c in dep["spec"]["template"]["spec"]["initContainers"]]
assert names == ["unpack-pack", "verify-pack", "compose-config", "sidecar"], names
print("disabled gate ok")
PY

# Custom maxMinutes and minFreeHeadroomMiB render cleanly; invalid bounds fail schema.
render --set gateway.agentDbMigrate.maxMinutes=90 --set gateway.agentDbMigrate.minFreeHeadroomMiB=2048 > "$out"
python3 - "$out" <<'PY' || fail "custom agentDbMigrate values did not render"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
mig = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "agent-db-migrate")
env_map = {e["name"]: e["value"] for e in mig["env"] if "value" in e}
assert env_map["AXLE_AGENT_DB_MIGRATE_MAX_MINUTES"] == "90", env_map
assert env_map["AXLE_AGENT_DB_MIGRATE_HEADROOM_MIB"] == "2048", env_map
print("custom overrides ok")
PY

! render --set gateway.agentDbMigrate.maxMinutes=0 >/dev/null 2>&1 || fail "maxMinutes=0 accepted"
! render --set gateway.agentDbMigrate.maxMinutes=181 >/dev/null 2>&1 || fail "maxMinutes=181 accepted"
! render --set gateway.agentDbMigrate.minFreeHeadroomMiB=-1 >/dev/null 2>&1 || fail "negative headroom accepted"

pass
