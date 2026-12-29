#!/usr/bin/env bash
# Pre-start OpenClaw agent-DB migration initContainer and stale readonly-v2 temp-copy sweep.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
err_out=$(mktemp)
notes_out=$(mktemp)
trap 'rm -f "$out" "$err_out" "$notes_out"' EXIT

# shellcheck disable=SC2119  # render chart defaults; helm overrides are written at the call
render > "$out"

VERIFIER_SRC="${CHART_DIR}/files/agent-db-migrate/stamp_verify.py"

python3 - "$out" "$VERIFIER_SRC" "$CHART_DIR" "$REPO_DIR" "$HELM" <<'PY' || fail "default agent-db-migrate render/behavior contract failed"
import json, os, re, shutil, sqlite3, subprocess, sys, tempfile, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
verifier_src = open(sys.argv[2], encoding="utf-8").read()
chart_dir = sys.argv[3]
repo_dir = sys.argv[4]
helm_bin = sys.argv[5]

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
if "AXLE_AGENT_DB_MIGRATE_UNSAFE_ALLOW_SCHEMA_DOWNGRADE" in env_map:
    render_errors.append(
        "default render must not set AXLE_AGENT_DB_MIGRATE_UNSAFE_ALLOW_SCHEMA_DOWNGRADE"
    )
if "axle.dev/agent-db-migrate-warning" in dep.get("metadata", {}).get("annotations", {}):
    render_errors.append(
        "default render must not set axle.dev/agent-db-migrate-warning annotation"
    )

# Pin-consistency check: tie default targetSchemaVersion and template helper mapping to the pinned OpenClaw release.
KNOWN_PIN_SCHEMAS = {"2026.10.35": 27}
chart_meta = yaml.safe_load(open(os.path.join(chart_dir, "Chart.yaml"), encoding="utf-8"))
chart_app_ver = str(chart_meta.get("appVersion", ""))
chart_values = yaml.safe_load(open(os.path.join(chart_dir, "values.yaml"), encoding="utf-8"))
adm_values = chart_values.get("gateway", {}).get("agentDbMigrate", {})
values_target = adm_values.get("targetSchemaVersion")
if "unsafeAllowSchemaDowngrade" in adm_values:
    render_errors.append(
        "values.yaml gateway.agentDbMigrate must not define unsafeAllowSchemaDowngrade"
    )
helpers_text = open(os.path.join(chart_dir, "templates", "_helpers.tpl"), encoding="utf-8").read()
for removed_helper in ("axle-spoke.defaultGatewayImage", "axle-spoke.agentDbMigrateDowngradeWarning"):
    if removed_helper in helpers_text:
        render_errors.append(f"templates/_helpers.tpl must not define removed helper {removed_helper}")

schema_map_block = re.search(
    r'define\s+"axle-spoke\.agentDbMigrateSchemaMap"\s*-?\}\}(.*?)\{\{-?\s*end',
    helpers_text,
    re.DOTALL,
)
if not schema_map_block:
    render_errors.append("templates/_helpers.tpl is missing axle-spoke.agentDbMigrateSchemaMap helper")
else:
    try:
        helper_pin_schemas = json.loads(schema_map_block.group(1).strip())
    except json.JSONDecodeError as exc:
        render_errors.append(f"axle-spoke.agentDbMigrateSchemaMap JSON is invalid: {exc}")
    else:
        if helper_pin_schemas != KNOWN_PIN_SCHEMAS:
            render_errors.append(
                f"axle-spoke.agentDbMigrateSchemaMap ({helper_pin_schemas!r}) does not match KNOWN_PIN_SCHEMAS ({KNOWN_PIN_SCHEMAS!r})"
            )

req_helper_block = re.search(
    r'define\s+"axle-spoke\.agentDbMigrateRequiredSchema"(.*?)end',
    helpers_text,
    re.DOTALL,
)
if not req_helper_block or 'include "axle-spoke.agentDbMigrateSchemaMap"' not in req_helper_block.group(1):
    render_errors.append(
        "axle-spoke.agentDbMigrateRequiredSchema must read from axle-spoke.agentDbMigrateSchemaMap"
    )

# Unmapped Chart.yaml appVersion must fail rendering via axle-spoke.agentDbMigrateRequiredSchema.
unmapped_tmp = tempfile.mkdtemp()
try:
    unmapped_chart = os.path.join(unmapped_tmp, "axle-spoke")
    shutil.copytree(chart_dir, unmapped_chart, ignore=shutil.ignore_patterns("tests"))
    unmapped_chart_yaml = os.path.join(unmapped_chart, "Chart.yaml")
    chart_text = open(unmapped_chart_yaml, encoding="utf-8").read()
    patched_chart_text, nsub = re.subn(
        r'^appVersion:\s*.*$', 'appVersion: "2026.99.99"', chart_text, count=1, flags=re.MULTILINE
    )
    assert nsub == 1, "failed to patch appVersion in temp Chart.yaml"
    with open(unmapped_chart_yaml, "w", encoding="utf-8") as fh:
        fh.write(patched_chart_text)
    unmapped_res = subprocess.run(
        [helm_bin, "template", "test-release", unmapped_chart],
        capture_output=True,
        text=True,
    )
    if unmapped_res.returncode == 0:
        render_errors.append("unmapped Chart.yaml appVersion (2026.99.99) unexpectedly rendered")
    else:
        unmapped_err = unmapped_res.stdout + unmapped_res.stderr
        if "2026.99.99" not in unmapped_err or "agentDbMigrateSchemaMap" not in unmapped_err:
            render_errors.append(
                f"unmapped appVersion failure message missing expected detail: {unmapped_err!r}"
            )
finally:
    shutil.rmtree(unmapped_tmp, ignore_errors=True)

dockerfile_text = open(os.path.join(repo_dir, "services", "gateway-image", "Dockerfile"), encoding="utf-8").read()
df_match = re.search(r"^ARG OPENCLAW_VERSION=([^\s]+)$", dockerfile_text, re.MULTILINE)
df_ver = df_match.group(1) if df_match else ""
if chart_app_ver != df_ver:
    render_errors.append(
        f"Chart.yaml appVersion ({chart_app_ver!r}) differs from services/gateway-image/Dockerfile OPENCLAW_VERSION ({df_ver!r})"
    )
if chart_app_ver not in KNOWN_PIN_SCHEMAS:
    render_errors.append(
        f"No targetSchemaVersion mapping recorded for pinned OpenClaw {chart_app_ver!r}; update KNOWN_PIN_SCHEMAS after verifying PRAGMA user_version"
    )
else:
    expected_pin_schema = KNOWN_PIN_SCHEMAS[chart_app_ver]
    if values_target != expected_pin_schema:
        render_errors.append(
            f"values.yaml targetSchemaVersion ({values_target!r}) does not match expected schema {expected_pin_schema} for OpenClaw {chart_app_ver!r}"
        )
    if env_map.get("AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA", {}).get("value") != str(expected_pin_schema):
        render_errors.append(
            f"rendered AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA does not match expected schema {expected_pin_schema} for OpenClaw {chart_app_ver!r}"
        )

script = mig["args"][0]
body = script.split("<<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]
if "os.fsync(" not in body:
    render_errors.append("agent-db-migrate init script must call os.fsync() for durable stamp writes")
embedded_map_match = re.search(r"raw_verified_schemas\s*=\s*json\.loads\((\".*?\")\)", body)
if not embedded_map_match:
    render_errors.append("agent-db-migrate init script must embed axle-spoke.agentDbMigrateSchemaMap")
else:
    try:
        embedded_schemas = json.loads(json.loads(embedded_map_match.group(1)))
    except json.JSONDecodeError as exc:
        render_errors.append(f"embedded verified schema map is invalid JSON: {exc}")
    else:
        if embedded_schemas != KNOWN_PIN_SCHEMAS:
            render_errors.append(
                f"embedded verified schema map ({embedded_schemas!r}) does not match KNOWN_PIN_SCHEMAS ({KNOWN_PIN_SCHEMAS!r})"
            )

# Prepare a read-only verifier directory matching the pod's read-only ConfigMap mount.
verifier_dir = os.path.realpath(tempfile.mkdtemp())
verifier_file = os.path.join(verifier_dir, "stamp_verify.py")
with open(verifier_file, "w", encoding="utf-8") as fh:
    fh.write(cm_verifier_text)
os.chmod(verifier_file, 0o444)
os.chmod(verifier_dir, 0o555)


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


def run_migrate(rt, bin_path, extra_env=None, script_body=None):
    env = dict(os.environ)
    env["OPENCLAW_STATE_DIR"] = rt
    env["AXLE_OPENCLAW_BIN"] = bin_path
    env["AXLE_AGENT_DB_MIGRATE_MAX_MINUTES"] = "1"
    env["AXLE_AGENT_DB_MIGRATE_HEADROOM_MIB"] = "1"
    env["AXLE_AGENT_DB_MIGRATE_VERIFIER_DIR"] = verifier_dir
    env["AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA"] = "27"
    if extra_env:
        env.update(extra_env)
    return subprocess.run([sys.executable, "-c", script_body or body], env=env, capture_output=True, text=True)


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
        # 2a. No stamp present + v21 DB.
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

        # 2b. Pre-existing stale stamp + v26 DB -> stamp bytes stay untouched and doctor is not called.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db_main = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db_main, 26, payload_bytes=200000)
            stamp_p = write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": 26, "dbCount": 1})
            before_bytes = open(stamp_p, "rb").read()
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")

            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res.returncode != 0, "full disk with stale stamp must fail"
            combined = (res.stdout + res.stderr).lower()
            assert "free space" in combined or "insufficient" in combined, combined
            assert not os.path.exists(call_log), "doctor must not run when disk is full"
            assert read_ver(db_main) == 26, "DB must be untouched"
            assert open(stamp_p, "rb").read() == before_bytes, "existing stale stamp must remain untouched on failed preflight"
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("full disk fail-closed (no stamp and existing stale stamp untouched)", test_full_disk)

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
    #    - missing stamp with DB already at v27 writes verified stamp without preflight or doctor
    #    - missing stamp with v26 DB runs doctor and fails on exit 2 without writing stamp
    #    - stamp missing schemaVersion re-runs doctor on v26 and refreshes stamp on v27 without doctor
    #    - stamp missing openclawVersion fails closed without calling doctor (with recovery guidance)
    #    - uninitialized DB (user_version 0) with no progress fails closed
    #    - corrupt DB, hot rollback journal, and symlinked DB/dir still fail closed without doctor
    def test_missing_markers():
        # 7a. Missing stamp with DB at v27 under low free space -> writes verified stamp without doctor.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 27)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(2)")
            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res.returncode == 0, (res.stdout, res.stderr)
            assert call_count(call_log) == 0, "missing stamp with verified v27 DB must skip doctor and preflight"
            stamp = read_stamp(rt)
            assert stamp["openclawVersion"] == VER and stamp["schemaVersion"] == 27 and stamp["dbCount"] == 1
            assert "skipped" not in stamp and "doctorExitCode" not in stamp, stamp

            # Next boot also skips doctor.
            res2 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res2.returncode == 0 and call_count(call_log) == 0

            # Missing stamp with v26 DB still runs doctor and fails closed on doctor exit 2.
            os.unlink(os.path.join(rt, "state", STAMP_NAME))
            os.unlink(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"))
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 26)
            res_bad = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res_bad.returncode != 0, "missing stamp + v26 DB + doctor exit 2 must fail closed"
            assert call_count(call_log) == 1, "missing stamp + v26 DB must run doctor"
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 7b. Stamp missing schemaVersion: v26 runs doctor; v27 refreshes stamp under low free space without doctor.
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
            assert call_count(call_log) == 1, "stamp missing schemaVersion must not skip doctor for v26 DB"
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME)), "stale stamp must be removed before failed doctor"

            write_stamp(rt, VER, {"openclawVersion": VER, "dbCount": 1})
            fake_fix = os.path.join(tmp, "openclaw-fix")
            write_fake_openclaw(fake_fix, f"OpenClaw {VER} (eff307f)", bump_all_to(27, exit_code=0))
            res_fix = run_migrate(rt, fake_fix, FREE_OK)
            assert res_fix.returncode == 0, (res_fix.stdout, res_fix.stderr)
            assert read_stamp(rt)["schemaVersion"] == 27

            # Now DB is v27: stamp missing schemaVersion refreshes without doctor or migration-sized free space.
            write_stamp(rt, VER, {"openclawVersion": VER, "dbCount": 1})
            call_log2 = os.path.join(tmp, "calls2.log")
            res_ref = run_migrate(rt, fake_nop, {"FAKE_CALL_LOG": call_log2, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res_ref.returncode == 0, (res_ref.stdout, res_ref.stderr)
            assert call_count(call_log2) == 0, "v27 DB with stamp missing schemaVersion must refresh without doctor"
            assert read_stamp(rt)["schemaVersion"] == 27
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 7c. Stamp missing openclawVersion -> malformed, fails closed without calling doctor, with recovery instructions.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 27)
            stamp_p = write_stamp(rt, VER, {"schemaVersion": 27, "dbCount": 1})
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res.returncode != 0, "stamp missing openclawVersion must fail closed"
            assert call_count(call_log) == 0, "malformed stamp must not call doctor"
            assert stamp_p in (res.stdout + res.stderr), (res.stdout, res.stderr)
            assert "remove" in (res.stdout + res.stderr).lower(), (res.stdout, res.stderr)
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

        # 7e. Corrupt DB, hot rollback journal, and symlinked agent DB/dir still fail closed without doctor.
        for label, setup in [
            ("corrupt db", lambda rt: (
                os.makedirs(os.path.join(rt, "agents", "main", "agent"), exist_ok=True),
                open(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), "wb").write(b"not a sqlite file" * 20),
            )),
            ("hot rollback journal", lambda rt: (
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 27),
                open(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite-journal"), "wb").write(b"hot"),
            )),
            ("symlinked agent db", lambda rt: (
                make_db(os.path.join(rt, "real.sqlite"), 27),
                os.makedirs(os.path.join(rt, "agents", "main", "agent"), exist_ok=True),
                os.symlink(os.path.join(rt, "real.sqlite"), os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")),
            )),
            ("symlinked agent dir", lambda rt: (
                make_db(os.path.join(rt, "real_agent", "agent", "openclaw-agent.sqlite"), 27),
                os.makedirs(os.path.join(rt, "agents"), exist_ok=True),
                os.symlink(os.path.join(rt, "real_agent"), os.path.join(rt, "agents", "main")),
            )),
        ]:
            tmp = make_tmp()
            try:
                rt = os.path.join(tmp, "runtime")
                setup(rt)
                call_log = os.path.join(tmp, "calls.log")
                fake = os.path.join(tmp, "openclaw")
                write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
                res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
                assert res.returncode != 0, f"{label} must fail closed"
                assert call_count(call_log) == 0, f"{label} must not call doctor"
                assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME)), f"{label} must not write stamp"
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

    check("missing markers and fail-closed corrupt/journal/symlink guards", test_missing_markers)

    # 8. Removed and restored databases.
    def test_removed_and_restored_dbs():
        # 8a. 2 v27 DBs with no stamp -> writes stamp (dbCount=2) without doctor.
        #     Remove 1 DB under low free space -> refreshes dbCount=1 without doctor.
        #     Add a 2nd v27 DB under low free space -> refreshes dbCount=2 without doctor.
        #     Following boot -> skips doctor.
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

            res1 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res1.returncode == 0 and read_stamp(rt)["dbCount"] == 2 and call_count(call_log) == 0

            os.unlink(db_b)
            res2 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res2.returncode == 0, (res2.stdout, res2.stderr)
            assert call_count(call_log) == 0, "removed DB with remaining v27 DB must refresh stamp without doctor"
            assert read_stamp(rt)["dbCount"] == 1

            make_db(db_b, 27)
            res3 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res3.returncode == 0, (res3.stdout, res3.stderr)
            assert call_count(call_log) == 0, "added v27 DB must refresh stamp without doctor or migration-sized free space"
            assert read_stamp(rt)["dbCount"] == 2

            res4 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res4.returncode == 0 and call_count(call_log) == 0, "consistent post-roster-change boot must skip doctor"

            # 8b. All DBs removed while stamp claims dbCount=2 -> fail closed without calling doctor,
            #     leaving stamp bytes untouched and printing recovery instructions.
            os.unlink(db_a)
            os.unlink(db_b)
            stamp_p = os.path.join(rt, "state", STAMP_NAME)
            before_bytes = open(stamp_p, "rb").read()
            res5 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res5.returncode != 0, "all DBs removed with dbCount=2 stamp must fail closed"
            assert call_count(call_log) == 0, "empty runtime with stale dbCount stamp must not call doctor"
            assert open(stamp_p, "rb").read() == before_bytes, "empty runtime fail-closed must leave stamp untouched"
            combined5 = (res5.stdout + res5.stderr).lower()
            assert "data loss" in combined5 and "volume" in combined5 and stamp_p.lower() in combined5, combined5
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 8c. 1 v27 DB -> writes stamp without doctor; 2nd DB restored at v26 -> migrates both to v27 and updates dbCount to 2.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db_a = os.path.join(rt, "agents", "alpha", "agent", "openclaw-agent.sqlite")
            db_b = os.path.join(rt, "agents", "beta", "agent", "openclaw-agent.sqlite")
            make_db(db_a, 27)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", bump_all_to(27, exit_code=0))

            res1 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res1.returncode == 0 and read_stamp(rt)["dbCount"] == 1 and call_count(call_log) == 0

            make_db(db_b, 26)
            res2 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res2.returncode == 0, (res2.stdout, res2.stderr)
            assert call_count(call_log) == 1, "restored v26 DB must trigger migration"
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
        # 9a. Malformed stamps fail closed without calling doctor, leave bytes untouched, and print recovery instructions.
        for label, setup in [
            ("empty file", lambda rt: write_stamp(rt, VER, None, raw="")),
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
                combined = res.stdout + res.stderr
                assert stamp_p in combined and "remove" in combined.lower(), f"malformed stamp ({label}) missing recovery instructions: {combined}"
                if before_bytes is not None:
                    assert open(stamp_p, "rb").read() == before_bytes, f"malformed stamp ({label}) must not be overwritten"
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

        # 9b. Stale stamps: beside v26 DB re-run doctor; beside v27 DB under low free space refresh stamp without doctor.
        for label, record in [
            ("schemaVersion 26", {"openclawVersion": VER, "schemaVersion": 26, "dbCount": 1}),
            ("wrong openclawVersion", {"openclawVersion": "2026.9.5", "schemaVersion": 27, "dbCount": 1}),
            ("unknown skipped", {"openclawVersion": VER, "schemaVersion": 27, "dbCount": 1, "skipped": "other"}),
            ("legacy no-agent-dbs", {"openclawVersion": VER, "dbCount": 0, "skipped": "no-agent-dbs"}),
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

                # Same stale stamp beside a verified v27 DB refreshes stamp without doctor or migration-sized free space.
                write_stamp(rt, VER, record)
                call_log2 = os.path.join(tmp, "calls2.log")
                res_ref = run_migrate(rt, fake_nop, {"FAKE_CALL_LOG": call_log2, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
                assert res_ref.returncode == 0, (label, res_ref.stdout, res_ref.stderr)
                assert call_count(call_log2) == 0, f"stale stamp ({label}) beside v27 DB must not run doctor"
                refreshed = read_stamp(rt)
                assert refreshed["openclawVersion"] == VER and refreshed["schemaVersion"] == 27 and "skipped" not in refreshed, refreshed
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

            # Mixed schema versions fail closed without calling doctor.
            os.unlink(os.path.join(rt, "state", ".agent-db-migrated-2026.9.5"))
            make_db(os.path.join(rt, "agents", "other", "agent", "openclaw-agent.sqlite"), 20)
            res4 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log})
            assert res4.returncode != 0 and call_count(call_log) == 0
            assert "mixed" in (res4.stdout + res4.stderr).lower(), (res4.stdout, res4.stderr)

            # v0 DB fails closed without calling doctor.
            os.unlink(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"))
            os.unlink(os.path.join(rt, "agents", "other", "agent", "openclaw-agent.sqlite"))
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 0)
            res5 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log})
            assert res5.returncode != 0 and call_count(call_log) == 0

            # Empty runtime with dbCount=1 stamp fails closed with recovery guidance.
            os.unlink(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"))
            stamp_pre = write_stamp(rt, "2026.9.5", {"openclawVersion": "2026.9.5", "schemaVersion": 21, "dbCount": 1, "skipped": "pre-2026.10"})
            res6 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log})
            assert res6.returncode != 0 and call_count(call_log) == 0
            assert stamp_pre in (res6.stdout + res6.stderr) and "data loss" in (res6.stdout + res6.stderr).lower()
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("pre-2026.10 skip, reuse, malformed stamp, mixed/v0, and empty-with-stamp fail-closed", test_pre_2026_10)

    # 13. Signal-killed doctor (e.g. SIGKILL / OOM) fails closed even if DBs reached v27.
    def test_signal_killed():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 21)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(
                fake,
                f"OpenClaw {VER} (eff307f)",
                """
import glob, signal
for p in glob.glob(os.path.join(os.environ["OPENCLAW_STATE_DIR"], "agents", "*", "agent", "openclaw-agent.sqlite")):
    con = sqlite3.connect(p)
    con.execute("PRAGMA user_version = 27")
    con.commit()
    con.close()
os.kill(os.getpid(), signal.SIGKILL)
""",
            )
            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res.returncode != 0, "signal-killed doctor must fail closed"
            assert call_count(call_log) == 1, "doctor must actually run in signal-killed test"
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

    # 15. Downgrade refusal: DBs newer than targetSchemaVersion fail before preflight, stamp removal, or doctor.
    def test_downgrade_refusal():
        # 15a. v28 DB with existing v27 stamp and low free space.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db, 28)
            stamp_p = write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": 27, "dbCount": 1})
            before_bytes = open(stamp_p, "rb").read()
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res.returncode != 0, "v28 DB above target v27 must fail closed"
            assert "downgrade" in (res.stdout + res.stderr).lower(), (res.stdout, res.stderr)
            assert call_count(call_log) == 0, "downgrade must not call doctor"
            assert open(stamp_p, "rb").read() == before_bytes, "existing stamp must remain untouched on downgrade refusal"
            assert read_ver(db) == 28
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 15b. v28 DB with no stamp.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db, 28)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res.returncode != 0 and "downgrade" in (res.stdout + res.stderr).lower()
            assert call_count(call_log) == 0
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 15c. Mixed v26 + v28 DBs -> still refused as downgrade before doctor.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db_a = os.path.join(rt, "agents", "alpha", "agent", "openclaw-agent.sqlite")
            db_b = os.path.join(rt, "agents", "beta", "agent", "openclaw-agent.sqlite")
            make_db(db_a, 26)
            make_db(db_b, 28)
            stamp_p = write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": 27, "dbCount": 2})
            before_bytes = open(stamp_p, "rb").read()
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res.returncode != 0 and "downgrade" in (res.stdout + res.stderr).lower()
            assert call_count(call_log) == 0
            assert open(stamp_p, "rb").read() == before_bytes
            assert read_ver(db_a) == 26 and read_ver(db_b) == 28
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("downgrade refusal before preflight, stamp removal, or doctor", test_downgrade_refusal)

    # 16. images.gateway override version mismatch reports an actionable targetSchemaVersion hint.
    def test_version_mismatch_hint():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 21)
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, "OpenClaw 2026.11.0 (abc1234)", bump_all_to(28, exit_code=0))
            res = run_migrate(rt, fake, FREE_OK)
            assert res.returncode != 0
            combined = res.stdout + res.stderr
            assert "targetSchemaVersion" in combined and "images.gateway" in combined, combined
            assert not os.path.exists(os.path.join(rt, "state", ".agent-db-migrated-2026.11.0"))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("images.gateway version mismatch diagnostic hint", test_version_mismatch_hint)

    # 17. Leftover temp stamp collision, stale temp sweep, and symlink temp safety.
    def test_leftover_temp_stamp():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 27)
            state_dir = os.path.join(rt, "state")
            os.makedirs(state_dir, exist_ok=True)
            extra_tmp = os.path.join(state_dir, f"{STAMP_NAME}.99999.tmp")
            open(extra_tmp, "w", encoding="utf-8").write("stale")
            outside = os.path.join(tmp, "outside.txt")
            open(outside, "w", encoding="utf-8").write("keep")
            link_tmp = os.path.join(state_dir, f"{STAMP_NAME}.link.tmp")
            os.symlink(outside, link_tmp)

            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            preamble = (
                "import os\n"
                f"open(os.path.join({state_dir!r}, f'{STAMP_NAME}.{{os.getpid()}}.tmp'), 'w', encoding='utf-8').write('collide')\n"
            )
            env = dict(os.environ)
            env.update({
                "OPENCLAW_STATE_DIR": rt,
                "AXLE_OPENCLAW_BIN": fake,
                "AXLE_AGENT_DB_MIGRATE_MAX_MINUTES": "1",
                "AXLE_AGENT_DB_MIGRATE_HEADROOM_MIB": "1",
                "AXLE_AGENT_DB_MIGRATE_VERIFIER_DIR": verifier_dir,
                "AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": "27",
                "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024",
            })
            res = subprocess.run([sys.executable, "-c", preamble + body], env=env, capture_output=True, text=True)
            assert res.returncode == 0, (res.stdout, res.stderr)
            assert read_stamp(rt)["schemaVersion"] == 27
            assert not os.path.exists(extra_tmp), "stale regular .tmp stamp must be cleaned up"
            remaining_regular = [
                n for n in os.listdir(state_dir)
                if n.startswith(f"{STAMP_NAME}.") and n.endswith(".tmp") and not os.path.islink(os.path.join(state_dir, n))
            ]
            assert remaining_regular == [], remaining_regular
            assert os.path.isfile(outside) and open(outside, encoding="utf-8").read() == "keep", "symlinked .tmp target must not be touched"
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("leftover temp stamp cleanup and symlink safety", test_leftover_temp_stamp)

    # 18. Missing verifier file fails closed without calling doctor.
    def test_missing_verifier():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 27)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_VERIFIER_DIR": "/nonexistent"})
            assert res.returncode != 0 and call_count(call_log) == 0
            assert "stamp_verify.py" in (res.stdout + res.stderr)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("missing verifier fail-closed", test_missing_verifier)

    # 19. Doctor timeout fails closed without writing a stamp.
    def test_doctor_timeout():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 21)
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            preamble = (
                "import subprocess\n"
                "_orig_run = subprocess.run\n"
                "def _timeout_run(cmd, *a, **kw):\n"
                "    if len(cmd) > 1 and cmd[1] == 'doctor':\n"
                "        raise subprocess.TimeoutExpired(cmd, kw.get('timeout', 0))\n"
                "    return _orig_run(cmd, *a, **kw)\n"
                "subprocess.run = _timeout_run\n"
            )
            env = dict(os.environ)
            env.update({
                "OPENCLAW_STATE_DIR": rt,
                "AXLE_OPENCLAW_BIN": fake,
                "AXLE_AGENT_DB_MIGRATE_MAX_MINUTES": "1",
                "AXLE_AGENT_DB_MIGRATE_HEADROOM_MIB": "1",
                "AXLE_AGENT_DB_MIGRATE_VERIFIER_DIR": verifier_dir,
                "AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": "27",
                **FREE_OK,
            })
            res = subprocess.run([sys.executable, "-c", preamble + body], env=env, capture_output=True, text=True)
            assert res.returncode != 0 and "timed out" in (res.stdout + res.stderr).lower(), (res.stdout, res.stderr)
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("doctor timeout fail-closed", test_doctor_timeout)

    # 20. Runtime targetSchemaVersion upper bound (signed 32-bit int max).
    def test_runtime_schema_max():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            os.makedirs(rt, exist_ok=True)
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res = run_migrate(rt, fake, {"AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": "2147483648"})
            assert res.returncode != 0 and "2147483647" in (res.stdout + res.stderr), (res.stdout, res.stderr)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("runtime targetSchemaVersion max bound", test_runtime_schema_max)

    # 21. Runtime verified release-to-schema mapping enforcement (exact match + highest known floor).
    def test_runtime_verified_schema_mapping():
        # 21a. Default mapping {"2026.10.35": 27}: target=21 must be refused before any stamp/DB
        #      handling for 2026.10.35, suffixed variants, unknown releases, and unparseable versions,
        #      never calling doctor and writing no stamp.
        for label, version_banner, expected_tokens in [
            ("mapped release 2026.10.35", f"OpenClaw {VER} (eff307f)", ("21", "27", VER)),
            ("suffixed prerelease variant", f"OpenClaw {VER}-rc.1 (eff307f)", ("21", "27", "unknown", f"{VER}-rc.1")),
            ("suffixed build variant", f"OpenClaw {VER}+custom.4", ("21", "27", "unknown", f"{VER}+custom.4")),
            ("unknown release 2026.10.10", "OpenClaw 2026.10.10 (abc1234)", ("21", "27", "unknown", "2026.10.10")),
            ("unknown release 2026.11.0", "OpenClaw 2026.11.0 (abc1234)", ("21", "27", "unknown", "2026.11.0")),
            ("unknown pre-2026.10 release", "OpenClaw 2026.9.5 (abc1234)", ("21", "27", "unknown", "2026.9.5")),
            ("unparseable banner", "OpenClaw dev-snapshot", ("21", "27", "parse")),
            ("empty version banner", "", ("21", "27", "parse")),
            ("extra dotted segment", f"OpenClaw {VER}.1 (eff307f)", ("21", "27", "parse")),
        ]:
            tmp = make_tmp()
            try:
                rt = os.path.join(tmp, "runtime")
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 21)
                call_log = os.path.join(tmp, "calls.log")
                fake = os.path.join(tmp, "openclaw")
                write_fake_openclaw(fake, version_banner, "sys.exit(0)")
                res = run_migrate(
                    rt,
                    fake,
                    {
                        "FAKE_CALL_LOG": call_log,
                        "AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": "21",
                        **FREE_OK,
                    },
                )
                assert res.returncode != 0, f"{label} with target 21 must refuse: {res.stdout} {res.stderr}"
                combined = (res.stdout + res.stderr).lower()
                for tok in expected_tokens:
                    assert tok.lower() in combined, (label, tok, res.stdout, res.stderr)
                assert call_count(call_log) == 0, f"{label} refusal must happen before doctor"
                assert not os.path.exists(os.path.join(rt, "state")), f"{label} refusal must write no stamp"
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

        # 21b. Default mapping {"2026.10.35": 27}: equal (27) and higher (28) targets pass
        #      for mapped, suffixed, unknown, and unparseable versions, and pre-2026.10 keeps
        #      its existing behavior when the target passes.
        for label, version_banner, stamp_ver, target in [
            ("mapped 2026.10.35 equal target 27", f"OpenClaw {VER} (eff307f)", VER, 27),
            ("mapped 2026.10.35 higher target 28", f"OpenClaw {VER} (eff307f)", VER, 28),
            ("suffixed variant equal target 27", f"OpenClaw {VER}-rc.1 (eff307f)", f"{VER}-rc.1", 27),
            ("unknown release equal target 27", "OpenClaw 2026.11.0 (abc1234)", "2026.11.0", 27),
            ("unknown release higher target 28", "OpenClaw 2026.11.0 (abc1234)", "2026.11.0", 28),
            ("unparseable banner equal target 27", "OpenClaw dev-snapshot", "OpenClaw_dev-snapshot", 27),
        ]:
            tmp = make_tmp()
            try:
                rt = os.path.join(tmp, "runtime")
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), target)
                call_log = os.path.join(tmp, "calls.log")
                fake = os.path.join(tmp, "openclaw")
                write_fake_openclaw(fake, version_banner, "sys.exit(0)")
                res = run_migrate(
                    rt,
                    fake,
                    {
                        "FAKE_CALL_LOG": call_log,
                        "AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": str(target),
                        **FREE_OK,
                    },
                )
                assert res.returncode == 0, (label, res.stdout, res.stderr)
                assert call_count(call_log) == 0
                stamp = read_stamp(rt, stamp_ver)
                assert stamp["openclawVersion"] == stamp_ver and stamp["schemaVersion"] == target and stamp["dbCount"] == 1, stamp
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

        # Pre-2026.10 with equal (27) and higher (28) target preserves existing pre-2026.10 behavior.
        for target in (27, 28):
            tmp = make_tmp()
            try:
                rt = os.path.join(tmp, "runtime")
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 21)
                call_log = os.path.join(tmp, "calls.log")
                fake = os.path.join(tmp, "openclaw")
                write_fake_openclaw(fake, "OpenClaw 2026.9.5 (abc1234)", "sys.exit(1)")
                res = run_migrate(
                    rt,
                    fake,
                    {
                        "FAKE_CALL_LOG": call_log,
                        "AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": str(target),
                        **FREE_OK,
                    },
                )
                assert res.returncode == 0, (target, res.stdout, res.stderr)
                assert call_count(call_log) == 0
                stamp = read_stamp(rt, "2026.9.5")
                assert stamp["schemaVersion"] == 21 and stamp["skipped"] == "pre-2026.10", stamp
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

        # 21c. Two-entry test-only mapping {"2026.10.35": 27, "2026.11.0": 29} rendered through
        #      the real chart template helper to exercise exact lookup vs the "highest known" rule.
        two_entry_tmp = make_tmp()
        try:
            two_chart = os.path.join(two_entry_tmp, "axle-spoke")
            shutil.copytree(chart_dir, two_chart, ignore=shutil.ignore_patterns("tests"))
            helpers_path = os.path.join(two_chart, "templates", "_helpers.tpl")
            patched_helpers, nsub = re.subn(
                r'(define\s+"axle-spoke\.agentDbMigrateSchemaMap"\s*-?\}\}\s*)\{[^}]+\}(\s*\{\{-?\s*end)',
                r'\1{"2026.10.35": 27, "2026.11.0": 29}\2',
                open(helpers_path, encoding="utf-8").read(),
                count=1,
            )
            assert nsub == 1, "failed to patch axle-spoke.agentDbMigrateSchemaMap in temp chart"
            with open(helpers_path, "w", encoding="utf-8") as fh:
                fh.write(patched_helpers)
            two_res = subprocess.run(
                [helm_bin, "template", "test-release", two_chart],
                capture_output=True,
                text=True,
            )
            assert two_res.returncode == 0, (two_res.stdout, two_res.stderr)
            two_docs = [d for d in yaml.safe_load_all(two_res.stdout) if d]
            two_dep = next(d for d in two_docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
            two_mig = next(c for c in two_dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "agent-db-migrate")
            two_body = two_mig["args"][0].split("<<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]

            # Refusals under {"2026.10.35": 27, "2026.11.0": 29} (highest known = 29):
            # - 2026.10.35 refuses 26 (< mapped 27)
            # - 2026.11.0 refuses 27 and 28 (< mapped 29)
            # - suffixed 2026.10.35-rc.1 and 2026.10.35+custom.4 count as unknown and refuse 27 & 28 (< highest 29)
            # - unknown 2026.12.0 and unparseable banner refuse 27 & 28 (< highest 29)
            # - pre-2026.10 2026.9.5 (unmapped) refuses 28 (< highest 29)
            for label, version_banner, target, expected_floor in [
                ("2-entry exact 2026.10.35 < 27", f"OpenClaw {VER} (eff307f)", 26, "27"),
                ("2-entry exact 2026.11.0 < 29 (27)", "OpenClaw 2026.11.0 (abc1234)", 27, "29"),
                ("2-entry exact 2026.11.0 < 29 (28)", "OpenClaw 2026.11.0 (abc1234)", 28, "29"),
                ("2-entry suffixed -rc.1 hits highest 29 (27)", f"OpenClaw {VER}-rc.1 (eff307f)", 27, "29"),
                ("2-entry suffixed +custom hits highest 29 (28)", f"OpenClaw {VER}+custom.4", 28, "29"),
                ("2-entry unknown 2026.12.0 hits highest 29 (27)", "OpenClaw 2026.12.0 (def5678)", 27, "29"),
                ("2-entry unknown 2026.12.0 hits highest 29 (28)", "OpenClaw 2026.12.0 (def5678)", 28, "29"),
                ("2-entry unparseable hits highest 29 (28)", "OpenClaw dev-snapshot", 28, "29"),
                ("2-entry unmapped pre-2026.10 hits highest 29 (28)", "OpenClaw 2026.9.5 (abc1234)", 28, "29"),
            ]:
                tmp = make_tmp()
                try:
                    rt = os.path.join(tmp, "runtime")
                    make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), target)
                    call_log = os.path.join(tmp, "calls.log")
                    fake = os.path.join(tmp, "openclaw")
                    write_fake_openclaw(fake, version_banner, "sys.exit(0)")
                    res = run_migrate(
                        rt,
                        fake,
                        {
                            "FAKE_CALL_LOG": call_log,
                            "AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": str(target),
                            **FREE_OK,
                        },
                        script_body=two_body,
                    )
                    assert res.returncode != 0, f"{label} must refuse: {res.stdout} {res.stderr}"
                    combined = res.stdout + res.stderr
                    assert str(target) in combined and expected_floor in combined, (label, combined)
                    assert call_count(call_log) == 0
                    assert not os.path.exists(os.path.join(rt, "state")), f"{label} must write no stamp"
                finally:
                    shutil.rmtree(tmp, ignore_errors=True)

            # Acceptances under {"2026.10.35": 27, "2026.11.0": 29}:
            # - exact 2026.10.35 accepts 27 (its mapped schema, even though highest known is 29!) and 28
            # - exact 2026.11.0 accepts 29 and 30
            # - suffixed, unknown, and unparseable accept 29 and 30
            for label, version_banner, stamp_ver, target in [
                ("2-entry exact 2026.10.35 accepts mapped 27", f"OpenClaw {VER} (eff307f)", VER, 27),
                ("2-entry exact 2026.10.35 accepts higher 28", f"OpenClaw {VER} (eff307f)", VER, 28),
                ("2-entry exact 2026.11.0 accepts mapped 29", "OpenClaw 2026.11.0 (abc1234)", "2026.11.0", 29),
                ("2-entry exact 2026.11.0 accepts higher 30", "OpenClaw 2026.11.0 (abc1234)", "2026.11.0", 30),
                ("2-entry suffixed -rc.1 accepts highest 29", f"OpenClaw {VER}-rc.1 (eff307f)", f"{VER}-rc.1", 29),
                ("2-entry suffixed +custom accepts highest 29", f"OpenClaw {VER}+custom.4", f"{VER}+custom.4", 29),
                ("2-entry unknown 2026.12.0 accepts highest 29", "OpenClaw 2026.12.0 (def5678)", "2026.12.0", 29),
                ("2-entry unknown 2026.12.0 accepts higher 30", "OpenClaw 2026.12.0 (def5678)", "2026.12.0", 30),
                ("2-entry unparseable accepts highest 29", "OpenClaw dev-snapshot", "OpenClaw_dev-snapshot", 29),
            ]:
                tmp = make_tmp()
                try:
                    rt = os.path.join(tmp, "runtime")
                    make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), target)
                    call_log = os.path.join(tmp, "calls.log")
                    fake = os.path.join(tmp, "openclaw")
                    write_fake_openclaw(fake, version_banner, "sys.exit(0)")
                    res = run_migrate(
                        rt,
                        fake,
                        {
                            "FAKE_CALL_LOG": call_log,
                            "AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": str(target),
                            **FREE_OK,
                        },
                        script_body=two_body,
                    )
                    assert res.returncode == 0, (label, res.stdout, res.stderr)
                    assert call_count(call_log) == 0
                    stamp = read_stamp(rt, stamp_ver)
                    assert stamp["openclawVersion"] == stamp_ver and stamp["schemaVersion"] == target, stamp
                finally:
                    shutil.rmtree(tmp, ignore_errors=True)

            # Pre-2026.10 2026.9.5 passing target 29 preserves pre-2026.10 behavior.
            tmp = make_tmp()
            try:
                rt = os.path.join(tmp, "runtime")
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 21)
                call_log = os.path.join(tmp, "calls.log")
                fake = os.path.join(tmp, "openclaw")
                write_fake_openclaw(fake, "OpenClaw 2026.9.5 (abc1234)", "sys.exit(1)")
                res = run_migrate(
                    rt,
                    fake,
                    {
                        "FAKE_CALL_LOG": call_log,
                        "AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": "29",
                        **FREE_OK,
                    },
                    script_body=two_body,
                )
                assert res.returncode == 0, (res.stdout, res.stderr)
                assert call_count(call_log) == 0
                stamp = read_stamp(rt, "2026.9.5")
                assert stamp["schemaVersion"] == 21 and stamp["skipped"] == "pre-2026.10", stamp
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
        finally:
            shutil.rmtree(two_entry_tmp, ignore_errors=True)

    check("runtime verified release-to-schema mapping (exact match + highest known)", test_runtime_verified_schema_mapping)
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
render --set gateway.agentDbMigrate.targetSchemaVersion=2147483647 >/dev/null 2>&1 || fail "targetSchemaVersion=2147483647 rejected"
! render --set gateway.agentDbMigrate.targetSchemaVersion=2147483648 >/dev/null 2>&1 || fail "targetSchemaVersion=2147483648 accepted"
! render --set gateway.agentDbMigrate.unsafeAllowSchemaDowngrade=true >/dev/null 2>&1 || fail "removed unsafeAllowSchemaDowngrade=true accepted"
! render --set gateway.agentDbMigrate.unsafeAllowSchemaDowngrade=false >/dev/null 2>&1 || fail "removed unsafeAllowSchemaDowngrade=false accepted"

# Render-time verified release-to-schema targetSchemaVersion enforcement (no bypass for any image).
CUSTOM_GW_IMAGE="registry.example.com/axle/gateway@sha256:1111111111111111111111111111111111111111111111111111111111111111"

# Default image with targetSchemaVersion=21 fails with target, appVersion, and verified schema.
if render --set gateway.agentDbMigrate.targetSchemaVersion=21 >"$out" 2>"$err_out"; then
  fail "default image with targetSchemaVersion=21 unexpectedly rendered"
fi
python3 - "$err_out" <<'PY' || fail "default image targetSchemaVersion=21 error message missing required details"
import sys
err = open(sys.argv[1], encoding="utf-8").read()
for needle in ("21", "27", "2026.10.35"):
    assert needle in err, (needle, err)
assert "unsafeAllowSchemaDowngrade" not in err, err
print("default image target=21 refused ok")
PY

# Custom image with targetSchemaVersion=21 also fails (no bypass for any image).
if render \
  --set "images.gateway=${CUSTOM_GW_IMAGE}" \
  --set gateway.agentDbMigrate.targetSchemaVersion=21 >"$out" 2>"$err_out"; then
  fail "custom image with targetSchemaVersion=21 unexpectedly rendered"
fi
python3 - "$err_out" <<'PY' || fail "custom image targetSchemaVersion=21 error message missing required details"
import sys
err = open(sys.argv[1], encoding="utf-8").read()
for needle in ("21", "27", "2026.10.35"):
    assert needle in err, (needle, err)
assert "unsafeAllowSchemaDowngrade" not in err, err
print("custom image target=21 refused ok")
PY

# Default (no override), targetSchemaVersion=27, and targetSchemaVersion=28 render cleanly
# for both default and custom images without any downgrade warning annotation, env var, or NOTES warning.
# shellcheck disable=SC2119  # render chart defaults
render > "$out"
KUBECONFIG=/dev/null "${HELM}" install --dry-run=client test-release "${CHART_DIR}" > "$notes_out"
python3 - "$out" "$notes_out" <<'PY' || fail "default render contract failed"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
assert "axle.dev/agent-db-migrate-warning" not in dep["metadata"].get("annotations", {}), dep["metadata"].get("annotations")
mig = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "agent-db-migrate")
env_map = {e["name"]: e.get("value") for e in mig["env"]}
assert env_map["AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA"] == "27", env_map
assert "AXLE_AGENT_DB_MIGRATE_UNSAFE_ALLOW_SCHEMA_DOWNGRADE" not in env_map, env_map
notes_section = open(sys.argv[2], encoding="utf-8").read().split("\nNOTES:\n", 1)[1]
assert "WARNING:" not in notes_section, notes_section
print("default render clean ok")
PY

for target_ver in 27 28; do
  render --set "gateway.agentDbMigrate.targetSchemaVersion=${target_ver}" > "$out"
  python3 - "$out" "$target_ver" <<'PY' || fail "default image targetSchemaVersion=${target_ver} failed"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
mig = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "agent-db-migrate")
env_map = {e["name"]: e.get("value") for e in mig["env"]}
assert env_map["AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA"] == sys.argv[2], env_map
assert "axle.dev/agent-db-migrate-warning" not in dep["metadata"].get("annotations", {})
print(f"default image target={sys.argv[2]} accepted ok")
PY

  render --set "images.gateway=${CUSTOM_GW_IMAGE}" --set "gateway.agentDbMigrate.targetSchemaVersion=${target_ver}" > "$out"
  python3 - "$out" "$target_ver" <<'PY' || fail "custom image targetSchemaVersion=${target_ver} failed"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
mig = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "agent-db-migrate")
env_map = {e["name"]: e.get("value") for e in mig["env"]}
assert env_map["AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA"] == sys.argv[2], env_map
assert "axle.dev/agent-db-migrate-warning" not in dep["metadata"].get("annotations", {})
print(f"custom image target={sys.argv[2]} accepted ok")
PY
done

# Disabled agentDbMigrate with targetSchemaVersion=21 still renders cleanly.
render --set gateway.agentDbMigrate.enabled=false --set gateway.agentDbMigrate.targetSchemaVersion=21 > "$out"
python3 - "$out" <<'PY' || fail "disabled agentDbMigrate with targetSchemaVersion=21 failed"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
assert "axle.dev/agent-db-migrate-warning" not in dep["metadata"].get("annotations", {})
print("disabled gate with target=21 ok")
PY

pass
