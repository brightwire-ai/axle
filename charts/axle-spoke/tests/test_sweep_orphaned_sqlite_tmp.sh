#!/usr/bin/env bash
# Sweep orphaned OpenClaw SQLite read-only temp copies at gateway boot (issue #2155).
# Verifies realpath containment inside <state>/runtime/tmp, symlink escape defense at
# every nesting level, read-only subdir cleanup, live agent DB preservation, concise
# count + bytes reclaimed logging (with no filenames/paths), and graceful no-op when
# runtime/tmp is absent — in both compose-config and agent-db-migrate initContainers.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
trap 'rm -f "$out"' EXIT

# shellcheck disable=SC2119  # render chart defaults; helm overrides are written at the call
render > "$out"

python3 - "$out" <<'PY' || fail "orphaned sqlite readonly-v2 sweep checks failed"
import json, os, re, shutil, stat, subprocess, sys, tempfile, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
inits = dep["spec"]["template"]["spec"]["initContainers"]
cc = next(c for c in inits if c["name"] == "compose-config")
mig = next(c for c in inits if c["name"] == "agent-db-migrate")
cfgsrc = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")["data"]["openclaw.json"]

cc_body_tpl = cc["args"][0].split("<<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]
mig_body = mig["args"][0].split("<<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]

# Static contract: both initContainers must use realpath containment for the sweep.
assert "realpath" in cc_body_tpl and "_sweep_orphaned_sqlite_readonly_v2" in cc_body_tpl, (
    "compose-config must define realpath-contained _sweep_orphaned_sqlite_readonly_v2"
)
assert "realpath" in mig_body and "_sweep_orphaned_sqlite_readonly_v2" in mig_body, (
    "agent-db-migrate must define realpath-contained _sweep_orphaned_sqlite_readonly_v2"
)


def run_compose(tmp, state, defaults):
    base = os.path.join(tmp, "base.json")
    body = (
        cc_body_tpl
        .replace('"/axle/base/openclaw.json"', json.dumps(base))
        .replace('"/home/node/.openclaw"', json.dumps(state))
        .replace('"/home/node/.openclaw/overlay"', json.dumps(os.path.join(state, "overlay")))
        .replace('"/axle/pack/defaults"', json.dumps(defaults))
        .replace('"/opt/mempalace/home/.cache/chroma"', json.dumps(os.path.join(tmp, "chroma")))
        .replace('"/home/node/.cache"', json.dumps(os.path.join(tmp, "home-cache")))
    )
    os.makedirs(defaults, exist_ok=True)
    os.makedirs(os.path.join(tmp, "home-cache"), exist_ok=True)
    open(base, "w", encoding="utf-8").write(
        cfgsrc.replace("/home/node/.openclaw/overlay", os.path.join(state, "overlay"))
    )
    return subprocess.run([sys.executable, "-c", body], capture_output=True, text=True)


def run_sweep_helper_direct(body_src, target_tmp_dir, label):
    # Extract the helper definition from the rendered script and execute it directly.
    start = body_src.index("def _sweep_orphaned_sqlite_readonly_v2(")
    lines = body_src[start:].splitlines()
    fn_lines = [lines[0]]
    for line in lines[1:]:
        if line and not line.startswith((" ", "\t")):
            break
        fn_lines.append(line)
    harness = (
        "import json, os, shutil, stat\n"
        + "\n".join(fn_lines)
        + f"\nprint(json.dumps(list(_sweep_orphaned_sqlite_readonly_v2({target_tmp_dir!r}, {label!r}))))\n"
    )
    return subprocess.run([sys.executable, "-c", harness], capture_output=True, text=True)


# 1. Full compose-config sweep: orphan dirs (including nested read-only subdir and spaces in
#    name, across multiple openclaw-* dirs) are removed with exact count & bytes logged, while
#    live agent DBs, unrelated tmp entries, and 3-level symlink escapes stay untouched.
tmp = tempfile.mkdtemp()
try:
    state = os.path.join(tmp, "state")
    defaults = os.path.join(tmp, "pack", "defaults")
    rt = os.path.join(state, "runtime")
    rt_tmp = os.path.join(rt, "tmp")

    # Live agent DB outside runtime/tmp (must never be touched).
    live_agent_dir = os.path.join(rt, "agents", "main", "agent")
    os.makedirs(live_agent_dir, exist_ok=True)
    live_db = os.path.join(live_agent_dir, "openclaw-agent.sqlite")
    live_wal = live_db + "-wal"
    open(live_db, "wb").write(b"LIVE_AGENT_DB_CONTENT" * 100)
    open(live_wal, "wb").write(b"LIVE_WAL_CONTENT" * 50)

    # External targets for symlink escape attempts (must never be touched or counted).
    outside_top = os.path.join(tmp, "outside-openclaw-dir")
    outside_top_victim = os.path.join(outside_top, "openclaw-sqlite-readonly-v2-victim")
    os.makedirs(outside_top_victim, exist_ok=True)
    outside_top_file = os.path.join(outside_top_victim, "precious.db")
    open(outside_top_file, "wb").write(b"O" * 50000)

    outside_cand = os.path.join(tmp, "outside-cand-target")
    os.makedirs(outside_cand, exist_ok=True)
    outside_cand_file = os.path.join(outside_cand, "precious-cand.db")
    open(outside_cand_file, "wb").write(b"C" * 60000)

    outside_nested = os.path.join(tmp, "outside-nested-target")
    os.makedirs(outside_nested, exist_ok=True)
    outside_nested_file = os.path.join(outside_nested, "precious-nested.db")
    open(outside_nested_file, "wb").write(b"N" * 70000)

    outside_file_target = os.path.join(tmp, "outside-single-file.db")
    open(outside_file_target, "wb").write(b"F" * 80000)

    oc1000 = os.path.join(rt_tmp, "openclaw-1000")
    oc2000 = os.path.join(rt_tmp, "openclaw-2000")
    os.makedirs(oc1000, exist_ok=True)
    os.makedirs(oc2000, exist_ok=True)

    # Orphan 1: typical .fs-safe-1.tmp inside openclaw-1000.
    orphan1 = os.path.join(oc1000, "openclaw-sqlite-readonly-v2-abc")
    os.makedirs(orphan1, exist_ok=True)
    open(os.path.join(orphan1, ".fs-safe-1.tmp"), "wb").write(b"A" * 4096)

    # Orphan 2: nested read-only subdir (0500) + symlink escape to outside dir & outside file.
    orphan2 = os.path.join(oc1000, "openclaw-sqlite-readonly-v2-nested ro")
    ro_sub = os.path.join(orphan2, "sub")
    os.makedirs(ro_sub, exist_ok=True)
    open(os.path.join(ro_sub, ".fs-safe-2.tmp"), "wb").write(b"B" * 8192)
    os.symlink(outside_nested, os.path.join(orphan2, "escape-dir"))
    os.symlink(outside_file_target, os.path.join(orphan2, "escape-file"))
    os.chmod(ro_sub, 0o500)
    os.chmod(orphan2, 0o500)

    # Orphan 3: under a second openclaw-<uid> dir.
    orphan3 = os.path.join(oc2000, "openclaw-sqlite-readonly-v2-xyz")
    os.makedirs(orphan3, exist_ok=True)
    open(os.path.join(orphan3, "copy.sqlite"), "wb").write(b"D" * 2048)

    # Unrelated entries inside runtime/tmp that must remain untouched.
    keep_file = os.path.join(oc1000, "keep.txt")
    open(keep_file, "w", encoding="utf-8").write("keep-me")
    keep_other_dir = os.path.join(oc1000, "openclaw-other-temp")
    os.makedirs(keep_other_dir, exist_ok=True)
    open(os.path.join(keep_other_dir, "data.bin"), "wb").write(b"K" * 1024)
    keep_reg_file = os.path.join(oc1000, "openclaw-sqlite-readonly-v2-not-a-dir")
    open(keep_reg_file, "wb").write(b"R" * 512)
    keep_non_oc = os.path.join(rt_tmp, "other-tool", "openclaw-sqlite-readonly-v2-unrelated")
    os.makedirs(keep_non_oc, exist_ok=True)

    # Symlink escape 1: runtime/tmp/openclaw-9999 -> outside_top
    os.symlink(outside_top, os.path.join(rt_tmp, "openclaw-9999"))
    # Symlink escape 2: runtime/tmp/openclaw-1000/openclaw-sqlite-readonly-v2-link -> outside_cand
    os.symlink(outside_cand, os.path.join(oc1000, "openclaw-sqlite-readonly-v2-link"))
    # Intra-runtime/tmp symlink: must also never follow or delete its target.
    os.symlink(keep_other_dir, os.path.join(oc1000, "openclaw-sqlite-readonly-v2-intra"))

    expected_bytes = 4096 + 8192 + 2048  # 14336 bytes (must exclude all symlink targets)

    res = run_compose(tmp, state, defaults)
    assert res.returncode == 0, (res.stdout, res.stderr)

    # All 3 genuine orphan dirs must be removed.
    assert not os.path.exists(orphan1), "orphan1 must be removed"
    assert not os.path.exists(orphan2), "orphan2 (with read-only subdir + nested symlinks) must be removed"
    assert not os.path.exists(orphan3), "orphan3 under openclaw-2000 must be removed"

    # Live agent DB and unrelated files must stay untouched.
    assert open(live_db, "rb").read() == b"LIVE_AGENT_DB_CONTENT" * 100
    assert open(live_wal, "rb").read() == b"LIVE_WAL_CONTENT" * 50
    assert open(keep_file, encoding="utf-8").read() == "keep-me"
    assert os.path.isfile(os.path.join(keep_other_dir, "data.bin"))
    assert os.path.isfile(keep_reg_file)
    assert os.path.isdir(keep_non_oc)

    # All 3 symlink escape targets must stay completely untouched.
    assert os.path.isfile(outside_top_file) and os.path.getsize(outside_top_file) == 50000
    assert os.path.isfile(outside_cand_file) and os.path.getsize(outside_cand_file) == 60000
    assert os.path.isfile(outside_nested_file) and os.path.getsize(outside_nested_file) == 70000
    assert os.path.isfile(outside_file_target) and os.path.getsize(outside_file_target) == 80000

    # Log must report exact dir count and exact reclaimed bytes, without leaking filenames/paths.
    m = re.search(
        r"compose-config: swept (\d+) stale openclaw-sqlite-readonly-v2-\* dir\(s\), reclaimed (\d+) bytes \(([0-9.]+) MiB\)",
        res.stdout,
    )
    assert m, f"expected concise swept count + reclaimed bytes log, got:\n{res.stdout}"
    assert int(m.group(1)) == 3, m.groups()
    assert int(m.group(2)) == expected_bytes, f"expected {expected_bytes} bytes, got {m.group(2)}"
    assert "WARNING: failed to sweep" not in res.stdout, res.stdout
    for forbidden in ("openclaw-sqlite-readonly-v2-abc", "nested ro", "precious", ".fs-safe-1.tmp"):
        assert forbidden not in res.stdout, f"log must not leak filename/path {forbidden!r}: {res.stdout}"
    print("compose-config full sweep + 3-level symlink defense + ro-dir + log check ok")
finally:
    for root, dirs, _ in os.walk(tmp, topdown=True, followlinks=False):
        for d in dirs:
            p = os.path.join(root, d)
            if not os.path.islink(p):
                try:
                    os.chmod(p, 0o700)
                except OSError:
                    pass
    shutil.rmtree(tmp, ignore_errors=True)

# 2. Missing runtime/tmp directory exits 0 (no-op) both in direct helper call and fresh compose-config.
tmp = tempfile.mkdtemp()
try:
    missing_tmp = os.path.join(tmp, "does-not-exist", "runtime", "tmp")
    res_cc_direct = run_sweep_helper_direct(cc_body_tpl, missing_tmp, "compose-config")
    assert res_cc_direct.returncode == 0, (res_cc_direct.stdout, res_cc_direct.stderr)
    assert json.loads(res_cc_direct.stdout.strip().splitlines()[-1]) == [0, 0], res_cc_direct.stdout

    res_mig_direct = run_sweep_helper_direct(mig_body, missing_tmp, "agent-db-migrate")
    assert res_mig_direct.returncode == 0, (res_mig_direct.stdout, res_mig_direct.stderr)
    assert json.loads(res_mig_direct.stdout.strip().splitlines()[-1]) == [0, 0], res_mig_direct.stdout

    # Fresh state dir without runtime/tmp: compose-config exits 0 and emits no swept line.
    state = os.path.join(tmp, "fresh-state")
    defaults = os.path.join(tmp, "pack", "defaults")
    os.makedirs(state, exist_ok=True)
    res_fresh = run_compose(tmp, state, defaults)
    assert res_fresh.returncode == 0, (res_fresh.stdout, res_fresh.stderr)
    assert "swept" not in res_fresh.stdout, res_fresh.stdout
    print("missing runtime/tmp no-op ok")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

# 3. agent-db-migrate sweep enforces identical realpath containment, ro-dir cleanup, and bytes logging.
tmp = tempfile.mkdtemp()
try:
    rt = os.path.join(tmp, "runtime")
    oc = os.path.join(rt, "tmp", "openclaw-1000")
    orphan = os.path.join(oc, "openclaw-sqlite-readonly-v2-mig")
    sub = os.path.join(orphan, "ro")
    os.makedirs(sub, exist_ok=True)
    open(os.path.join(sub, ".fs-safe-9.tmp"), "wb").write(b"M" * 16384)

    outside = os.path.join(tmp, "mig-outside")
    os.makedirs(outside, exist_ok=True)
    outside_f = os.path.join(outside, "keep.db")
    open(outside_f, "wb").write(b"X" * 99999)
    os.symlink(outside, os.path.join(orphan, "escape"))
    os.chmod(sub, 0o500)
    os.chmod(orphan, 0o500)

    res_mig = run_sweep_helper_direct(mig_body, os.path.join(rt, "tmp"), "agent-db-migrate")
    assert res_mig.returncode == 0, (res_mig.stdout, res_mig.stderr)
    assert not os.path.exists(orphan), "agent-db-migrate must remove read-only orphan dir"
    assert os.path.isfile(outside_f) and os.path.getsize(outside_f) == 99999
    assert "agent-db-migrate: swept 1 stale openclaw-sqlite-readonly-v2-* dir(s), reclaimed 16384 bytes" in res_mig.stdout, res_mig.stdout
    assert json.loads(res_mig.stdout.strip().splitlines()[-1]) == [1, 16384], res_mig.stdout
    print("agent-db-migrate sweep parity ok")
finally:
    for root, dirs, _ in os.walk(tmp, topdown=True, followlinks=False):
        for d in dirs:
            p = os.path.join(root, d)
            if not os.path.islink(p):
                try:
                    os.chmod(p, 0o700)
                except OSError:
                    pass
    shutil.rmtree(tmp, ignore_errors=True)
PY

# Verify compose-config still carries the sweep even when agentDbMigrate is disabled.
render --set gateway.agentDbMigrate.enabled=false > "$out"
python3 - "$out" <<'PY' || fail "compose-config must keep sweep when agentDbMigrate is disabled"
import sys, yaml
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
cc = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")
assert "_sweep_orphaned_sqlite_readonly_v2" in cc["args"][0]
print("sweep present when agentDbMigrate disabled ok")
PY

pass
