#!/usr/bin/env bash
# Pre-start OpenClaw agent-DB migration initContainer and stale readonly-v2 temp-copy sweep.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
trap 'rm -f "$out"' EXIT

# shellcheck disable=SC2119  # render chart defaults; helm overrides are written at the call
render > "$out"

VERIFIER_SRC="${CHART_DIR}/files/agent-db-migrate/stamp_verify.py"

python3 - "$out" "$VERIFIER_SRC" <<'PY' || fail "default agent-db-migrate render/behavior contract failed"
import json, os, shutil, sqlite3, subprocess, sys, tempfile, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
verifier_src = open(sys.argv[2], encoding="utf-8").read()

dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
inits = spec["initContainers"]
names = [c["name"] for c in inits]
assert names == ["unpack-pack", "verify-pack", "compose-config", "agent-db-migrate", "sidecar"], names

mig = next(c for c in inits if c["name"] == "agent-db-migrate")
gw = next(c for c in spec["containers"] if c["name"] == "gateway")
sidecar = next(c for c in inits if c["name"] == "sidecar")

# Same image, securityContext, dedicated migration resources, gateway-env, and no K8s API token.
assert mig["image"] == gw["image"], (mig["image"], gw["image"])
assert mig["securityContext"] == gw["securityContext"]
assert mig["resources"]["requests"]["memory"] == "512Mi", mig["resources"]
assert mig["resources"]["limits"]["memory"] == "2Gi", mig["resources"]
assert {"configMapRef": {"name": "gateway-env"}} in mig.get("envFrom", []), mig.get("envFrom")

mounts = {m["mountPath"]: m for m in mig["volumeMounts"]}
# Must mount subPath: runtime (never PVC root at /home/node/.openclaw, which breaks OpenClaw 2026.10.35).
assert "/home/node/.openclaw" not in mounts, mounts
assert mounts["/home/node/.openclaw/runtime"]["subPath"] == "runtime", mounts["/home/node/.openclaw/runtime"]
assert mounts["/home/node/.openclaw/overlay"].get("readOnly") is True, mounts["/home/node/.openclaw/overlay"]
assert "/var/run/secrets/kubernetes.io/serviceaccount" not in mounts, mounts

env_map = {e["name"]: e for e in mig.get("env", [])}
assert env_map["AXLE_AGENT_DB_MIGRATE_MAX_MINUTES"]["value"] == "45", env_map.get("AXLE_AGENT_DB_MIGRATE_MAX_MINUTES")
assert env_map["AXLE_AGENT_DB_MIGRATE_HEADROOM_MIB"]["value"] == "1024", env_map.get("AXLE_AGENT_DB_MIGRATE_HEADROOM_MIB")
for secret_key in ("GATEWAY_AUTH_TOKEN", "LLM_PROXY_KEY", "MCP_TOKEN"):
    assert secret_key in env_map and "secretKeyRef" in env_map[secret_key].get("valueFrom", {}), secret_key

# Track verifier ConfigMap contract separately so behavioral repros also execute before wiring.
render_errors = []
cm_mig = next((d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "agent-db-migrate"), None)
if cm_mig is None:
    render_errors.append("ConfigMap/agent-db-migrate missing")
    cm_verifier_text = verifier_src
else:
    cm_verifier_text = cm_mig.get("data", {}).get("stamp_verify.py", "")
    if cm_verifier_text.rstrip("\n") != verifier_src.rstrip("\n"):
        render_errors.append("ConfigMap/agent-db-migrate data['stamp_verify.py'] does not match source file")
    cm_size = len(json.dumps(cm_mig))
    if cm_size >= 256 * 1024:
        render_errors.append(f"ConfigMap/agent-db-migrate serialized size {cm_size} bytes exceeds 256 KiB budget")

v_mount = mounts.get("/axle/agent-db-migrate")
if v_mount is None or v_mount.get("name") != "agent-db-migrate" or v_mount.get("readOnly") is not True:
    render_errors.append(f"agent-db-migrate must mount ConfigMap volume readOnly at /axle/agent-db-migrate, got {v_mount!r}")
if any(m.get("name") == "agent-db-migrate" or m.get("mountPath") == "/axle/agent-db-migrate" for m in gw.get("volumeMounts", [])):
    render_errors.append("gateway container must not mount agent-db-migrate verifier volume")
if any(m.get("name") == "agent-db-migrate" or m.get("mountPath") == "/axle/agent-db-migrate" for m in sidecar.get("volumeMounts", [])):
    render_errors.append("sidecar container must not mount agent-db-migrate verifier volume")
if env_map.get("AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA", {}).get("value") != "27":
    render_errors.append(
        f"AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA must default to '27', got {env_map.get('AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA')!r}"
    )

# Prepare a read-only verifier directory matching the pod's read-only ConfigMap mount.
verifier_dir = os.path.realpath(tempfile.mkdtemp())
verifier_file = os.path.join(verifier_dir, "stamp_verify.py")
with open(verifier_file, "w", encoding="utf-8") as fh:
    fh.write(cm_verifier_text)
os.chmod(verifier_file, 0o444)
os.chmod(verifier_dir, 0o555)

script = mig["args"][0]
body = script.split("<<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]


def make_tmp():
    return os.path.realpath(tempfile.mkdtemp())


def make_db(path, user_version, payload_bytes=4096):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE IF NOT EXISTS kv (k TEXT, v BLOB)")
    con.execute("INSERT INTO kv VALUES ('pad', ?)", (b"x" * payload_bytes,))
    con.execute(f"PRAGMA user_version = {int(user_version)}")
    con.commit()
    con.close()


def make_wal_db(path, main_ver, wal_ver):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    src = path + ".live"
    con = sqlite3.connect(src)
    con.execute("PRAGMA journal_mode = WAL")
    con.execute("PRAGMA wal_autocheckpoint = 0")
    con.execute("CREATE TABLE IF NOT EXISTS kv (k TEXT, v BLOB)")
    con.execute(f"PRAGMA user_version = {int(main_ver)}")
    con.commit()
    con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    con.execute("INSERT INTO kv VALUES ('wal', ?)", (b"w" * 20000,))
    con.execute(f"PRAGMA user_version = {int(wal_ver)}")
    con.commit()
    shutil.copy(src, path)
    shutil.copy(src + "-wal", path + "-wal")
    con.close()
    for suffix in ("", "-wal", "-shm"):
        cand = src + suffix
        if os.path.exists(cand):
            os.unlink(cand)
    assert os.path.isfile(path + "-wal") and os.path.getsize(path + "-wal") > 0


def read_ver(path):
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        return con.execute("PRAGMA user_version").fetchone()[0]
    finally:
        con.close()


def write_stamp(rt, ver, record, raw=None):
    path = os.path.join(rt, "state", f".agent-db-migrated-{ver}")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(raw if raw is not None else json.dumps(record))
    return path


def read_stamp(rt, ver="2026.10.35"):
    path = os.path.join(rt, "state", f".agent-db-migrated-{ver}")
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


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
    with open(bin_path, "w", encoding="utf-8") as fh:
        fh.write(code)
    os.chmod(bin_path, 0o755)


def call_count(call_log):
    if not os.path.exists(call_log):
        return 0
    return len(open(call_log, encoding="utf-8").read().splitlines())


def run_migrate(rt, bin_path, extra_env=None):
    env = dict(os.environ)
    env["OPENCLAW_STATE_DIR"] = rt
    env["AXLE_OPENCLAW_BIN"] = bin_path
    env["AXLE_AGENT_DB_MIGRATE_MAX_MINUTES"] = "1"
    env["AXLE_AGENT_DB_MIGRATE_HEADROOM_MIB"] = "1"
    env["AXLE_AGENT_DB_MIGRATE_VERIFIER_DIR"] = verifier_dir
    env["AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA"] = "27"
    if extra_env:
        env.update(extra_env)
    return subprocess.run([sys.executable, "-c", body], env=env, capture_output=True, text=True)


def bump_all_to(version, exit_code=0, message=""):
    msg = f"print({message!r})\n" if message else ""
    return f"""
import glob
assert args == ["doctor", "--fix", "--non-interactive"], args
for p in glob.glob(os.path.join(os.environ["OPENCLAW_STATE_DIR"], "agents", "*", "agent", "openclaw-agent.sqlite")):
    con = sqlite3.connect(p)
    con.execute("PRAGMA user_version = {int(version)}")
    con.commit()
    con.close()
{msg}sys.exit({int(exit_code)})
"""


FREE_OK = {"AXLE_AGENT_DB_MIGRATE_FREE_BYTES": str(100 * 1024 * 1024)}
VER = "2026.10.35"
STAMP_NAME = f".agent-db-migrated-{VER}"
failures = list(render_errors)


def check(name, fn):
    try:
        fn()
        print(f"{name} ok")
    except Exception as exc:
        failures.append(f"{name}: {exc}")
        print(f"FAIL {name}: {exc}")


try:
    # 1. Upgrade v21 -> v27 succeeds when `openclaw doctor --fix --non-interactive` exits 1
    #    (container has no systemd/launchd service) and DBs independently verify at v27;
    #    stale readonly-v2 temp dirs are swept first; second boot re-verifies and skips doctor.
    def test_v21_to_v27_exit1_and_good_restart():
        tmp = make_tmp()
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
            open(keep, "w", encoding="utf-8").write("keep")

            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(
                fake,
                f"OpenClaw {VER} (eff307f)",
                bump_all_to(27, exit_code=1, message="Doctor could not complete maintenance. Check the reported service state."),
            )

            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res.returncode == 0, (res.stdout, res.stderr)
            assert not os.path.exists(stale), "stale readonly-v2 dir must be swept"
            assert os.path.isfile(keep), "unrelated runtime/tmp files must stay"
            assert read_ver(db_main) == 27 and read_ver(db_eng) == 27
            stamp = read_stamp(rt, VER)
            assert stamp["openclawVersion"] == VER and stamp["schemaVersion"] == 27 and stamp["dbCount"] == 2
            assert stamp["doctorExitCode"] == 1 and "skipped" not in stamp, stamp
            assert call_count(call_log) == 1

            # Second boot: create another stale dir; verified stamp skips doctor while sweeping stale dir.
            stale2 = os.path.join(rt, "tmp", "openclaw-1000", "openclaw-sqlite-readonly-v2-second")
            os.makedirs(stale2, exist_ok=True)
            res2 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res2.returncode == 0, (res2.stdout, res2.stderr)
            assert not os.path.exists(stale2), "second boot must still sweep stale readonly-v2 dir"
            assert call_count(call_log) == 1, "second boot must skip doctor when stamp and DBs verify"
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("v21->v27 migration + exit-1 tolerance + verified stamp reuse + readonly-v2 sweep", test_v21_to_v27_exit1_and_good_restart)

    # 2. Full disk fails with clear free-space message and leaves DBs and existing stamp untouched.
    def test_full_disk():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db_main = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db_main, 21, payload_bytes=200000)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")

            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res.returncode != 0, "full disk must fail"
            combined = (res.stdout + res.stderr).lower()
            assert "free space" in combined or "insufficient" in combined, combined
            assert not os.path.exists(call_log), "doctor must not run when disk is full"
            assert read_ver(db_main) == 21, "DB must be untouched"
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("full disk fail-closed", test_full_disk)

    # 3. Mixed PRAGMA user_version after doctor fails closed and writes no stamp.
    def test_mixed_versions():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 21)
            make_db(os.path.join(rt, "agents", "engineering", "agent", "openclaw-agent.sqlite"), 21)
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(
                fake,
                f"OpenClaw {VER} (eff307f)",
                """
p = os.path.join(os.environ["OPENCLAW_STATE_DIR"], "agents", "main", "agent", "openclaw-agent.sqlite")
con = sqlite3.connect(p)
con.execute("PRAGMA user_version = 27")
con.commit()
con.close()
sys.exit(0)
""",
            )
            res = run_migrate(rt, fake, FREE_OK)
            assert res.returncode != 0, "mixed schema versions must fail closed"
            assert "mixed" in (res.stdout + res.stderr).lower(), (res.stdout, res.stderr)
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("mixed schema versions fail-closed", test_mixed_versions)

    # 4. Stuck at v21 on 2026.10.35 fails closed and writes no stamp.
    def test_stuck_v21():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 21)
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res = run_migrate(rt, fake, FREE_OK)
            assert res.returncode != 0, "unmigrated v21 DB on 2026.10.35 must fail closed"
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("stuck v21 fail-closed", test_stuck_v21)

    # 5. v26 without progress fails closed on both exit 0 and exit 1, writing no stamp.
    def test_v26_no_progress():
        for code in (0, 1):
            tmp = make_tmp()
            try:
                rt = os.path.join(tmp, "runtime")
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 26)
                make_db(os.path.join(rt, "agents", "helper", "agent", "openclaw-agent.sqlite"), 26)
                fake = os.path.join(tmp, "openclaw")
                write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", f"sys.exit({code})")
                res = run_migrate(rt, fake, FREE_OK)
                assert res.returncode != 0, f"v26 without progress (exit {code}) must fail closed: {res.stdout} {res.stderr}"
                assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME)), f"stamp must not be written for v26 (exit {code})"
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

    check("v26 without progress fail-closed (exit 0 and exit 1)", test_v26_no_progress)

    # 6. Unsupported doctor exit codes (2, 137) fail closed even when DBs reached v27.
    def test_unsupported_doctor_exits():
        for code in (2, 137):
            tmp = make_tmp()
            try:
                rt = os.path.join(tmp, "runtime")
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 21)
                fake = os.path.join(tmp, "openclaw")
                write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", bump_all_to(27, exit_code=code))
                res = run_migrate(rt, fake, FREE_OK)
                assert res.returncode != 0, f"doctor exit {code} must fail closed even if DBs reached v27"
                assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME)), f"stamp must not be written on exit {code}"
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

    check("unsupported doctor exits fail-closed", test_unsupported_doctor_exits)

    # 7. Missing markers:
    #    - missing stamp with DB already at v27 runs doctor, verifies target, writes stamp (and fails on exit 2 / SIGKILL)
    #    - stamp missing schemaVersion re-runs doctor and rewrites valid stamp (fails on v26 no progress)
    #    - stamp missing openclawVersion fails closed without calling doctor
    #    - uninitialized DB (user_version 0) with no progress fails closed
    def test_missing_markers():
        # 7a. Missing stamp with DB at v27
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 27)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res.returncode == 0, (res.stdout, res.stderr)
            assert call_count(call_log) == 1, "missing stamp must run doctor"
            assert read_stamp(rt)["schemaVersion"] == 27

            # Repeat with doctor exit 2 -> fails closed
            os.unlink(os.path.join(rt, "state", STAMP_NAME))
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(2)")
            res_bad = run_migrate(rt, fake, FREE_OK)
            assert res_bad.returncode != 0, "missing stamp + doctor exit 2 must fail closed"
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 7b. Stamp missing schemaVersion
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 26)
            write_stamp(rt, VER, {"openclawVersion": VER, "dbCount": 1})
            call_log = os.path.join(tmp, "calls.log")
            fake_nop = os.path.join(tmp, "openclaw-nop")
            write_fake_openclaw(fake_nop, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res_nop = run_migrate(rt, fake_nop, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res_nop.returncode != 0, "stamp missing schemaVersion with v26 DB must fail closed"
            assert call_count(call_log) == 1, "stamp missing schemaVersion must not skip doctor"
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME)), "stale stamp must be removed before failed doctor"

            write_stamp(rt, VER, {"openclawVersion": VER, "dbCount": 1})
            fake_fix = os.path.join(tmp, "openclaw-fix")
            write_fake_openclaw(fake_fix, f"OpenClaw {VER} (eff307f)", bump_all_to(27, exit_code=0))
            res_fix = run_migrate(rt, fake_fix, FREE_OK)
            assert res_fix.returncode == 0, (res_fix.stdout, res_fix.stderr)
            assert read_stamp(rt)["schemaVersion"] == 27
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 7c. Stamp missing openclawVersion -> malformed, fails closed without calling doctor
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 27)
            write_stamp(rt, VER, {"schemaVersion": 27, "dbCount": 1})
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res.returncode != 0, "stamp missing openclawVersion must fail closed"
            assert call_count(call_log) == 0, "malformed stamp must not call doctor"
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 7d. Uninitialized DB (PRAGMA user_version = 0) with no progress -> fails closed
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 0)
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res = run_migrate(rt, fake, FREE_OK)
            assert res.returncode != 0, "uninitialized v0 DB with no progress must fail closed"
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("missing markers", test_missing_markers)

    # 8. Removed and restored databases.
    def test_removed_and_restored_dbs():
        # 8a. 2 DBs migrated -> 1 removed -> next boot re-verifies and updates stamp dbCount to 1 -> following boot skips doctor.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db_a = os.path.join(rt, "agents", "alpha", "agent", "openclaw-agent.sqlite")
            db_b = os.path.join(rt, "agents", "beta", "agent", "openclaw-agent.sqlite")
            make_db(db_a, 27)
            make_db(db_b, 27)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", bump_all_to(27, exit_code=0))

            res1 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res1.returncode == 0 and read_stamp(rt)["dbCount"] == 2 and call_count(call_log) == 1

            os.unlink(db_b)
            res2 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res2.returncode == 0, (res2.stdout, res2.stderr)
            assert call_count(call_log) == 2, "removed DB causing dbCount mismatch must re-run doctor"
            assert read_stamp(rt)["dbCount"] == 1

            res3 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res3.returncode == 0 and call_count(call_log) == 2, "consistent post-removal boot must skip doctor"

            # 8b. All DBs removed while stamp claims dbCount=1 -> fail closed without calling doctor.
            os.unlink(db_a)
            res4 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res4.returncode != 0, "all DBs removed with dbCount=1 stamp must fail closed"
            assert call_count(call_log) == 2, "empty runtime with stale dbCount stamp must not call doctor"
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 8c. 1 DB migrated -> 2nd DB restored at v26 -> next boot migrates both to v27 and updates dbCount to 2.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db_a = os.path.join(rt, "agents", "alpha", "agent", "openclaw-agent.sqlite")
            db_b = os.path.join(rt, "agents", "beta", "agent", "openclaw-agent.sqlite")
            make_db(db_a, 27)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", bump_all_to(27, exit_code=0))

            res1 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res1.returncode == 0 and read_stamp(rt)["dbCount"] == 1

            make_db(db_b, 26)
            res2 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res2.returncode == 0, (res2.stdout, res2.stderr)
            assert call_count(call_log) == 2, "restored v26 DB must trigger migration"
            assert read_ver(db_a) == 27 and read_ver(db_b) == 27
            assert read_stamp(rt)["dbCount"] == 2
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 8d. Existing migrated DB replaced in-place by v26 backup while stamp claims v27.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db_a = os.path.join(rt, "agents", "alpha", "agent", "openclaw-agent.sqlite")
            make_db(db_a, 27)
            write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": 27, "dbCount": 1, "doctorExitCode": 0})
            os.unlink(db_a)
            make_db(db_a, 26)

            call_log = os.path.join(tmp, "calls.log")
            fake_nop = os.path.join(tmp, "openclaw-nop")
            write_fake_openclaw(fake_nop, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res_nop = run_migrate(rt, fake_nop, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res_nop.returncode != 0, "replaced v26 DB with no progress must fail closed"
            assert call_count(call_log) == 1, "replaced v26 DB must not skip blindly"

            write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": 27, "dbCount": 1, "doctorExitCode": 0})
            fake_fix = os.path.join(tmp, "openclaw-fix")
            write_fake_openclaw(fake_fix, f"OpenClaw {VER} (eff307f)", bump_all_to(27, exit_code=0))
            res_fix = run_migrate(rt, fake_fix, FREE_OK)
            assert res_fix.returncode == 0 and read_ver(db_a) == 27
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("removed and restored databases", test_removed_and_restored_dbs)

    # 9. Malformed and stale stamps, plus target schema bump.
    def test_malformed_and_stale_stamps():
        # 9a. Malformed stamps fail closed without calling doctor and without overwriting the stamp.
        for label, setup in [
            ("invalid json", lambda rt: write_stamp(rt, VER, None, raw="{not json")),
            ("json array", lambda rt: write_stamp(rt, VER, None, raw="[1]")),
            ("oversized", lambda rt: write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": 27, "pad": "x" * 70000})),
            ("symlink", lambda rt: (
                os.makedirs(os.path.join(rt, "state"), exist_ok=True),
                open(os.path.join(rt, "state", "real"), "w", encoding="utf-8").write(json.dumps({"openclawVersion": VER, "schemaVersion": 27, "dbCount": 1})),
                os.symlink(os.path.join(rt, "state", "real"), os.path.join(rt, "state", STAMP_NAME)),
            )),
            ("directory", lambda rt: os.makedirs(os.path.join(rt, "state", STAMP_NAME))),
        ]:
            tmp = make_tmp()
            try:
                rt = os.path.join(tmp, "runtime")
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 27)
                setup(rt)
                stamp_p = os.path.join(rt, "state", STAMP_NAME)
                before_bytes = open(stamp_p, "rb").read() if os.path.isfile(stamp_p) and not os.path.islink(stamp_p) else None
                call_log = os.path.join(tmp, "calls.log")
                fake = os.path.join(tmp, "openclaw")
                write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
                res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
                assert res.returncode != 0, f"malformed stamp ({label}) must fail closed"
                assert call_count(call_log) == 0, f"malformed stamp ({label}) must not call doctor"
                if before_bytes is not None:
                    assert open(stamp_p, "rb").read() == before_bytes, f"malformed stamp ({label}) must not be overwritten"
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

        # 9b. Stale stamps re-run doctor and update when DBs reach v27 (or fail when doctor makes no progress).
        for label, record in [
            ("schemaVersion 26", {"openclawVersion": VER, "schemaVersion": 26, "dbCount": 1}),
            ("wrong openclawVersion", {"openclawVersion": "2026.9.5", "schemaVersion": 27, "dbCount": 1}),
            ("unknown skipped", {"openclawVersion": VER, "schemaVersion": 27, "dbCount": 1, "skipped": "other"}),
        ]:
            tmp = make_tmp()
            try:
                rt = os.path.join(tmp, "runtime")
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 26)
                write_stamp(rt, VER, record)
                call_log = os.path.join(tmp, "calls.log")
                fake_nop = os.path.join(tmp, "openclaw-nop")
                write_fake_openclaw(fake_nop, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
                res_nop = run_migrate(rt, fake_nop, {"FAKE_CALL_LOG": call_log, **FREE_OK})
                assert res_nop.returncode != 0, f"stale stamp ({label}) with v26 must fail closed"
                assert call_count(call_log) == 1, f"stale stamp ({label}) must not skip doctor"

                write_stamp(rt, VER, record)
                fake_fix = os.path.join(tmp, "openclaw-fix")
                write_fake_openclaw(fake_fix, f"OpenClaw {VER} (eff307f)", bump_all_to(27, exit_code=0))
                res_fix = run_migrate(rt, fake_fix, FREE_OK)
                assert res_fix.returncode == 0, (label, res_fix.stdout, res_fix.stderr)
                updated = read_stamp(rt)
                assert updated["openclawVersion"] == VER and updated["schemaVersion"] == 27 and "skipped" not in updated, updated
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

        # 9c. Target schema bump (28) on v27 DB + v27 stamp.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db, 27)
            write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": 27, "dbCount": 1})
            call_log = os.path.join(tmp, "calls.log")
            fake_nop = os.path.join(tmp, "openclaw-nop")
            write_fake_openclaw(fake_nop, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res_nop = run_migrate(rt, fake_nop, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": "28", **FREE_OK})
            assert res_nop.returncode != 0, "target schema 28 with stuck v27 DB must fail closed"
            assert call_count(call_log) == 1

            write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": 27, "dbCount": 1})
            fake_fix = os.path.join(tmp, "openclaw-fix")
            write_fake_openclaw(fake_fix, f"OpenClaw {VER} (eff307f)", bump_all_to(28, exit_code=0))
            res_fix = run_migrate(rt, fake_fix, {"AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": "28", **FREE_OK})
            assert res_fix.returncode == 0 and read_ver(db) == 28 and read_stamp(rt)["schemaVersion"] == 28
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("malformed/stale stamps and target schema bump", test_malformed_and_stale_stamps)

    # 10. no-agent-dbs does NOT write a stamp, and a restored DB is never skipped.
    #     Legacy skipped: no-agent-dbs stamp also re-verifies once a DB is restored later.
    def test_no_agent_dbs():
        # 10a. Fresh spoke (0 DBs, no stamp) -> exit 0, no doctor, NO stamp -> restore v21 -> migrates to v27.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            os.makedirs(rt, exist_ok=True)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", bump_all_to(27, exit_code=0))

            res1 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res1.returncode == 0, (res1.stdout, res1.stderr)
            assert call_count(call_log) == 0, "fresh spoke must not call doctor"
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME)), "fresh spoke must NOT write a stamp"

            db = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db, 21)
            res2 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res2.returncode == 0, (res2.stdout, res2.stderr)
            assert call_count(call_log) == 1, "DB restored after empty boot must run doctor"
            assert read_ver(db) == 27
            stamp = read_stamp(rt)
            assert stamp["schemaVersion"] == 27 and stamp["dbCount"] == 1 and "skipped" not in stamp, stamp
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 10b. Legacy skipped: no-agent-dbs stamp -> empty still exits 0 without doctor -> restore v26 -> migrates and replaces stamp.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            write_stamp(rt, VER, {"openclawVersion": VER, "dbCount": 0, "skipped": "no-agent-dbs"})
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", bump_all_to(27, exit_code=0))

            res1 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res1.returncode == 0, (res1.stdout, res1.stderr)
            assert call_count(call_log) == 0

            db = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db, 26)
            res2 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res2.returncode == 0, (res2.stdout, res2.stderr)
            assert call_count(call_log) == 1, "legacy no-agent-dbs stamp must not skip a restored DB"
            assert read_ver(db) == 27
            stamp = read_stamp(rt)
            assert stamp["schemaVersion"] == 27 and stamp["dbCount"] == 1 and "skipped" not in stamp, stamp
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("no-agent-dbs and later restore", test_no_agent_dbs)

    # 11. Good restart with WAL-mode DB whose committed v27 frame is still in -wal:
    #     re-verifies read-only without creating -shm, skips doctor, sweeps stale dir.
    def test_good_restart_wal():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_wal_db(db, main_ver=26, wal_ver=27)
            write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": 27, "dbCount": 1, "doctorExitCode": 0})
            stale = os.path.join(rt, "tmp", "openclaw-1000", "openclaw-sqlite-readonly-v2-restart")
            os.makedirs(stale, exist_ok=True)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(1)")

            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res.returncode == 0, (res.stdout, res.stderr)
            assert call_count(call_log) == 0, "good WAL restart must skip doctor"
            assert not os.path.exists(stale), "good WAL restart must still sweep stale readonly-v2 dir"
            assert not os.path.exists(db + "-shm"), "read-only WAL verification must not create -shm"
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("good restart with committed WAL v27 (no -shm created)", test_good_restart_wal)

    # 12. Pre-2026.10 OpenClaw (2026.9.5) on v21 DBs skips doctor, writes verified stamp,
    #     re-verifies on second boot, and fails closed on malformed stamp.
    def test_pre_2026_10():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 21)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, "OpenClaw 2026.9.5 (abc1234)", "sys.exit(1)")
            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log})
            assert res.returncode == 0, (res.stdout, res.stderr)
            assert call_count(call_log) == 0, "2026.9.5 must not run 2026.10 migration"
            stamp = read_stamp(rt, "2026.9.5")
            assert stamp["schemaVersion"] == 21 and stamp["skipped"] == "pre-2026.10" and stamp["dbCount"] == 1

            # Second boot re-verifies and skips doctor.
            res2 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log})
            assert res2.returncode == 0 and call_count(call_log) == 0

            # Malformed stamp fails closed.
            write_stamp(rt, "2026.9.5", None, raw="{bad")
            res3 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log})
            assert res3.returncode != 0 and call_count(call_log) == 0
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("pre-2026.10 skip, reuse, and malformed stamp fail-closed", test_pre_2026_10)

    # 13. Signal-killed doctor (e.g. SIGKILL / OOM) fails closed even if DBs happen to be v27.
    def test_signal_killed():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 27)
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "import signal; os.kill(os.getpid(), signal.SIGKILL)")
            res = run_migrate(rt, fake, FREE_OK)
            assert res.returncode != 0, "signal-killed doctor must fail closed"
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("signal-killed fail-closed", test_signal_killed)

    # 14. Symlink defense: symlinked readonly-v2 entry is never followed or deleted through target.
    def test_symlink_sweep():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            os.makedirs(os.path.join(rt, "tmp", "openclaw-1000"), exist_ok=True)
            target = os.path.join(tmp, "outside")
            os.makedirs(target, exist_ok=True)
            victim = os.path.join(target, "keep.txt")
            open(victim, "w", encoding="utf-8").write("safe")
            os.symlink(target, os.path.join(rt, "tmp", "openclaw-1000", "openclaw-sqlite-readonly-v2-link"))
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res = run_migrate(rt, fake)
            assert res.returncode == 0, (res.stdout, res.stderr)
            assert os.path.isfile(victim), "symlink target must not be deleted"
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("symlink sweep safety", test_symlink_sweep)
finally:
    try:
        os.chmod(verifier_dir, 0o700)
        os.chmod(verifier_file, 0o600)
    except OSError:
        pass
    shutil.rmtree(verifier_dir, ignore_errors=True)

if failures:
    print("\n".join(f"ERROR: {e}" for e in failures), file=sys.stderr)
    sys.exit(1)
PY

# Disabled gate omits the init container, volume, and ConfigMap.
render --set gateway.agentDbMigrate.enabled=false > "$out"
python3 - "$out" <<'PY' || fail "disabled agentDbMigrate still rendered init container, volume, or ConfigMap"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
names = [c["name"] for c in dep["spec"]["template"]["spec"]["initContainers"]]
assert names == ["unpack-pack", "verify-pack", "compose-config", "sidecar"], names
vols = [v["name"] for v in dep["spec"]["template"]["spec"]["volumes"]]
assert "agent-db-migrate" not in vols, vols
assert not any(d["kind"] == "ConfigMap" and d["metadata"]["name"] == "agent-db-migrate" for d in docs)
print("disabled gate ok")
PY

# Custom maxMinutes, minFreeHeadroomMiB, and targetSchemaVersion render cleanly; invalid bounds fail schema.
render --set gateway.agentDbMigrate.maxMinutes=90 --set gateway.agentDbMigrate.minFreeHeadroomMiB=2048 --set gateway.agentDbMigrate.targetSchemaVersion=28 > "$out"
python3 - "$out" <<'PY' || fail "custom agentDbMigrate values did not render"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
mig = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "agent-db-migrate")
env_map = {e["name"]: e["value"] for e in mig["env"] if "value" in e}
assert env_map["AXLE_AGENT_DB_MIGRATE_MAX_MINUTES"] == "90", env_map
assert env_map["AXLE_AGENT_DB_MIGRATE_HEADROOM_MIB"] == "2048", env_map
assert env_map["AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA"] == "28", env_map
print("custom overrides ok")
PY

! render --set gateway.agentDbMigrate.maxMinutes=0 >/dev/null 2>&1 || fail "maxMinutes=0 accepted"
! render --set gateway.agentDbMigrate.maxMinutes=181 >/dev/null 2>&1 || fail "maxMinutes=181 accepted"
! render --set gateway.agentDbMigrate.minFreeHeadroomMiB=-1 >/dev/null 2>&1 || fail "negative headroom accepted"
! render --set gateway.agentDbMigrate.targetSchemaVersion=0 >/dev/null 2>&1 || fail "targetSchemaVersion=0 accepted"
! render --set gateway.agentDbMigrate.targetSchemaVersion=-1 >/dev/null 2>&1 || fail "negative targetSchemaVersion accepted"

pass
