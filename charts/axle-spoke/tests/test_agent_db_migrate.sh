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

python3 - "$out" "$CHART_DIR" "$REPO_DIR" "$HELM" <<'PY' || fail "default agent-db-migrate render/behavior contract failed"
import json, os, re, shutil, sqlite3, subprocess, sys, tempfile, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1], encoding="utf-8")) if d]
chart_dir = sys.argv[2]
repo_dir = sys.argv[3]
helm_bin = sys.argv[4]


def render_chart_dir(target_chart_dir, extra_args=()):
    return subprocess.run(
        [helm_bin, "template", "test-release", target_chart_dir, *extra_args],
        capture_output=True,
        text=True,
    )


def get_gateway_deployment(rendered_docs):
    return next(d for d in rendered_docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")


def get_verifier_configmap(rendered_docs):
    return next((d for d in rendered_docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "agent-db-migrate"), None)


def get_migrate_container(dep_doc):
    return next(c for c in dep_doc["spec"]["template"]["spec"]["initContainers"] if c["name"] == "agent-db-migrate")


def extract_python_body(mig_container):
    script = mig_container["args"][0]
    return script.split("<<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]


def make_k8s_configmap_mount(parent_dir, filename, content_bytes, readonly=True):
    """Materialize a ConfigMap volume mount using Kubernetes's ..timestamp / ..data symlink layout."""
    backing_name = "..2026_12_29_00_00_00.000000"
    backing_dir = os.path.join(parent_dir, backing_name)
    os.makedirs(backing_dir, exist_ok=True)
    real_file = os.path.join(backing_dir, filename)
    with open(real_file, "wb") as fh:
        fh.write(content_bytes)
    os.symlink(backing_name, os.path.join(parent_dir, "..data"))
    os.symlink(os.path.join("..data", filename), os.path.join(parent_dir, filename))
    if readonly:
        os.chmod(real_file, 0o444)
        os.chmod(backing_dir, 0o555)
        os.chmod(parent_dir, 0o555)
    return backing_dir, real_file


def cleanup_ro_tree(root):
    for walk_root, dirs, files in os.walk(root, topdown=True, followlinks=False):
        try:
            os.chmod(walk_root, 0o700)
        except OSError:
            pass
        for d in dirs:
            p = os.path.join(walk_root, d)
            if not os.path.islink(p):
                try:
                    os.chmod(p, 0o700)
                except OSError:
                    pass
        for f in files:
            p = os.path.join(walk_root, f)
            if not os.path.islink(p):
                try:
                    os.chmod(p, 0o600)
                except OSError:
                    pass
    shutil.rmtree(root, ignore_errors=True)


dep = get_gateway_deployment(docs)
pod_ann = dep["spec"]["template"]["metadata"].get("annotations", {})
spec = dep["spec"]["template"]["spec"]
inits = spec["initContainers"]
names = [c["name"] for c in inits]
assert names == ["unpack-pack", "verify-pack", "compose-config", "agent-db-migrate", "sidecar"], names

mig = get_migrate_container(dep)
gw = next(c for c in spec["containers"] if c["name"] == "gateway")
sidecar = next(c for c in inits if c["name"] == "sidecar")

# Same image, securityContext, dedicated migration resources, gateway-env, and no K8s API token.
assert mig["image"] == gw["image"], (mig["image"], gw["image"])
assert mig["securityContext"] == gw["securityContext"]
assert mig["resources"]["requests"]["memory"] == "512Mi", mig["resources"]
assert mig["resources"]["limits"]["memory"] == "2Gi", mig["resources"]
assert {"configMapRef": {"name": "gateway-env"}} in mig.get("envFrom", []), mig.get("envFrom")

mounts = {m["mountPath"]: m for m in mig["volumeMounts"]}
# Must mount subPath: runtime (never PVC root at /home/node/.openclaw).
assert "/home/node/.openclaw" not in mounts, mounts
assert mounts["/home/node/.openclaw/runtime"]["subPath"] == "runtime", mounts["/home/node/.openclaw/runtime"]
assert mounts["/home/node/.openclaw/overlay"].get("readOnly") is True, mounts["/home/node/.openclaw/overlay"]
assert "/var/run/secrets/kubernetes.io/serviceaccount" not in mounts, mounts

env_map = {e["name"]: e for e in mig.get("env", [])}
assert env_map["AXLE_AGENT_DB_MIGRATE_MAX_MINUTES"]["value"] == "45", env_map.get("AXLE_AGENT_DB_MIGRATE_MAX_MINUTES")
assert env_map["AXLE_AGENT_DB_MIGRATE_HEADROOM_MIB"]["value"] == "1024", env_map.get("AXLE_AGENT_DB_MIGRATE_HEADROOM_MIB")
for secret_key in ("GATEWAY_AUTH_TOKEN", "LLM_PROXY_KEY", "MCP_TOKEN"):
    assert secret_key in env_map and "secretKeyRef" in env_map[secret_key].get("valueFrom", {}), secret_key

# Track verifier ConfigMap and pin-consistency checks separately so behavioral tests also run.
render_errors = []
cm_mig = get_verifier_configmap(docs)
if cm_mig is None:
    render_errors.append("ConfigMap/agent-db-migrate missing")
    cm_verifier_text = ""
else:
    cm_verifier_text = cm_mig.get("data", {}).get("stamp_verify.py", "")
    if not isinstance(cm_verifier_text, str) or not cm_verifier_text:
        render_errors.append("ConfigMap/agent-db-migrate data['stamp_verify.py'] is missing or empty")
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

checksum_verify = pod_ann.get("checksum/agent-db-verify")
if not isinstance(checksum_verify, str) or not checksum_verify:
    render_errors.append(f"gateway pod template annotation checksum/agent-db-verify missing or empty: {checksum_verify!r}")

verifier_sha_env = env_map.get("AXLE_AGENT_DB_MIGRATE_VERIFIER_SHA256", {}).get("value")
if not isinstance(verifier_sha_env, str) or not verifier_sha_env:
    render_errors.append(
        f"agent-db-migrate env AXLE_AGENT_DB_MIGRATE_VERIFIER_SHA256 missing or empty: "
        f"{env_map.get('AXLE_AGENT_DB_MIGRATE_VERIFIER_SHA256')!r}"
    )
VERIFIER_SHA256 = verifier_sha_env or ""

body = extract_python_body(mig)

chart_meta = yaml.safe_load(open(os.path.join(chart_dir, "Chart.yaml"), encoding="utf-8"))
chart_app_ver = str(chart_meta.get("appVersion", ""))
chart_values = yaml.safe_load(open(os.path.join(chart_dir, "values.yaml"), encoding="utf-8"))
adm_values = chart_values.get("gateway", {}).get("agentDbMigrate", {})
values_target = adm_values.get("targetSchemaVersion")

dockerfile_text = open(os.path.join(repo_dir, "services", "gateway-image", "Dockerfile"), encoding="utf-8").read()
df_match = re.search(r"^ARG OPENCLAW_VERSION=([^\s]+)$", dockerfile_text, re.MULTILINE)
df_ver = df_match.group(1) if df_match else ""
if chart_app_ver != df_ver:
    render_errors.append(
        f"Chart.yaml appVersion ({chart_app_ver!r}) differs from services/gateway-image/Dockerfile OPENCLAW_VERSION ({df_ver!r})"
    )

target_schema_env = env_map.get("AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA", {}).get("value")
if not isinstance(target_schema_env, str) or not target_schema_env.isdigit() or int(target_schema_env) < 1:
    raise AssertionError(f"rendered AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA invalid: {env_map.get('AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA')!r}")

VER = chart_app_ver
TARGET_SCHEMA = int(target_schema_env)
LOWER_SCHEMA = max(1, TARGET_SCHEMA - 1)
OLD_SCHEMA = max(1, TARGET_SCHEMA - 6)
HIGHER_SCHEMA = TARGET_SCHEMA + 1
STAMP_NAME = f".agent-db-migrated-{VER}"

ver_match = re.match(r"^(\d+)\.(\d+)\.(\d+)$", VER)
assert ver_match, f"Chart.yaml appVersion {VER!r} must match X.Y.Z"
ver_year, ver_minor, ver_patch = (int(g) for g in ver_match.groups())

UNKNOWN_PATCH_VER = f"{ver_year}.{ver_minor}.{ver_patch + 10}"
NEXT_VER = f"{ver_year}.{ver_minor + 1}.0"
NEXT_NEXT_VER = f"{ver_year}.{ver_minor + 2}.0"
UNMAPPED_CHART_VER = f"{ver_year}.99.99"

if values_target != TARGET_SCHEMA:
    render_errors.append(
        f"values.yaml targetSchemaVersion ({values_target!r}) does not match rendered AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA ({TARGET_SCHEMA}) for OpenClaw {VER!r}"
    )

# Unmapped Chart.yaml appVersion must fail rendering.
unmapped_tmp = tempfile.mkdtemp()
try:
    unmapped_chart = os.path.join(unmapped_tmp, "axle-spoke")
    shutil.copytree(chart_dir, unmapped_chart, ignore=shutil.ignore_patterns("tests"))
    unmapped_chart_yaml = os.path.join(unmapped_chart, "Chart.yaml")
    chart_text = open(unmapped_chart_yaml, encoding="utf-8").read()
    patched_chart_text, nsub = re.subn(
        r'^appVersion:\s*.*$', f'appVersion: "{UNMAPPED_CHART_VER}"', chart_text, count=1, flags=re.MULTILINE
    )
    assert nsub == 1, "failed to patch appVersion in temp Chart.yaml"
    with open(unmapped_chart_yaml, "w", encoding="utf-8") as fh:
        fh.write(patched_chart_text)
    unmapped_res = render_chart_dir(unmapped_chart)
    if unmapped_res.returncode == 0:
        render_errors.append(f"unmapped Chart.yaml appVersion ({UNMAPPED_CHART_VER}) unexpectedly rendered")
    else:
        unmapped_err = unmapped_res.stdout + unmapped_res.stderr
        if UNMAPPED_CHART_VER not in unmapped_err or "agentDbMigrateSchemaMap" not in unmapped_err:
            render_errors.append(
                f"unmapped appVersion failure message missing expected detail: {unmapped_err!r}"
            )
finally:
    shutil.rmtree(unmapped_tmp, ignore_errors=True)

# Prepare a read-only verifier directory matching the pod's Kubernetes ConfigMap symlink mount.
verifier_dir = os.path.realpath(tempfile.mkdtemp())
make_k8s_configmap_mount(verifier_dir, "stamp_verify.py", cm_verifier_text.encode("utf-8"), readonly=True)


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


def read_stamp(rt, ver=VER):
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
    env["AXLE_AGENT_DB_MIGRATE_VERIFIER_SHA256"] = VERIFIER_SHA256
    env["AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA"] = str(TARGET_SCHEMA)
    if extra_env:
        for k, v in extra_env.items():
            if v is None:
                env.pop(k, None)
            else:
                env[k] = v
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
failures = list(render_errors)


def check(name, fn):
    try:
        fn()
        print(f"{name} ok")
    except Exception as exc:
        failures.append(f"{name}: {exc}")
        print(f"FAIL {name}: {exc}")


try:
    # 0. checksum/agent-db-verify is stable across renders, unaffected by unrelated
    #    configmaps.yaml changes, and changes when stamp_verify.py is edited in a temporary
    #    chart copy; rendered ConfigMap content + rendered env hash work across trailing-newline shapes.
    def test_checksum_agent_db_verify():
        assert isinstance(checksum_verify, str) and checksum_verify, "checksum/agent-db-verify annotation missing on default render"
        res_same = render_chart_dir(chart_dir)
        assert res_same.returncode == 0, (res_same.stdout, res_same.stderr)
        same_ann = get_gateway_deployment([d for d in yaml.safe_load_all(res_same.stdout) if d])["spec"]["template"]["metadata"].get("annotations", {})
        assert same_ann.get("checksum/agent-db-verify") == checksum_verify, (
            same_ann.get("checksum/agent-db-verify"),
            checksum_verify,
        )

        # Unrelated ConfigMap change updates checksum/base but leaves checksum/agent-db-verify unchanged.
        res_unrelated = render_chart_dir(chart_dir, ("--set", "pack.version=9.9.9"))
        assert res_unrelated.returncode == 0, (res_unrelated.stdout, res_unrelated.stderr)
        unrelated_ann = get_gateway_deployment([d for d in yaml.safe_load_all(res_unrelated.stdout) if d])["spec"]["template"]["metadata"].get("annotations", {})
        assert unrelated_ann.get("checksum/base") != pod_ann.get("checksum/base"), "expected pack.version change to alter checksum/base"
        assert unrelated_ann.get("checksum/agent-db-verify") == checksum_verify, (
            "unrelated configmaps.yaml change must not alter checksum/agent-db-verify"
        )

        # Modifying files/agent-db-migrate/stamp_verify.py in a temporary chart copy (including
        # stripped and double trailing newlines) changes checksum/agent-db-verify and the rendered
        # env hash, and the rendered ConfigMap bytes run cleanly with the rendered env hash.
        orig_verifier_bytes = open(os.path.join(chart_dir, "files", "agent-db-migrate", "stamp_verify.py"), "rb").read()
        for label, mod_bytes in [
            ("edited with trailing newline", orig_verifier_bytes + b"\n# checksum rollout test\n"),
            ("no trailing newline", orig_verifier_bytes.rstrip(b"\n") + b"\n# no-trailing-nl"),
            ("double trailing newline", orig_verifier_bytes.rstrip(b"\n") + b"\n# double-trailing-nl\n\n"),
        ]:
            tmp = make_tmp()
            try:
                mod_chart = os.path.join(tmp, "axle-spoke")
                shutil.copytree(chart_dir, mod_chart, ignore=shutil.ignore_patterns("tests"))
                mod_verifier = os.path.join(mod_chart, "files", "agent-db-migrate", "stamp_verify.py")
                with open(mod_verifier, "wb") as fh:
                    fh.write(mod_bytes)
                res_mod = render_chart_dir(mod_chart)
                assert res_mod.returncode == 0, (label, res_mod.stdout, res_mod.stderr)
                mod_docs = [d for d in yaml.safe_load_all(res_mod.stdout) if d]
                mod_dep = get_gateway_deployment(mod_docs)
                mod_ann = mod_dep["spec"]["template"]["metadata"].get("annotations", {})
                mod_checksum = mod_ann.get("checksum/agent-db-verify")
                assert isinstance(mod_checksum, str) and mod_checksum and mod_checksum != checksum_verify, (
                    label,
                    mod_checksum,
                    checksum_verify,
                )
                mod_mig = get_migrate_container(mod_dep)
                mod_env = {e["name"]: e.get("value") for e in mod_mig.get("env", [])}
                mod_sha = mod_env.get("AXLE_AGENT_DB_MIGRATE_VERIFIER_SHA256")
                assert isinstance(mod_sha, str) and mod_sha and mod_sha != VERIFIER_SHA256, (
                    label,
                    mod_sha,
                    VERIFIER_SHA256,
                )
                mod_cm = get_verifier_configmap(mod_docs)
                assert mod_cm is not None, label
                mod_cm_bytes = mod_cm["data"]["stamp_verify.py"].encode("utf-8")

                # Running the modified chart's rendered script with its rendered ConfigMap bytes
                # and rendered env hash works against a temporary DB.
                mod_vdir = os.path.join(tmp, "vdir")
                os.makedirs(mod_vdir)
                make_k8s_configmap_mount(mod_vdir, "stamp_verify.py", mod_cm_bytes, readonly=True)
                rt = os.path.join(tmp, "runtime")
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), TARGET_SCHEMA)
                fake = os.path.join(tmp, "openclaw")
                write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
                run_res = run_migrate(
                    rt,
                    fake,
                    {
                        "AXLE_AGENT_DB_MIGRATE_VERIFIER_DIR": mod_vdir,
                        "AXLE_AGENT_DB_MIGRATE_VERIFIER_SHA256": mod_sha,
                        **FREE_OK,
                    },
                    script_body=extract_python_body(mod_mig),
                )
                assert run_res.returncode == 0, (label, run_res.stdout, run_res.stderr)
                assert read_stamp(rt)["schemaVersion"] == TARGET_SCHEMA

                # The original ConfigMap bytes are refused under the modified chart's hash.
                rt_mismatch = os.path.join(tmp, "runtime-mismatch")
                make_db(os.path.join(rt_mismatch, "agents", "main", "agent", "openclaw-agent.sqlite"), TARGET_SCHEMA)
                mismatch_res = run_migrate(
                    rt_mismatch,
                    fake,
                    {
                        "AXLE_AGENT_DB_MIGRATE_VERIFIER_SHA256": mod_sha,
                        **FREE_OK,
                    },
                    script_body=extract_python_body(mod_mig),
                )
                assert mismatch_res.returncode != 0, (label, mismatch_res.stdout, mismatch_res.stderr)
                assert not os.path.exists(os.path.join(rt_mismatch, "state", STAMP_NAME))
            finally:
                cleanup_ro_tree(tmp)

    check("checksum/agent-db-verify stability, isolation, and verifier change", test_checksum_agent_db_verify)

    # 0b. Verifier integrity check: tampered verifier is refused before its code runs or DBs/stamps
    #     are touched; missing/malformed hash is refused; rendered ConfigMap content with rendered
    #     hash works through a Kubernetes-style symlink mount without creating .pyc files.
    def test_verifier_integrity():
        # Tampered verifier with executable side effect must be refused before running any code.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db, OLD_SCHEMA)
            stamp_p = write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": OLD_SCHEMA, "dbCount": 1})
            before_stamp = open(stamp_p, "rb").read()
            tamper_marker = os.path.join(tmp, "tamper-executed.txt")
            tamper_dir = os.path.join(tmp, "tamper-vdir")
            os.makedirs(tamper_dir)
            make_k8s_configmap_mount(
                tamper_dir,
                "stamp_verify.py",
                (
                    f"import os\nopen({tamper_marker!r}, 'w', encoding='utf-8').write('ran')\n"
                    "raise RuntimeError('should not execute')\n"
                ).encode("utf-8"),
                readonly=True,
            )
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", bump_all_to(TARGET_SCHEMA, exit_code=0))

            res = run_migrate(
                rt,
                fake,
                {
                    "FAKE_CALL_LOG": call_log,
                    "AXLE_AGENT_DB_MIGRATE_VERIFIER_DIR": tamper_dir,
                    **FREE_OK,
                },
            )
            assert res.returncode != 0, "tampered verifier must fail closed"
            assert "sha256" in (res.stdout + res.stderr).lower() or "mismatch" in (res.stdout + res.stderr).lower(), (
                res.stdout,
                res.stderr,
            )
            assert not os.path.exists(tamper_marker), "tampered verifier code must NOT execute"
            assert call_count(call_log) == 0, "tampered verifier must not invoke openclaw"
            assert read_ver(db) == OLD_SCHEMA, "DB must remain untouched on tampered verifier"
            assert open(stamp_p, "rb").read() == before_stamp, "existing stamp must remain untouched on tampered verifier"

            # Subtle 1-byte tamper on real rendered ConfigMap content also fails closed.
            subtle_dir = os.path.join(tmp, "subtle-vdir")
            os.makedirs(subtle_dir)
            make_k8s_configmap_mount(
                subtle_dir,
                "stamp_verify.py",
                cm_verifier_text.encode("utf-8") + b" ",
                readonly=True,
            )
            rt_subtle = os.path.join(tmp, "runtime-subtle")
            db_subtle = os.path.join(rt_subtle, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db_subtle, TARGET_SCHEMA)
            res_subtle = run_migrate(
                rt_subtle,
                fake,
                {
                    "FAKE_CALL_LOG": call_log,
                    "AXLE_AGENT_DB_MIGRATE_VERIFIER_DIR": subtle_dir,
                    **FREE_OK,
                },
            )
            assert res_subtle.returncode != 0, "1-byte tampered verifier must fail closed"
            assert call_count(call_log) == 0
            assert read_ver(db_subtle) == TARGET_SCHEMA
            assert not os.path.exists(os.path.join(rt_subtle, "state", STAMP_NAME))

            # Missing (unset / empty) and malformed hashes are refused before verifier code runs.
            for label, bad_hash in [
                ("unset", None),
                ("empty", ""),
                ("short", "deadbeef"),
                ("non-hex", "z" * 64),
                ("trailing space", VERIFIER_SHA256 + " "),
                ("trailing newline", VERIFIER_SHA256 + "\n"),
            ]:
                for v_label, v_dir in [("real verifier", verifier_dir), ("sentinel verifier", tamper_dir)]:
                    rt_bad = os.path.join(tmp, f"rt-{label.replace(' ', '_')}-{v_label.replace(' ', '_')}")
                    db_bad = os.path.join(rt_bad, "agents", "main", "agent", "openclaw-agent.sqlite")
                    make_db(db_bad, TARGET_SCHEMA)
                    res_bad = run_migrate(
                        rt_bad,
                        fake,
                        {
                            "FAKE_CALL_LOG": call_log,
                            "AXLE_AGENT_DB_MIGRATE_VERIFIER_DIR": v_dir,
                            "AXLE_AGENT_DB_MIGRATE_VERIFIER_SHA256": bad_hash,
                            **FREE_OK,
                        },
                    )
                    assert res_bad.returncode != 0, (label, v_label, res_bad.stdout, res_bad.stderr)
                    assert "AXLE_AGENT_DB_MIGRATE_VERIFIER_SHA256" in (res_bad.stdout + res_bad.stderr), (
                        label,
                        v_label,
                        res_bad.stdout,
                        res_bad.stderr,
                    )
                    assert not os.path.exists(tamper_marker), (label, v_label, "verifier code must not run")
                    assert call_count(call_log) == 0
                    assert read_ver(db_bad) == TARGET_SCHEMA
                    assert not os.path.exists(os.path.join(rt_bad, "state", STAMP_NAME))

            # Non-regular verifier path (directory) fails closed.
            dir_vdir = os.path.join(tmp, "dir-vdir")
            os.makedirs(os.path.join(dir_vdir, "stamp_verify.py"))
            rt_dir = os.path.join(tmp, "rt-dir")
            make_db(os.path.join(rt_dir, "agents", "main", "agent", "openclaw-agent.sqlite"), TARGET_SCHEMA)
            res_dir = run_migrate(
                rt_dir,
                fake,
                {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_VERIFIER_DIR": dir_vdir, **FREE_OK},
            )
            assert res_dir.returncode != 0, (res_dir.stdout, res_dir.stderr)
            assert call_count(call_log) == 0
            assert not os.path.exists(os.path.join(rt_dir, "state", STAMP_NAME))

            # Writable Kubernetes ConfigMap symlink mount works with rendered ConfigMap bytes
            # and rendered env hash, and writes no __pycache__ or .pyc files.
            rw_vdir = os.path.join(tmp, "rw-k8s-vdir")
            os.makedirs(rw_vdir)
            rw_backing, _ = make_k8s_configmap_mount(
                rw_vdir,
                "stamp_verify.py",
                cm_verifier_text.encode("utf-8"),
                readonly=False,
            )
            rt_ok = os.path.join(tmp, "rt-ok")
            make_db(os.path.join(rt_ok, "agents", "main", "agent", "openclaw-agent.sqlite"), TARGET_SCHEMA)
            res_ok = run_migrate(
                rt_ok,
                fake,
                {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_VERIFIER_DIR": rw_vdir, **FREE_OK},
            )
            assert res_ok.returncode == 0, (res_ok.stdout, res_ok.stderr)
            assert read_stamp(rt_ok)["schemaVersion"] == TARGET_SCHEMA
            assert not os.path.exists(os.path.join(rw_vdir, "__pycache__")), "must not write __pycache__"
            assert not os.path.exists(os.path.join(rw_backing, "__pycache__")), "must not write __pycache__ in backing dir"
            for check_dir in (rw_vdir, rw_backing):
                assert not any(n.endswith(".pyc") for n in os.listdir(check_dir)), os.listdir(check_dir)
        finally:
            cleanup_ro_tree(tmp)

    check("verifier sha256 integrity check (tamper, missing/malformed hash, symlink mount, no .pyc)", test_verifier_integrity)

    # 1. Upgrade OLD_SCHEMA -> TARGET_SCHEMA succeeds when `openclaw doctor --fix --non-interactive`
    #    exits 1 (container has no systemd/launchd service) and DBs independently verify at TARGET_SCHEMA;
    #    stale readonly-v2 temp dirs are swept first; second boot re-verifies and skips doctor.
    def test_upgrade_exit1_and_good_restart():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db_main = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            db_eng = os.path.join(rt, "agents", "engineering", "agent", "openclaw-agent.sqlite")
            make_db(db_main, OLD_SCHEMA)
            make_db(db_eng, OLD_SCHEMA)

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
                bump_all_to(TARGET_SCHEMA, exit_code=1, message="Doctor could not complete maintenance. Check the reported service state."),
            )

            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res.returncode == 0, (res.stdout, res.stderr)
            assert not os.path.exists(stale), "stale readonly-v2 dir must be swept"
            assert os.path.isfile(keep), "unrelated runtime/tmp files must stay"
            assert read_ver(db_main) == TARGET_SCHEMA and read_ver(db_eng) == TARGET_SCHEMA
            stamp = read_stamp(rt, VER)
            assert stamp["openclawVersion"] == VER and stamp["schemaVersion"] == TARGET_SCHEMA and stamp["dbCount"] == 2
            assert stamp["doctorExitCode"] == 1 and "skipped" not in stamp, stamp
            assert (os.stat(os.path.join(rt, "state", STAMP_NAME)).st_mode & 0o777) == 0o640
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

    check("upgrade migration + exit-1 tolerance + verified stamp reuse + readonly-v2 sweep", test_upgrade_exit1_and_good_restart)

    # 2. Full disk fails with clear free-space message and leaves DBs and existing stamp untouched.
    def test_full_disk():
        # 2a. No stamp present + OLD_SCHEMA DB.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db_main = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db_main, OLD_SCHEMA, payload_bytes=200000)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")

            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res.returncode != 0, "full disk must fail"
            combined = (res.stdout + res.stderr).lower()
            assert "free space" in combined or "insufficient" in combined, combined
            assert not os.path.exists(call_log), "doctor must not run when disk is full"
            assert read_ver(db_main) == OLD_SCHEMA, "DB must be untouched"
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 2b. Pre-existing stale stamp + LOWER_SCHEMA DB -> stamp bytes stay untouched and doctor is not called.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db_main = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db_main, LOWER_SCHEMA, payload_bytes=200000)
            stamp_p = write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": LOWER_SCHEMA, "dbCount": 1})
            before_bytes = open(stamp_p, "rb").read()
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")

            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res.returncode != 0, "full disk with stale stamp must fail"
            combined = (res.stdout + res.stderr).lower()
            assert "free space" in combined or "insufficient" in combined, combined
            assert not os.path.exists(call_log), "doctor must not run when disk is full"
            assert read_ver(db_main) == LOWER_SCHEMA, "DB must be untouched"
            assert open(stamp_p, "rb").read() == before_bytes, "existing stale stamp must remain untouched on failed preflight"
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("full disk fail-closed (no stamp and existing stale stamp untouched)", test_full_disk)

    # 3. Mixed PRAGMA user_version after doctor fails closed and writes no stamp.
    def test_mixed_versions():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), OLD_SCHEMA)
            make_db(os.path.join(rt, "agents", "engineering", "agent", "openclaw-agent.sqlite"), OLD_SCHEMA)
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(
                fake,
                f"OpenClaw {VER} (eff307f)",
                f"""
p = os.path.join(os.environ["OPENCLAW_STATE_DIR"], "agents", "main", "agent", "openclaw-agent.sqlite")
con = sqlite3.connect(p)
con.execute("PRAGMA user_version = {TARGET_SCHEMA}")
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

    # 4. Stuck at OLD_SCHEMA on pinned release fails closed and writes no stamp.
    def test_stuck_old_schema():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), OLD_SCHEMA)
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res = run_migrate(rt, fake, FREE_OK)
            assert res.returncode != 0, f"unmigrated v{OLD_SCHEMA} DB on {VER} must fail closed"
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("stuck older schema fail-closed", test_stuck_old_schema)

    # 5. LOWER_SCHEMA without progress fails closed on both exit 0 and exit 1, writing no stamp.
    def test_lower_schema_no_progress():
        for code in (0, 1):
            tmp = make_tmp()
            try:
                rt = os.path.join(tmp, "runtime")
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), LOWER_SCHEMA)
                make_db(os.path.join(rt, "agents", "helper", "agent", "openclaw-agent.sqlite"), LOWER_SCHEMA)
                fake = os.path.join(tmp, "openclaw")
                write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", f"sys.exit({code})")
                res = run_migrate(rt, fake, FREE_OK)
                assert res.returncode != 0, f"v{LOWER_SCHEMA} without progress (exit {code}) must fail closed: {res.stdout} {res.stderr}"
                assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME)), f"stamp must not be written for v{LOWER_SCHEMA} (exit {code})"
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

    check("lower schema without progress fail-closed (exit 0 and exit 1)", test_lower_schema_no_progress)

    # 6. Unsupported doctor exit codes (2, 137) fail closed even when DBs reached TARGET_SCHEMA.
    def test_unsupported_doctor_exits():
        for code in (2, 137):
            tmp = make_tmp()
            try:
                rt = os.path.join(tmp, "runtime")
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), OLD_SCHEMA)
                fake = os.path.join(tmp, "openclaw")
                write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", bump_all_to(TARGET_SCHEMA, exit_code=code))
                res = run_migrate(rt, fake, FREE_OK)
                assert res.returncode != 0, f"doctor exit {code} must fail closed even if DBs reached v{TARGET_SCHEMA}"
                assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME)), f"stamp must not be written on exit {code}"
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

    check("unsupported doctor exits fail-closed", test_unsupported_doctor_exits)

    # 7. Missing markers:
    #    - missing stamp with DB already at TARGET_SCHEMA writes verified stamp without preflight or doctor
    #    - missing stamp with LOWER_SCHEMA DB runs doctor and fails on exit 2 without writing stamp
    #    - stamp missing schemaVersion re-runs doctor on LOWER_SCHEMA and refreshes stamp on TARGET_SCHEMA without doctor
    #    - stamp missing openclawVersion fails closed without calling doctor (with recovery guidance)
    #    - uninitialized DB (user_version 0) with no progress fails closed
    #    - corrupt DB, hot rollback journal, and symlinked DB/dir still fail closed without doctor
    def test_missing_markers():
        # 7a. Missing stamp with DB at TARGET_SCHEMA under low free space -> writes verified stamp without doctor.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), TARGET_SCHEMA)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(2)")
            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res.returncode == 0, (res.stdout, res.stderr)
            assert call_count(call_log) == 0, "missing stamp with verified target DB must skip doctor and preflight"
            stamp = read_stamp(rt)
            assert stamp["openclawVersion"] == VER and stamp["schemaVersion"] == TARGET_SCHEMA and stamp["dbCount"] == 1
            assert "skipped" not in stamp and "doctorExitCode" not in stamp, stamp

            # Next boot also skips doctor.
            res2 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res2.returncode == 0 and call_count(call_log) == 0

            # Missing stamp with LOWER_SCHEMA DB still runs doctor and fails closed on doctor exit 2.
            os.unlink(os.path.join(rt, "state", STAMP_NAME))
            os.unlink(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"))
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), LOWER_SCHEMA)
            res_bad = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res_bad.returncode != 0, "missing stamp + lower-schema DB + doctor exit 2 must fail closed"
            assert call_count(call_log) == 1, "missing stamp + lower-schema DB must run doctor"
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 7b. Stamp missing schemaVersion: LOWER_SCHEMA runs doctor; TARGET_SCHEMA refreshes stamp under low free space without doctor.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), LOWER_SCHEMA)
            write_stamp(rt, VER, {"openclawVersion": VER, "dbCount": 1})
            call_log = os.path.join(tmp, "calls.log")
            fake_nop = os.path.join(tmp, "openclaw-nop")
            write_fake_openclaw(fake_nop, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res_nop = run_migrate(rt, fake_nop, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res_nop.returncode != 0, "stamp missing schemaVersion with lower-schema DB must fail closed"
            assert call_count(call_log) == 1, "stamp missing schemaVersion must not skip doctor for lower-schema DB"
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME)), "stale stamp must be removed before failed doctor"

            write_stamp(rt, VER, {"openclawVersion": VER, "dbCount": 1})
            fake_fix = os.path.join(tmp, "openclaw-fix")
            write_fake_openclaw(fake_fix, f"OpenClaw {VER} (eff307f)", bump_all_to(TARGET_SCHEMA, exit_code=0))
            res_fix = run_migrate(rt, fake_fix, FREE_OK)
            assert res_fix.returncode == 0, (res_fix.stdout, res_fix.stderr)
            assert read_stamp(rt)["schemaVersion"] == TARGET_SCHEMA

            # Now DB is TARGET_SCHEMA: stamp missing schemaVersion refreshes without doctor or migration-sized free space.
            write_stamp(rt, VER, {"openclawVersion": VER, "dbCount": 1})
            call_log2 = os.path.join(tmp, "calls2.log")
            res_ref = run_migrate(rt, fake_nop, {"FAKE_CALL_LOG": call_log2, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res_ref.returncode == 0, (res_ref.stdout, res_ref.stderr)
            assert call_count(call_log2) == 0, "target-schema DB with stamp missing schemaVersion must refresh without doctor"
            assert read_stamp(rt)["schemaVersion"] == TARGET_SCHEMA
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 7c. Stamp missing openclawVersion -> malformed, fails closed without calling doctor, with recovery instructions.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), TARGET_SCHEMA)
            stamp_p = write_stamp(rt, VER, {"schemaVersion": TARGET_SCHEMA, "dbCount": 1})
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

        # 7d. Uninitialized DB (PRAGMA user_version = 0) with no progress -> fails closed.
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
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), TARGET_SCHEMA),
                open(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite-journal"), "wb").write(b"hot"),
            )),
            ("symlinked agent db", lambda rt: (
                make_db(os.path.join(rt, "real.sqlite"), TARGET_SCHEMA),
                os.makedirs(os.path.join(rt, "agents", "main", "agent"), exist_ok=True),
                os.symlink(os.path.join(rt, "real.sqlite"), os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")),
            )),
            ("symlinked agent dir", lambda rt: (
                make_db(os.path.join(rt, "real_agent", "agent", "openclaw-agent.sqlite"), TARGET_SCHEMA),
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
        # 8a. 2 TARGET_SCHEMA DBs with no stamp -> writes stamp (dbCount=2) without doctor.
        #     Remove 1 DB under low free space -> refreshes dbCount=1 without doctor.
        #     Add a 2nd TARGET_SCHEMA DB under low free space -> refreshes dbCount=2 without doctor.
        #     Following boot -> skips doctor.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db_a = os.path.join(rt, "agents", "alpha", "agent", "openclaw-agent.sqlite")
            db_b = os.path.join(rt, "agents", "beta", "agent", "openclaw-agent.sqlite")
            make_db(db_a, TARGET_SCHEMA)
            make_db(db_b, TARGET_SCHEMA)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", bump_all_to(TARGET_SCHEMA, exit_code=0))

            res1 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res1.returncode == 0 and read_stamp(rt)["dbCount"] == 2 and call_count(call_log) == 0

            os.unlink(db_b)
            res2 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res2.returncode == 0, (res2.stdout, res2.stderr)
            assert call_count(call_log) == 0, "removed DB with remaining target-schema DB must refresh stamp without doctor"
            assert read_stamp(rt)["dbCount"] == 1

            make_db(db_b, TARGET_SCHEMA)
            res3 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res3.returncode == 0, (res3.stdout, res3.stderr)
            assert call_count(call_log) == 0, "added target-schema DB must refresh stamp without doctor or migration-sized free space"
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

        # 8c. 1 TARGET_SCHEMA DB -> writes stamp without doctor; 2nd DB restored at LOWER_SCHEMA -> migrates both and updates dbCount to 2.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db_a = os.path.join(rt, "agents", "alpha", "agent", "openclaw-agent.sqlite")
            db_b = os.path.join(rt, "agents", "beta", "agent", "openclaw-agent.sqlite")
            make_db(db_a, TARGET_SCHEMA)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", bump_all_to(TARGET_SCHEMA, exit_code=0))

            res1 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res1.returncode == 0 and read_stamp(rt)["dbCount"] == 1 and call_count(call_log) == 0

            make_db(db_b, LOWER_SCHEMA)
            res2 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res2.returncode == 0, (res2.stdout, res2.stderr)
            assert call_count(call_log) == 1, "restored lower-schema DB must trigger migration"
            assert read_ver(db_a) == TARGET_SCHEMA and read_ver(db_b) == TARGET_SCHEMA
            assert read_stamp(rt)["dbCount"] == 2
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 8d. Existing migrated DB replaced in-place by LOWER_SCHEMA backup while stamp claims TARGET_SCHEMA.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db_a = os.path.join(rt, "agents", "alpha", "agent", "openclaw-agent.sqlite")
            make_db(db_a, TARGET_SCHEMA)
            write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": TARGET_SCHEMA, "dbCount": 1, "doctorExitCode": 0})
            os.unlink(db_a)
            make_db(db_a, LOWER_SCHEMA)

            call_log = os.path.join(tmp, "calls.log")
            fake_nop = os.path.join(tmp, "openclaw-nop")
            write_fake_openclaw(fake_nop, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res_nop = run_migrate(rt, fake_nop, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res_nop.returncode != 0, "replaced lower-schema DB with no progress must fail closed"
            assert call_count(call_log) == 1, "replaced lower-schema DB must not skip blindly"

            write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": TARGET_SCHEMA, "dbCount": 1, "doctorExitCode": 0})
            fake_fix = os.path.join(tmp, "openclaw-fix")
            write_fake_openclaw(fake_fix, f"OpenClaw {VER} (eff307f)", bump_all_to(TARGET_SCHEMA, exit_code=0))
            res_fix = run_migrate(rt, fake_fix, FREE_OK)
            assert res_fix.returncode == 0 and read_ver(db_a) == TARGET_SCHEMA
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
            ("oversized", lambda rt: write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": TARGET_SCHEMA, "pad": "x" * 70000})),
            ("symlink", lambda rt: (
                os.makedirs(os.path.join(rt, "state"), exist_ok=True),
                open(os.path.join(rt, "state", "real"), "w", encoding="utf-8").write(json.dumps({"openclawVersion": VER, "schemaVersion": TARGET_SCHEMA, "dbCount": 1})),
                os.symlink(os.path.join(rt, "state", "real"), os.path.join(rt, "state", STAMP_NAME)),
            )),
            ("directory", lambda rt: os.makedirs(os.path.join(rt, "state", STAMP_NAME))),
        ]:
            tmp = make_tmp()
            try:
                rt = os.path.join(tmp, "runtime")
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), TARGET_SCHEMA)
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

        # 9b. Stale stamps: beside LOWER_SCHEMA DB re-run doctor; beside TARGET_SCHEMA DB under low free space refresh stamp without doctor.
        for label, record in [
            ("lower schemaVersion", {"openclawVersion": VER, "schemaVersion": LOWER_SCHEMA, "dbCount": 1}),
            ("wrong openclawVersion", {"openclawVersion": "2026.9.5", "schemaVersion": TARGET_SCHEMA, "dbCount": 1}),
            ("unknown skipped", {"openclawVersion": VER, "schemaVersion": TARGET_SCHEMA, "dbCount": 1, "skipped": "other"}),
            ("legacy no-agent-dbs", {"openclawVersion": VER, "dbCount": 0, "skipped": "no-agent-dbs"}),
        ]:
            tmp = make_tmp()
            try:
                rt = os.path.join(tmp, "runtime")
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), LOWER_SCHEMA)
                write_stamp(rt, VER, record)
                call_log = os.path.join(tmp, "calls.log")
                fake_nop = os.path.join(tmp, "openclaw-nop")
                write_fake_openclaw(fake_nop, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
                res_nop = run_migrate(rt, fake_nop, {"FAKE_CALL_LOG": call_log, **FREE_OK})
                assert res_nop.returncode != 0, f"stale stamp ({label}) with lower-schema DB must fail closed"
                assert call_count(call_log) == 1, f"stale stamp ({label}) must not skip doctor"

                write_stamp(rt, VER, record)
                fake_fix = os.path.join(tmp, "openclaw-fix")
                write_fake_openclaw(fake_fix, f"OpenClaw {VER} (eff307f)", bump_all_to(TARGET_SCHEMA, exit_code=0))
                res_fix = run_migrate(rt, fake_fix, FREE_OK)
                assert res_fix.returncode == 0, (label, res_fix.stdout, res_fix.stderr)
                updated = read_stamp(rt)
                assert updated["openclawVersion"] == VER and updated["schemaVersion"] == TARGET_SCHEMA and "skipped" not in updated, updated

                # Same stale stamp beside a verified TARGET_SCHEMA DB refreshes stamp without doctor or migration-sized free space.
                write_stamp(rt, VER, record)
                call_log2 = os.path.join(tmp, "calls2.log")
                res_ref = run_migrate(rt, fake_nop, {"FAKE_CALL_LOG": call_log2, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
                assert res_ref.returncode == 0, (label, res_ref.stdout, res_ref.stderr)
                assert call_count(call_log2) == 0, f"stale stamp ({label}) beside target-schema DB must not run doctor"
                refreshed = read_stamp(rt)
                assert refreshed["openclawVersion"] == VER and refreshed["schemaVersion"] == TARGET_SCHEMA and "skipped" not in refreshed, refreshed
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

        # 9c. Target schema bump (HIGHER_SCHEMA) on TARGET_SCHEMA DB + TARGET_SCHEMA stamp.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db, TARGET_SCHEMA)
            write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": TARGET_SCHEMA, "dbCount": 1})
            call_log = os.path.join(tmp, "calls.log")
            fake_nop = os.path.join(tmp, "openclaw-nop")
            write_fake_openclaw(fake_nop, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res_nop = run_migrate(rt, fake_nop, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": str(HIGHER_SCHEMA), **FREE_OK})
            assert res_nop.returncode != 0, f"target schema {HIGHER_SCHEMA} with stuck v{TARGET_SCHEMA} DB must fail closed"
            assert call_count(call_log) == 1

            write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": TARGET_SCHEMA, "dbCount": 1})
            fake_fix = os.path.join(tmp, "openclaw-fix")
            write_fake_openclaw(fake_fix, f"OpenClaw {VER} (eff307f)", bump_all_to(HIGHER_SCHEMA, exit_code=0))
            res_fix = run_migrate(rt, fake_fix, {"AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": str(HIGHER_SCHEMA), **FREE_OK})
            assert res_fix.returncode == 0 and read_ver(db) == HIGHER_SCHEMA and read_stamp(rt)["schemaVersion"] == HIGHER_SCHEMA
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("malformed/stale stamps and target schema bump", test_malformed_and_stale_stamps)

    # 10. no-agent-dbs does NOT write a stamp, and a restored DB is never skipped.
    #     Legacy skipped: no-agent-dbs stamp also re-verifies once a DB is restored later.
    def test_no_agent_dbs():
        # 10a. Fresh spoke (0 DBs, no stamp) -> exit 0, no doctor, NO stamp -> restore OLD_SCHEMA -> migrates to TARGET_SCHEMA.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            os.makedirs(rt, exist_ok=True)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", bump_all_to(TARGET_SCHEMA, exit_code=0))

            res1 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res1.returncode == 0, (res1.stdout, res1.stderr)
            assert call_count(call_log) == 0, "fresh spoke must not call doctor"
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME)), "fresh spoke must NOT write a stamp"

            db = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db, OLD_SCHEMA)
            res2 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res2.returncode == 0, (res2.stdout, res2.stderr)
            assert call_count(call_log) == 1, "DB restored after empty boot must run doctor"
            assert read_ver(db) == TARGET_SCHEMA
            stamp = read_stamp(rt)
            assert stamp["schemaVersion"] == TARGET_SCHEMA and stamp["dbCount"] == 1 and "skipped" not in stamp, stamp
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 10b. Legacy skipped: no-agent-dbs stamp -> empty still exits 0 without doctor -> restore LOWER_SCHEMA -> migrates and replaces stamp.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            write_stamp(rt, VER, {"openclawVersion": VER, "dbCount": 0, "skipped": "no-agent-dbs"})
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", bump_all_to(TARGET_SCHEMA, exit_code=0))

            res1 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res1.returncode == 0, (res1.stdout, res1.stderr)
            assert call_count(call_log) == 0

            db = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db, LOWER_SCHEMA)
            res2 = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res2.returncode == 0, (res2.stdout, res2.stderr)
            assert call_count(call_log) == 1, "legacy no-agent-dbs stamp must not skip a restored DB"
            assert read_ver(db) == TARGET_SCHEMA
            stamp = read_stamp(rt)
            assert stamp["schemaVersion"] == TARGET_SCHEMA and stamp["dbCount"] == 1 and "skipped" not in stamp, stamp
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("no-agent-dbs and later restore", test_no_agent_dbs)

    # 11. Good restart with WAL-mode DB whose committed TARGET_SCHEMA frame is still in -wal:
    #     re-verifies read-only without creating -shm, skips doctor, sweeps stale dir.
    def test_good_restart_wal():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_wal_db(db, main_ver=LOWER_SCHEMA, wal_ver=TARGET_SCHEMA)
            write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": TARGET_SCHEMA, "dbCount": 1, "doctorExitCode": 0})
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

    check("good restart with committed WAL target schema (no -shm created)", test_good_restart_wal)

    # 12. Pre-2026.10 OpenClaw (2026.9.5) skips doctor for DBs <= targetSchemaVersion, writes
    #     verified stamp, re-verifies on second boot, refuses DBs newer than targetSchemaVersion
    #     before reusing or writing any stamp, and fails closed on malformed/mixed/v0/empty-with-stamp.
    def test_pre_2026_10():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            pre_schema = max(2, OLD_SCHEMA)
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), pre_schema)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, "OpenClaw 2026.9.5 (abc1234)", "sys.exit(1)")
            pre_env = {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": str(TARGET_SCHEMA)}
            res = run_migrate(rt, fake, pre_env)
            assert res.returncode == 0, (res.stdout, res.stderr)
            assert call_count(call_log) == 0, "2026.9.5 must not run 2026.10 migration"
            stamp = read_stamp(rt, "2026.9.5")
            assert stamp["schemaVersion"] == pre_schema and stamp["skipped"] == "pre-2026.10" and stamp["dbCount"] == 1

            # Second boot re-verifies and skips doctor.
            res2 = run_migrate(rt, fake, pre_env)
            assert res2.returncode == 0 and call_count(call_log) == 0

            # Malformed stamp fails closed.
            write_stamp(rt, "2026.9.5", None, raw="{bad")
            res3 = run_migrate(rt, fake, pre_env)
            assert res3.returncode != 0 and call_count(call_log) == 0

            # Mixed schema versions fail closed without calling doctor.
            os.unlink(os.path.join(rt, "state", ".agent-db-migrated-2026.9.5"))
            make_db(os.path.join(rt, "agents", "other", "agent", "openclaw-agent.sqlite"), pre_schema - 1)
            res4 = run_migrate(rt, fake, pre_env)
            assert res4.returncode != 0 and call_count(call_log) == 0
            assert "mixed" in (res4.stdout + res4.stderr).lower(), (res4.stdout, res4.stderr)

            # v0 DB fails closed without calling doctor.
            os.unlink(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"))
            os.unlink(os.path.join(rt, "agents", "other", "agent", "openclaw-agent.sqlite"))
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), 0)
            res5 = run_migrate(rt, fake, pre_env)
            assert res5.returncode != 0 and call_count(call_log) == 0

            # Empty runtime with dbCount=1 stamp fails closed with recovery guidance.
            os.unlink(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"))
            stamp_pre = write_stamp(rt, "2026.9.5", {"openclawVersion": "2026.9.5", "schemaVersion": pre_schema, "dbCount": 1, "skipped": "pre-2026.10"})
            res6 = run_migrate(rt, fake, pre_env)
            assert res6.returncode != 0 and call_count(call_log) == 0
            assert stamp_pre in (res6.stdout + res6.stderr) and "data loss" in (res6.stdout + res6.stderr).lower()
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # Pre-2026.10 downgrade refusal: DB at target+1 with no stamp is refused, no stamp written, DB untouched.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db, HIGHER_SCHEMA)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, "OpenClaw 2026.9.5 (abc1234)", "sys.exit(1)")
            pre_env = {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": str(TARGET_SCHEMA)}
            res = run_migrate(rt, fake, pre_env)
            assert res.returncode != 0, f"pre-2026.10 DB at v{HIGHER_SCHEMA} > target v{TARGET_SCHEMA} must refuse"
            assert "downgrade" in (res.stdout + res.stderr).lower(), (res.stdout, res.stderr)
            assert call_count(call_log) == 0
            assert not os.path.exists(os.path.join(rt, "state", ".agent-db-migrated-2026.9.5"))
            assert read_ver(db) == HIGHER_SCHEMA

            # Pre-2026.10 downgrade refusal with an existing matching stamp refuses BEFORE reusing stamp.
            stamp_p = write_stamp(
                rt,
                "2026.9.5",
                {"openclawVersion": "2026.9.5", "schemaVersion": HIGHER_SCHEMA, "dbCount": 1, "skipped": "pre-2026.10"},
            )
            before_stamp = open(stamp_p, "rb").read()
            res_stamped = run_migrate(rt, fake, pre_env)
            assert res_stamped.returncode != 0, "pre-2026.10 downgrade must refuse even when a matching stamp exists"
            assert "downgrade" in (res_stamped.stdout + res_stamped.stderr).lower(), (res_stamped.stdout, res_stamped.stderr)
            assert call_count(call_log) == 0
            assert open(stamp_p, "rb").read() == before_stamp, "existing stamp must remain untouched on pre-2026.10 downgrade refusal"
            assert read_ver(db) == HIGHER_SCHEMA

            # Pre-2026.10 mixed DBs where one is target+1 also refuses as downgrade without writing a stamp.
            os.unlink(stamp_p)
            db_old = os.path.join(rt, "agents", "other", "agent", "openclaw-agent.sqlite")
            pre_schema = max(2, OLD_SCHEMA)
            make_db(db_old, pre_schema)
            res_mixed = run_migrate(rt, fake, pre_env)
            assert res_mixed.returncode != 0 and "downgrade" in (res_mixed.stdout + res_mixed.stderr).lower(), (
                res_mixed.stdout,
                res_mixed.stderr,
            )
            assert call_count(call_log) == 0
            assert not os.path.exists(stamp_p)
            assert read_ver(db) == HIGHER_SCHEMA and read_ver(db_old) == pre_schema
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("pre-2026.10 skip, reuse, downgrade refusal, malformed stamp, mixed/v0, and empty-with-stamp fail-closed", test_pre_2026_10)

    # 13. Signal-killed doctor (e.g. SIGKILL / OOM) fails closed even if DBs reached TARGET_SCHEMA.
    def test_signal_killed():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), OLD_SCHEMA)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(
                fake,
                f"OpenClaw {VER} (eff307f)",
                f"""
import glob, signal
for p in glob.glob(os.path.join(os.environ["OPENCLAW_STATE_DIR"], "agents", "*", "agent", "openclaw-agent.sqlite")):
    con = sqlite3.connect(p)
    con.execute("PRAGMA user_version = {TARGET_SCHEMA}")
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
        # 15a. HIGHER_SCHEMA DB with existing TARGET_SCHEMA stamp and low free space.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db, HIGHER_SCHEMA)
            stamp_p = write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": TARGET_SCHEMA, "dbCount": 1})
            before_bytes = open(stamp_p, "rb").read()
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, "AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"})
            assert res.returncode != 0, f"v{HIGHER_SCHEMA} DB above target v{TARGET_SCHEMA} must fail closed"
            assert "downgrade" in (res.stdout + res.stderr).lower(), (res.stdout, res.stderr)
            assert call_count(call_log) == 0, "downgrade must not call doctor"
            assert open(stamp_p, "rb").read() == before_bytes, "existing stamp must remain untouched on downgrade refusal"
            assert read_ver(db) == HIGHER_SCHEMA
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 15b. HIGHER_SCHEMA DB with no stamp.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db = os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite")
            make_db(db, HIGHER_SCHEMA)
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res.returncode != 0 and "downgrade" in (res.stdout + res.stderr).lower()
            assert call_count(call_log) == 0
            assert not os.path.exists(os.path.join(rt, "state", STAMP_NAME))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

        # 15c. Mixed LOWER_SCHEMA + HIGHER_SCHEMA DBs -> still refused as downgrade before doctor.
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            db_a = os.path.join(rt, "agents", "alpha", "agent", "openclaw-agent.sqlite")
            db_b = os.path.join(rt, "agents", "beta", "agent", "openclaw-agent.sqlite")
            make_db(db_a, LOWER_SCHEMA)
            make_db(db_b, HIGHER_SCHEMA)
            stamp_p = write_stamp(rt, VER, {"openclawVersion": VER, "schemaVersion": TARGET_SCHEMA, "dbCount": 2})
            before_bytes = open(stamp_p, "rb").read()
            call_log = os.path.join(tmp, "calls.log")
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {VER} (eff307f)", "sys.exit(0)")
            res = run_migrate(rt, fake, {"FAKE_CALL_LOG": call_log, **FREE_OK})
            assert res.returncode != 0 and "downgrade" in (res.stdout + res.stderr).lower()
            assert call_count(call_log) == 0
            assert open(stamp_p, "rb").read() == before_bytes
            assert read_ver(db_a) == LOWER_SCHEMA and read_ver(db_b) == HIGHER_SCHEMA
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("downgrade refusal before preflight, stamp removal, or doctor", test_downgrade_refusal)

    # 16. images.gateway override version mismatch reports an actionable targetSchemaVersion hint.
    def test_version_mismatch_hint():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), OLD_SCHEMA)
            fake = os.path.join(tmp, "openclaw")
            write_fake_openclaw(fake, f"OpenClaw {NEXT_VER} (abc1234)", bump_all_to(HIGHER_SCHEMA, exit_code=0))
            res = run_migrate(rt, fake, {"AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": str(TARGET_SCHEMA), **FREE_OK})
            assert res.returncode != 0
            combined = res.stdout + res.stderr
            assert "targetSchemaVersion" in combined and "images.gateway" in combined, combined
            assert not os.path.exists(os.path.join(rt, "state", f".agent-db-migrated-{NEXT_VER}"))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    check("images.gateway version mismatch diagnostic hint", test_version_mismatch_hint)

    # 17. Leftover temp stamp collision, stale temp sweep, and symlink temp safety.
    def test_leftover_temp_stamp():
        tmp = make_tmp()
        try:
            rt = os.path.join(tmp, "runtime")
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), TARGET_SCHEMA)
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
            res = run_migrate(
                rt,
                fake,
                {"AXLE_AGENT_DB_MIGRATE_FREE_BYTES": "1024"},
                script_body=preamble + body,
            )
            assert res.returncode == 0, (res.stdout, res.stderr)
            assert read_stamp(rt)["schemaVersion"] == TARGET_SCHEMA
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
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), TARGET_SCHEMA)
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
            make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), OLD_SCHEMA)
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
            res = run_migrate(rt, fake, FREE_OK, script_body=preamble + body)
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
        # 21a. Default rendered mapping: lower targets must be refused before any stamp/DB
        #      handling for the pinned release, suffixed variants, unknown releases, and
        #      unparseable versions, never calling doctor and writing no stamp.
        for label, version_banner, low_target, expected_tokens in [
            (f"mapped release {VER}", f"OpenClaw {VER} (eff307f)", LOWER_SCHEMA, (str(LOWER_SCHEMA), str(TARGET_SCHEMA), VER)),
            ("suffixed prerelease variant", f"OpenClaw {VER}-rc.1 (eff307f)", LOWER_SCHEMA, (str(LOWER_SCHEMA), str(TARGET_SCHEMA), "unknown", f"{VER}-rc.1")),
            ("suffixed build variant", f"OpenClaw {VER}+custom.4", LOWER_SCHEMA, (str(LOWER_SCHEMA), str(TARGET_SCHEMA), "unknown", f"{VER}+custom.4")),
            (f"unknown release {UNKNOWN_PATCH_VER}", f"OpenClaw {UNKNOWN_PATCH_VER} (abc1234)", LOWER_SCHEMA, (str(LOWER_SCHEMA), str(TARGET_SCHEMA), "unknown", UNKNOWN_PATCH_VER)),
            (f"unknown release {NEXT_VER}", f"OpenClaw {NEXT_VER} (abc1234)", LOWER_SCHEMA, (str(LOWER_SCHEMA), str(TARGET_SCHEMA), "unknown", NEXT_VER)),
            ("unknown pre-2026.10 release", "OpenClaw 2026.9.5 (abc1234)", LOWER_SCHEMA, (str(LOWER_SCHEMA), str(TARGET_SCHEMA), "unknown", "2026.9.5")),
            ("unparseable banner", "OpenClaw dev-snapshot", LOWER_SCHEMA, (str(LOWER_SCHEMA), str(TARGET_SCHEMA), "parse")),
            ("empty version banner", "", LOWER_SCHEMA, (str(LOWER_SCHEMA), str(TARGET_SCHEMA), "parse")),
            ("extra dotted segment", f"OpenClaw {VER}.1 (eff307f)", LOWER_SCHEMA, (str(LOWER_SCHEMA), str(TARGET_SCHEMA), "parse")),
        ]:
            tmp = make_tmp()
            try:
                rt = os.path.join(tmp, "runtime")
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), OLD_SCHEMA)
                call_log = os.path.join(tmp, "calls.log")
                fake = os.path.join(tmp, "openclaw")
                write_fake_openclaw(fake, version_banner, "sys.exit(0)")
                res = run_migrate(
                    rt,
                    fake,
                    {
                        "FAKE_CALL_LOG": call_log,
                        "AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": str(low_target),
                        **FREE_OK,
                    },
                )
                assert res.returncode != 0, f"{label} with target {low_target} must refuse: {res.stdout} {res.stderr}"
                combined = (res.stdout + res.stderr).lower()
                for tok in expected_tokens:
                    assert tok.lower() in combined, (label, tok, res.stdout, res.stderr)
                assert call_count(call_log) == 0, f"{label} refusal must happen before doctor"
                assert not os.path.exists(os.path.join(rt, "state")), f"{label} refusal must write no stamp"
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

        # 21b. Default rendered mapping: equal and higher targets pass for mapped, suffixed,
        #      unknown, and unparseable versions, and pre-2026.10 keeps its existing behavior.
        for label, version_banner, stamp_ver, target in [
            (f"mapped {VER} equal target {TARGET_SCHEMA}", f"OpenClaw {VER} (eff307f)", VER, TARGET_SCHEMA),
            (f"mapped {VER} higher target {HIGHER_SCHEMA}", f"OpenClaw {VER} (eff307f)", VER, HIGHER_SCHEMA),
            (f"suffixed variant equal target {TARGET_SCHEMA}", f"OpenClaw {VER}-rc.1 (eff307f)", f"{VER}-rc.1", TARGET_SCHEMA),
            (f"unknown release equal target {TARGET_SCHEMA}", f"OpenClaw {NEXT_VER} (abc1234)", NEXT_VER, TARGET_SCHEMA),
            (f"unknown release higher target {HIGHER_SCHEMA}", f"OpenClaw {NEXT_VER} (abc1234)", NEXT_VER, HIGHER_SCHEMA),
            (f"unparseable banner equal target {TARGET_SCHEMA}", "OpenClaw dev-snapshot", "OpenClaw_dev-snapshot", TARGET_SCHEMA),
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

        # Pre-2026.10 with equal and higher target preserves existing pre-2026.10 behavior for DBs <= target.
        for target in (TARGET_SCHEMA, HIGHER_SCHEMA):
            tmp = make_tmp()
            try:
                rt = os.path.join(tmp, "runtime")
                pre_schema = max(2, OLD_SCHEMA)
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), pre_schema)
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
                assert stamp["schemaVersion"] == pre_schema and stamp["skipped"] == "pre-2026.10", stamp
            finally:
                shutil.rmtree(tmp, ignore_errors=True)

        # 21c. Multi-entry mapping rendered through a temporary copy of the chart to exercise
        #      both render-time lookup from the mapping and runtime exact-match vs highest-known rules.
        two_next_schema = TARGET_SCHEMA + 2
        two_mid_schema = two_next_schema - 1
        two_map = {VER: TARGET_SCHEMA, NEXT_VER: two_next_schema}
        two_entry_tmp = make_tmp()
        try:
            two_chart = os.path.join(two_entry_tmp, "axle-spoke")
            shutil.copytree(chart_dir, two_chart, ignore=shutil.ignore_patterns("tests"))
            helpers_path = os.path.join(two_chart, "templates", "_helpers.tpl")
            patched_helpers, nsub = re.subn(
                r'(define\s+"axle-spoke\.agentDbMigrateSchemaMap"\s*-?\}\}\s*)\{[^}]+\}(\s*\{\{-?\s*end)',
                lambda m: f"{m.group(1)}{json.dumps(two_map)}{m.group(2)}",
                open(helpers_path, encoding="utf-8").read(),
                count=1,
            )
            assert nsub == 1, "failed to patch axle-spoke.agentDbMigrateSchemaMap in temp chart"
            with open(helpers_path, "w", encoding="utf-8") as fh:
                fh.write(patched_helpers)
            two_res = render_chart_dir(two_chart)
            assert two_res.returncode == 0, (two_res.stdout, two_res.stderr)
            two_docs = [d for d in yaml.safe_load_all(two_res.stdout) if d]
            two_dep = get_gateway_deployment(two_docs)
            two_mig = get_migrate_container(two_dep)
            two_body = extract_python_body(two_mig)
            two_verifier_sha = {e["name"]: e.get("value") for e in two_mig["env"]}["AXLE_AGENT_DB_MIGRATE_VERIFIER_SHA256"]

            # Render-time check: updating Chart.yaml appVersion to NEXT_VER enforces two_next_schema from the map.
            two_chart_yaml = os.path.join(two_chart, "Chart.yaml")
            patched_two_chart, nsub_c = re.subn(
                r'^appVersion:\s*.*$',
                f'appVersion: "{NEXT_VER}"',
                open(two_chart_yaml, encoding="utf-8").read(),
                count=1,
                flags=re.MULTILINE,
            )
            assert nsub_c == 1, "failed to patch temp Chart.yaml appVersion"
            with open(two_chart_yaml, "w", encoding="utf-8") as fh:
                fh.write(patched_two_chart)
            res_low_next = render_chart_dir(two_chart, ("--set", f"gateway.agentDbMigrate.targetSchemaVersion={two_mid_schema}"))
            assert res_low_next.returncode != 0, f"expected render refusal for {NEXT_VER} below mapped {two_next_schema}"
            low_next_err = res_low_next.stdout + res_low_next.stderr
            for tok in (str(two_mid_schema), str(two_next_schema), NEXT_VER):
                assert tok in low_next_err, (tok, low_next_err)
            res_ok_next = render_chart_dir(two_chart, ("--set", f"gateway.agentDbMigrate.targetSchemaVersion={two_next_schema}"))
            assert res_ok_next.returncode == 0, (res_ok_next.stdout, res_ok_next.stderr)
            next_dep = get_gateway_deployment([d for d in yaml.safe_load_all(res_ok_next.stdout) if d])
            next_mig = get_migrate_container(next_dep)
            next_env = {e["name"]: e.get("value") for e in next_mig["env"]}
            assert next_env["AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA"] == str(two_next_schema), next_env

            # Refusals under two_map (highest known = two_next_schema):
            # - exact VER refuses LOWER_SCHEMA (< mapped TARGET_SCHEMA)
            # - exact NEXT_VER refuses TARGET_SCHEMA and two_mid_schema (< mapped two_next_schema)
            # - suffixed VER-rc.1 and VER+custom.4 count as unknown and refuse TARGET_SCHEMA & two_mid_schema (< two_next_schema)
            # - unknown NEXT_NEXT_VER and unparseable banner refuse TARGET_SCHEMA & two_mid_schema (< two_next_schema)
            # - unmapped pre-2026.10 2026.9.5 refuses two_mid_schema (< two_next_schema)
            for label, version_banner, target, expected_floor in [
                (f"2-entry exact {VER} < {TARGET_SCHEMA}", f"OpenClaw {VER} (eff307f)", LOWER_SCHEMA, str(TARGET_SCHEMA)),
                (f"2-entry exact {NEXT_VER} < {two_next_schema} ({TARGET_SCHEMA})", f"OpenClaw {NEXT_VER} (abc1234)", TARGET_SCHEMA, str(two_next_schema)),
                (f"2-entry exact {NEXT_VER} < {two_next_schema} ({two_mid_schema})", f"OpenClaw {NEXT_VER} (abc1234)", two_mid_schema, str(two_next_schema)),
                (f"2-entry suffixed -rc.1 hits highest {two_next_schema} ({TARGET_SCHEMA})", f"OpenClaw {VER}-rc.1 (eff307f)", TARGET_SCHEMA, str(two_next_schema)),
                (f"2-entry suffixed +custom hits highest {two_next_schema} ({two_mid_schema})", f"OpenClaw {VER}+custom.4", two_mid_schema, str(two_next_schema)),
                (f"2-entry unknown {NEXT_NEXT_VER} hits highest {two_next_schema} ({TARGET_SCHEMA})", f"OpenClaw {NEXT_NEXT_VER} (def5678)", TARGET_SCHEMA, str(two_next_schema)),
                (f"2-entry unknown {NEXT_NEXT_VER} hits highest {two_next_schema} ({two_mid_schema})", f"OpenClaw {NEXT_NEXT_VER} (def5678)", two_mid_schema, str(two_next_schema)),
                (f"2-entry unparseable hits highest {two_next_schema} ({two_mid_schema})", "OpenClaw dev-snapshot", two_mid_schema, str(two_next_schema)),
                (f"2-entry unmapped pre-2026.10 hits highest {two_next_schema} ({two_mid_schema})", "OpenClaw 2026.9.5 (abc1234)", two_mid_schema, str(two_next_schema)),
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
                            "AXLE_AGENT_DB_MIGRATE_VERIFIER_SHA256": two_verifier_sha,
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

            # Acceptances under two_map:
            # - exact VER accepts TARGET_SCHEMA (its mapped schema, even though highest known is two_next_schema) and HIGHER_SCHEMA
            # - exact NEXT_VER accepts two_next_schema and two_next_schema + 1
            # - suffixed, unknown, and unparseable accept two_next_schema (and two_next_schema + 1 for unknown)
            for label, version_banner, stamp_ver, target in [
                (f"2-entry exact {VER} accepts mapped {TARGET_SCHEMA}", f"OpenClaw {VER} (eff307f)", VER, TARGET_SCHEMA),
                (f"2-entry exact {VER} accepts higher {HIGHER_SCHEMA}", f"OpenClaw {VER} (eff307f)", VER, HIGHER_SCHEMA),
                (f"2-entry exact {NEXT_VER} accepts mapped {two_next_schema}", f"OpenClaw {NEXT_VER} (abc1234)", NEXT_VER, two_next_schema),
                (f"2-entry exact {NEXT_VER} accepts higher {two_next_schema + 1}", f"OpenClaw {NEXT_VER} (abc1234)", NEXT_VER, two_next_schema + 1),
                (f"2-entry suffixed -rc.1 accepts highest {two_next_schema}", f"OpenClaw {VER}-rc.1 (eff307f)", f"{VER}-rc.1", two_next_schema),
                (f"2-entry suffixed +custom accepts highest {two_next_schema}", f"OpenClaw {VER}+custom.4", f"{VER}+custom.4", two_next_schema),
                (f"2-entry unknown {NEXT_NEXT_VER} accepts highest {two_next_schema}", f"OpenClaw {NEXT_NEXT_VER} (def5678)", NEXT_NEXT_VER, two_next_schema),
                (f"2-entry unknown {NEXT_NEXT_VER} accepts higher {two_next_schema + 1}", f"OpenClaw {NEXT_NEXT_VER} (def5678)", NEXT_NEXT_VER, two_next_schema + 1),
                (f"2-entry unparseable accepts highest {two_next_schema}", "OpenClaw dev-snapshot", "OpenClaw_dev-snapshot", two_next_schema),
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
                            "AXLE_AGENT_DB_MIGRATE_VERIFIER_SHA256": two_verifier_sha,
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

            # Pre-2026.10 2026.9.5 passing target two_next_schema preserves pre-2026.10 behavior for DBs <= target.
            tmp = make_tmp()
            try:
                rt = os.path.join(tmp, "runtime")
                pre_schema = max(2, OLD_SCHEMA)
                make_db(os.path.join(rt, "agents", "main", "agent", "openclaw-agent.sqlite"), pre_schema)
                call_log = os.path.join(tmp, "calls.log")
                fake = os.path.join(tmp, "openclaw")
                write_fake_openclaw(fake, "OpenClaw 2026.9.5 (abc1234)", "sys.exit(1)")
                res = run_migrate(
                    rt,
                    fake,
                    {
                        "FAKE_CALL_LOG": call_log,
                        "AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA": str(two_next_schema),
                        "AXLE_AGENT_DB_MIGRATE_VERIFIER_SHA256": two_verifier_sha,
                        **FREE_OK,
                    },
                    script_body=two_body,
                )
                assert res.returncode == 0, (res.stdout, res.stderr)
                assert call_count(call_log) == 0
                stamp = read_stamp(rt, "2026.9.5")
                assert stamp["schemaVersion"] == pre_schema and stamp["skipped"] == "pre-2026.10", stamp
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
        finally:
            shutil.rmtree(two_entry_tmp, ignore_errors=True)

    check("runtime verified release-to-schema mapping (exact match + highest known)", test_runtime_verified_schema_mapping)
finally:
    cleanup_ro_tree(verifier_dir)

if failures:
    print("\n".join(f"ERROR: {e}" for e in failures), file=sys.stderr)
    sys.exit(1)
PY

# Derive pinned version and schema targets from Chart.yaml and the rendered env for render-time CLI checks.
read -r PIN_VER EXPECTED_SCHEMA LOWER_TARGET HIGHER_TARGET < <(
  python3 - "$out" "$CHART_DIR" <<'PY'
import os, sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1], encoding="utf-8")) if d]
chart_meta = yaml.safe_load(open(os.path.join(sys.argv[2], "Chart.yaml"), encoding="utf-8"))
app_ver = str(chart_meta["appVersion"])
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
mig = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "agent-db-migrate")
env_map = {e["name"]: e.get("value") for e in mig["env"]}
raw_schema = env_map.get("AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA")
assert isinstance(raw_schema, str) and raw_schema.isdigit() and int(raw_schema) >= 1, env_map
schema = int(raw_schema)
print(app_ver, schema, max(1, schema - 1), schema + 1)
PY
)

# Disabled gate omits the init container, volume, ConfigMap, and checksum/agent-db-verify annotation.
render --set gateway.agentDbMigrate.enabled=false > "$out"
python3 - "$out" <<'PY' || fail "disabled agentDbMigrate still rendered init container, volume, ConfigMap, or checksum annotation"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1], encoding="utf-8")) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
ann = dep["spec"]["template"]["metadata"].get("annotations", {})
assert "checksum/agent-db-verify" not in ann, ann
assert "checksum/base" in ann, ann
names = [c["name"] for c in dep["spec"]["template"]["spec"]["initContainers"]]
assert names == ["unpack-pack", "verify-pack", "compose-config", "sidecar"], names
vols = [v["name"] for v in dep["spec"]["template"]["spec"]["volumes"]]
assert "agent-db-migrate" not in vols, vols
assert not any(d["kind"] == "ConfigMap" and d["metadata"]["name"] == "agent-db-migrate" for d in docs)
print("disabled gate ok")
PY

# Custom maxMinutes, minFreeHeadroomMiB, and targetSchemaVersion render cleanly; invalid bounds fail schema.
render \
  --set gateway.agentDbMigrate.maxMinutes=90 \
  --set gateway.agentDbMigrate.minFreeHeadroomMiB=2048 \
  --set "gateway.agentDbMigrate.targetSchemaVersion=${HIGHER_TARGET}" > "$out"
python3 - "$out" "$HIGHER_TARGET" <<'PY' || fail "custom agentDbMigrate values did not render"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1], encoding="utf-8")) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
mig = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "agent-db-migrate")
env_map = {e["name"]: e["value"] for e in mig["env"] if "value" in e}
assert env_map["AXLE_AGENT_DB_MIGRATE_MAX_MINUTES"] == "90", env_map
assert env_map["AXLE_AGENT_DB_MIGRATE_HEADROOM_MIB"] == "2048", env_map
assert env_map["AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA"] == sys.argv[2], env_map
print("custom overrides ok")
PY

! render --set gateway.agentDbMigrate.maxMinutes=0 >/dev/null 2>&1 || fail "maxMinutes=0 accepted"
! render --set gateway.agentDbMigrate.maxMinutes=181 >/dev/null 2>&1 || fail "maxMinutes=181 accepted"
! render --set gateway.agentDbMigrate.minFreeHeadroomMiB=-1 >/dev/null 2>&1 || fail "negative headroom accepted"
! render --set gateway.agentDbMigrate.targetSchemaVersion=0 >/dev/null 2>&1 || fail "targetSchemaVersion=0 accepted"
! render --set gateway.agentDbMigrate.targetSchemaVersion=-1 >/dev/null 2>&1 || fail "negative targetSchemaVersion accepted"
render --set gateway.agentDbMigrate.targetSchemaVersion=2147483647 >/dev/null 2>&1 || fail "targetSchemaVersion=2147483647 rejected"
! render --set gateway.agentDbMigrate.targetSchemaVersion=2147483648 >/dev/null 2>&1 || fail "targetSchemaVersion=2147483648 accepted"

# Render-time verified release-to-schema targetSchemaVersion enforcement (no bypass for any image).
CUSTOM_GW_IMAGE="registry.example.com/axle/gateway@sha256:1111111111111111111111111111111111111111111111111111111111111111"

# Default image with targetSchemaVersion below mapped schema fails with target, appVersion, and verified schema.
if render --set "gateway.agentDbMigrate.targetSchemaVersion=${LOWER_TARGET}" >"$out" 2>"$err_out"; then
  fail "default image with targetSchemaVersion=${LOWER_TARGET} unexpectedly rendered"
fi
python3 - "$err_out" "$LOWER_TARGET" "$EXPECTED_SCHEMA" "$PIN_VER" <<'PY' || fail "default image lower targetSchemaVersion error message missing required details"
import sys
err = open(sys.argv[1], encoding="utf-8").read()
for needle in sys.argv[2:]:
    assert needle in err, (needle, err)
print(f"default image target={sys.argv[2]} refused ok")
PY

# Custom image with targetSchemaVersion below mapped schema also fails (no bypass for any image).
if render \
  --set "images.gateway=${CUSTOM_GW_IMAGE}" \
  --set "gateway.agentDbMigrate.targetSchemaVersion=${LOWER_TARGET}" >"$out" 2>"$err_out"; then
  fail "custom image with targetSchemaVersion=${LOWER_TARGET} unexpectedly rendered"
fi
python3 - "$err_out" "$LOWER_TARGET" "$EXPECTED_SCHEMA" "$PIN_VER" <<'PY' || fail "custom image lower targetSchemaVersion error message missing required details"
import sys
err = open(sys.argv[1], encoding="utf-8").read()
for needle in sys.argv[2:]:
    assert needle in err, (needle, err)
print(f"custom image target={sys.argv[2]} refused ok")
PY

# Default (no override), mapped schema, and higher schema render cleanly for both default and custom images.
# shellcheck disable=SC2119  # render chart defaults
render > "$out"
KUBECONFIG=/dev/null "${HELM}" install --dry-run=client test-release "${CHART_DIR}" > "$notes_out"
python3 - "$out" "$notes_out" "$EXPECTED_SCHEMA" <<'PY' || fail "default render contract failed"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1], encoding="utf-8")) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
mig = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "agent-db-migrate")
env_map = {e["name"]: e.get("value") for e in mig["env"]}
assert env_map["AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA"] == sys.argv[3], env_map
notes_section = open(sys.argv[2], encoding="utf-8").read().split("\nNOTES:\n", 1)[1]
assert "WARNING:" not in notes_section, notes_section
print("default render clean ok")
PY

for target_ver in "${EXPECTED_SCHEMA}" "${HIGHER_TARGET}"; do
  render --set "gateway.agentDbMigrate.targetSchemaVersion=${target_ver}" > "$out"
  python3 - "$out" "$target_ver" <<'PY' || fail "default image targetSchemaVersion=${target_ver} failed"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1], encoding="utf-8")) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
mig = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "agent-db-migrate")
env_map = {e["name"]: e.get("value") for e in mig["env"]}
assert env_map["AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA"] == sys.argv[2], env_map
print(f"default image target={sys.argv[2]} accepted ok")
PY

  render --set "images.gateway=${CUSTOM_GW_IMAGE}" --set "gateway.agentDbMigrate.targetSchemaVersion=${target_ver}" > "$out"
  python3 - "$out" "$target_ver" <<'PY' || fail "custom image targetSchemaVersion=${target_ver} failed"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1], encoding="utf-8")) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
mig = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "agent-db-migrate")
env_map = {e["name"]: e.get("value") for e in mig["env"]}
assert env_map["AXLE_AGENT_DB_MIGRATE_TARGET_SCHEMA"] == sys.argv[2], env_map
print(f"custom image target={sys.argv[2]} accepted ok")
PY
done

# Disabled agentDbMigrate with targetSchemaVersion below mapped schema still renders cleanly and omits checksum annotation.
render --set gateway.agentDbMigrate.enabled=false --set "gateway.agentDbMigrate.targetSchemaVersion=${LOWER_TARGET}" > "$out"
python3 - "$out" <<'PY' || fail "disabled agentDbMigrate with lower targetSchemaVersion failed"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1], encoding="utf-8")) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
ann = dep["spec"]["template"]["metadata"].get("annotations", {})
assert "checksum/agent-db-verify" not in ann, ann
print("disabled gate with lower target ok")
PY

pass
