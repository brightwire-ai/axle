#!/usr/bin/env bash
# Read-only agent DB migration stamp verifier (issue #2604). Needs python3 only, not helm.
source "$(dirname "$0")/lib.sh"

MODULE_DIR="${CHART_DIR}/files/agent-db-migrate"
[ -f "${MODULE_DIR}/stamp_verify.py" ] || fail "stamp_verify.py not found"

work=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$work"' EXIT

PYTHONDONTWRITEBYTECODE=1 python3 - "$MODULE_DIR" "$work" <<'PY' || fail "stamp verifier contract failed"
import contextlib, hashlib, io, json, os, shutil, sqlite3, stat, struct, subprocess, sys

module_dir, work = sys.argv[1], sys.argv[2]
sys.path.insert(0, module_dir)
import stamp_verify as sv

VER = "2026.10.35"
TARGET = 27
REL_A = os.path.join("agents", "a", "agent", "openclaw-agent.sqlite")
cases = 0
seq = 0


def new_runtime():
    global seq
    seq += 1
    rt = os.path.join(work, f"rt{seq}")
    os.makedirs(rt)
    return rt


def db_path(rt, agent):
    return os.path.join(rt, "agents", agent, "agent", "openclaw-agent.sqlite")


def make_db(rt, agent, user_version):
    path = db_path(rt, agent)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE IF NOT EXISTS kv (k TEXT, v BLOB)")
    con.execute("INSERT INTO kv VALUES ('pad', ?)", (b"x" * 4096,))
    con.execute(f"PRAGMA user_version = {int(user_version)}")
    con.commit()
    con.close()
    return path


def stamp_file(rt, ver=VER):
    return os.path.join(rt, "state", f".agent-db-migrated-{ver}")


def write_stamp(rt, record, ver=VER, raw=None):
    path = stamp_file(rt, ver)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(raw if raw is not None else json.dumps(record))
    return path


def normal_stamp(schema=TARGET, count=1, exit_code=0, ver=VER):
    return {
        "openclawVersion": ver,
        "schemaVersion": schema,
        "dbCount": count,
        "doctorExitCode": exit_code,
        "migratedAt": "2026-01-01T00:00:00+00:00",
    }


def snapshot(root):
    """Every path under root with its type and, for a regular file, its sha256."""
    snap = {}
    for base, dirs, files in os.walk(root):
        for name in dirs + files:
            path = os.path.join(base, name)
            rel = os.path.relpath(path, root)
            st = os.lstat(path)
            if stat.S_ISLNK(st.st_mode):
                snap[rel] = ("link", os.readlink(path))
            elif stat.S_ISDIR(st.st_mode):
                snap[rel] = ("dir", "")
            elif stat.S_ISREG(st.st_mode):
                with open(path, "rb") as fh:
                    snap[rel] = ("file", hashlib.sha256(fh.read()).hexdigest())
            else:
                snap[rel] = ("special", stat.S_IFMT(st.st_mode))
    return snap


def verify(rt, **kw):
    """Run the verifier and prove it left the runtime byte-for-byte unchanged."""
    kw.setdefault("openclaw_version", VER)
    kw.setdefault("expected_schema", TARGET)
    before = snapshot(rt)
    try:
        return sv.verify_agent_db_state(rt, **kw)
    finally:
        after = snapshot(rt)
        assert after == before, f"verifier changed the runtime: {sorted(set(before.items()) ^ set(after.items()))}"


def expect(res, action, ok, what):
    global cases
    cases += 1
    assert res["action"] == action and res["ok"] is ok, f"{what}: {res}"
    assert set(res) == {"ok", "action", "reason", "dbCount", "versions", "stamp"}, f"{what}: {sorted(res)}"
    assert all(not os.path.isabs(k) for k in res["versions"]), f"{what}: {res['versions']}"
    assert work not in res["reason"], f"{what}: absolute path in reason: {res['reason']}"


def expect_error(what, fn):
    global cases
    cases += 1
    try:
        res = fn()
    except sv.StampVerifyError as exc:
        assert work not in str(exc), f"{what}: absolute path in error: {exc}"
        return
    raise AssertionError(f"{what}: expected StampVerifyError, got {res}")


# 1. Decision table: v21 no stamp -> migrate.
rt = new_runtime()
make_db(rt, "a", 21)
make_db(rt, "b", 21)
res = verify(rt)
expect(res, "migrate", False, "v21 no stamp")
assert res["dbCount"] == 2 and res["versions"][REL_A] == 21 and res["stamp"] is None, res
pre_migrate = res

# 2. Doctor left DBs at v26 with exit 2 and stamp claims completion -> recheck-stamp.
rt = new_runtime()
make_db(rt, "a", 26)
write_stamp(rt, normal_stamp(schema=26, exit_code=2))
incomplete = verify(rt)
expect(incomplete, "recheck-stamp", False, "v26 after doctor exit 2")

# 3. Stamp claims v27 but DB is at v26 -> recheck-stamp.
rt = new_runtime()
make_db(rt, "a", 26)
write_stamp(rt, normal_stamp())
res = verify(rt)
expect(res, "recheck-stamp", False, "stamp present, DB at v26")
assert res["stamp"]["schemaVersion"] == 27 and "=v26" in res["reason"], res

# 4. no-agent-dbs stamp, then restored v21 or v27 DB -> recheck-stamp.
no_db_stamp = {"openclawVersion": VER, "dbCount": 0, "skipped": "no-agent-dbs", "migratedAt": "2026-01-01T00:00:00+00:00"}
rt = new_runtime()
write_stamp(rt, no_db_stamp)
expect(verify(rt), "no-agent-dbs", False, "no-agent-dbs stamp, still empty")
make_db(rt, "a", 21)
expect(verify(rt), "recheck-stamp", False, "no-agent-dbs stamp, restored v21 DB")
rt = new_runtime()
write_stamp(rt, no_db_stamp)
make_db(rt, "a", 27)
expect(verify(rt), "recheck-stamp", False, "no-agent-dbs stamp, restored v27 DB")

# 5. Empty runtime with no stamp or consistent stamps -> no-agent-dbs (ok only with allow_empty=True).
rt = new_runtime()
empty_default = verify(rt)
empty_allowed = verify(rt, allow_empty=True)
expect(empty_default, "no-agent-dbs", False, "empty runtime")
assert empty_default["dbCount"] == 0 and empty_default["versions"] == {}, empty_default
expect(empty_allowed, "no-agent-dbs", True, "empty runtime, allow_empty")
expect(verify(rt, allow_empty=1), "no-agent-dbs", False, "empty runtime, allow_empty not bool")

for what, record in [
    ("no-agent-dbs stamp", no_db_stamp),
    ("no-agent-dbs stamp without dbCount", {"openclawVersion": VER, "skipped": "no-agent-dbs"}),
    ("empty runtime matching schemaVersion and dbCount 0", {"openclawVersion": VER, "dbCount": 0, "schemaVersion": TARGET}),
]:
    rt = new_runtime()
    write_stamp(rt, record)
    expect(verify(rt), "no-agent-dbs", False, f"{what} (allow_empty=False)")
    expect(verify(rt, allow_empty=True), "no-agent-dbs", True, f"{what} (allow_empty=True)")

# 5b. Empty runtime with inconsistent stamp -> recheck-stamp even with allow_empty=True.
for what, record in [
    ("other openclawVersion", {"openclawVersion": "2026.9.1", "dbCount": 0, "skipped": "no-agent-dbs"}),
    ("mismatched schemaVersion", {"openclawVersion": VER, "dbCount": 0, "schemaVersion": 26}),
    ("no-agent-dbs with mismatched schemaVersion", {"openclawVersion": VER, "dbCount": 0, "skipped": "no-agent-dbs", "schemaVersion": 26}),
    ("missing schemaVersion", {"openclawVersion": VER, "dbCount": 0}),
    ("string schemaVersion", {"openclawVersion": VER, "dbCount": 0, "schemaVersion": "27"}),
    ("bool schemaVersion", {"openclawVersion": VER, "dbCount": 0, "schemaVersion": True}),
    ("unknown skipped value", {"openclawVersion": VER, "dbCount": 0, "skipped": "because"}),
    ("null skipped value", {"openclawVersion": VER, "dbCount": 0, "skipped": None}),
    ("pre-2026.10 on 2026.10.35", {"openclawVersion": VER, "dbCount": 0, "schemaVersion": TARGET, "skipped": "pre-2026.10"}),
    ("non-zero dbCount", normal_stamp(count=1)),
    ("no-agent-dbs with non-zero dbCount", {"openclawVersion": VER, "dbCount": 1, "skipped": "no-agent-dbs"}),
]:
    rt = new_runtime()
    write_stamp(rt, record)
    expect(verify(rt), "recheck-stamp", False, f"empty {what}")
    bad_res = verify(rt, allow_empty=True)
    expect(bad_res, "recheck-stamp", False, f"empty {what} (allow_empty)")
    cases += 1
    assert sv.doctor_exit_acceptable(0, bad_res) is False and sv.doctor_exit_acceptable(1, bad_res) is False

rt = new_runtime()
other_empty_stamp = write_stamp(rt, {"openclawVersion": "2026.9.1", "dbCount": 0, "skipped": "no-agent-dbs"}, ver="2026.9.1")
expect(verify(rt, stamp_path=other_empty_stamp, allow_empty=True), "recheck-stamp", False, "empty explicit stamp wrong version")

rt = new_runtime()
write_stamp(rt, {"openclawVersion": "2026.9.5", "dbCount": 0, "schemaVersion": 1, "skipped": "pre-2026.10"}, ver="2026.9.5")
expect(verify(rt, openclaw_version="2026.9.5", expected_schema=21, allow_empty=True), "recheck-stamp", False, "empty pre-2026.10 schema mismatch")

# 6. Malformed, symlinked, or directory stamps fail closed.
for what, raw in [
    ("invalid JSON", "{not json"),
    ("empty file", ""),
    ("JSON array", "[1]"),
    ("missing openclawVersion", json.dumps({"schemaVersion": 27, "dbCount": 1})),
    ("non-string openclawVersion", json.dumps({"openclawVersion": 27})),
    ("blank openclawVersion", json.dumps({"openclawVersion": " "})),
    ("string dbCount", json.dumps(dict(normal_stamp(), dbCount="1"))),
    ("bool dbCount", json.dumps(dict(normal_stamp(), dbCount=True))),
    ("oversized", json.dumps(dict(normal_stamp(), pad="x" * 70000))),
]:
    rt = new_runtime()
    make_db(rt, "a", 27)
    write_stamp(rt, None, raw=raw)
    expect_error(f"malformed stamp ({what})", lambda rt=rt: verify(rt))

rt = new_runtime()
make_db(rt, "a", 27)
os.makedirs(os.path.join(rt, "state"))
real = os.path.join(rt, "state", "real-stamp")
with open(real, "w", encoding="utf-8") as fh:
    json.dump(normal_stamp(), fh)
os.symlink(real, stamp_file(rt))
expect_error("symlinked stamp", lambda: verify(rt))

rt = new_runtime()
make_db(rt, "a", 27)
os.makedirs(stamp_file(rt))
expect_error("directory stamp", lambda: verify(rt))

# 7. Stamp for another version, mixed versions, good restart, no stamp.
rt = new_runtime()
make_db(rt, "a", 27)
other = write_stamp(rt, normal_stamp(ver="2026.9.1"), ver="2026.9.1")
expect(verify(rt, stamp_path=other), "recheck-stamp", False, "stamp for another version (explicit)")
write_stamp(rt, normal_stamp(ver="2026.9.1"))
expect(verify(rt), "recheck-stamp", False, "stamp content for another version")

rt = new_runtime()
make_db(rt, "a", 27)
make_db(rt, "b", 26)
expect(verify(rt), "migrate", False, "mixed versions, no stamp")
write_stamp(rt, normal_stamp(count=2))
expect(verify(rt), "recheck-stamp", False, "mixed versions, stamp")

rt = new_runtime()
make_db(rt, "a", 27)
make_db(rt, "b", 27)
write_stamp(rt, normal_stamp(count=2, exit_code=1))
complete = verify(rt)
expect(complete, "complete", True, "good restart")
assert complete["dbCount"] == 2 and set(complete["versions"].values()) == {27}, complete

rt = new_runtime()
make_db(rt, "a", 27)
expect(verify(rt), "complete", True, "v27 no stamp")

# 8. Stamp consistency details, pre-2026.10 rules, caller-provided target schema.
for what, record, action, ok in [
    ("schemaVersion differs", normal_stamp(schema=28), "recheck-stamp", False),
    ("schemaVersion missing", {"openclawVersion": VER, "dbCount": 1}, "recheck-stamp", False),
    ("schemaVersion string", normal_stamp(schema="27"), "recheck-stamp", False),
    ("schemaVersion bool", normal_stamp(schema=True), "recheck-stamp", False),
    ("dbCount differs", normal_stamp(count=2), "recheck-stamp", False),
    ("unknown skipped", dict(normal_stamp(), skipped="because"), "recheck-stamp", False),
    ("null skipped", dict(normal_stamp(), skipped=None), "recheck-stamp", False),
    ("pre-2026.10 on 2026.10.35 schema=1", dict(normal_stamp(schema=1), skipped="pre-2026.10"), "recheck-stamp", False),
    ("pre-2026.10 on 2026.10.35 schema=27", dict(normal_stamp(schema=27), skipped="pre-2026.10"), "recheck-stamp", False),
    ("pre-2026.10 on 2026.10.35 missing schema", {"openclawVersion": VER, "dbCount": 1, "skipped": "pre-2026.10"}, "recheck-stamp", False),
    ("stamp without dbCount", {"openclawVersion": VER, "schemaVersion": 27}, "complete", True),
]:
    rt = new_runtime()
    make_db(rt, "a", 27)
    write_stamp(rt, record)
    expect(verify(rt), action, ok, what)

for what, db_ver, record, action, ok in [
    ("pre-2026.10 2026.9.5 matching v21", 21, dict(normal_stamp(schema=21, ver="2026.9.5"), skipped="pre-2026.10"), "complete", True),
    ("pre-2026.10 2026.9.5 schema=1 mismatch", 21, dict(normal_stamp(schema=1, ver="2026.9.5"), skipped="pre-2026.10"), "recheck-stamp", False),
    ("pre-2026.10 2026.9.5 missing schema", 21, {"openclawVersion": "2026.9.5", "dbCount": 1, "skipped": "pre-2026.10"}, "recheck-stamp", False),
    ("pre-2026.10 2026.9.5 DB v20 vs stamp v21", 20, dict(normal_stamp(schema=21, ver="2026.9.5"), skipped="pre-2026.10"), "recheck-stamp", False),
]:
    rt = new_runtime()
    make_db(rt, "a", db_ver)
    write_stamp(rt, record, ver="2026.9.5")
    expect(verify(rt, openclaw_version="2026.9.5", expected_schema=21), action, ok, what)

rt = new_runtime()
make_db(rt, "a", 27)
write_stamp(rt, normal_stamp())
expect(verify(rt, expected_schema=28), "recheck-stamp", False, "target 28, DB and stamp at v27")

# 9. Invalid arguments and doctor_exit_acceptable.
rt = new_runtime()
make_db(rt, "a", 27)
for what, kw in [
    ("schema None", {"expected_schema": None}),
    ("schema 0", {"expected_schema": 0}),
    ("schema negative", {"expected_schema": -1}),
    ("schema bool", {"expected_schema": True}),
    ("schema string", {"expected_schema": "27"}),
    ("schema float", {"expected_schema": 27.0}),
    ("version empty", {"openclaw_version": ""}),
    ("version None", {"openclaw_version": None}),
    ("version separator", {"openclaw_version": "../x"}),
]:
    expect_error(f"invalid arg ({what})", lambda kw=kw: verify(rt, **kw))
expect_error("missing runtime", lambda: sv.verify_agent_db_state(
    os.path.join(work, "absent"), openclaw_version=VER, expected_schema=TARGET
))

cases += 1
ok_fn = sv.doctor_exit_acceptable
assert ok_fn(0, complete) is True and ok_fn(1, complete) is True
assert ok_fn(0, empty_allowed) is True and ok_fn(1, empty_allowed) is False
assert ok_fn(0, empty_default) is False and ok_fn(1, empty_default) is False
assert ok_fn(0, pre_migrate) is False and ok_fn(1, pre_migrate) is False
assert ok_fn(0, incomplete) is False and ok_fn(1, incomplete) is False
assert ok_fn(2, complete) is False and ok_fn(137, complete) is False
assert ok_fn(-9, complete) is False and ok_fn(-15, complete) is False
for bad in (None, "0", 0.0, True, False):
    assert ok_fn(bad, complete) is False
assert ok_fn(0, None) is False and ok_fn(0, {}) is False
assert ok_fn(0, {"ok": 1, "action": "complete"}) is False
assert ok_fn(1, {"ok": True, "action": "migrate"}) is False

# 10. Path isolation: symlinks at any component (runtime, agents, agents/<id>,
#     agents/<id>/agent, DB, state, explicit stamp, intermediate, .., relative,
#     trailing slash, sidecars) and FIFOs fail closed.
ext = os.path.join(work, "external-isolation")
os.makedirs(ext)
ext_db = make_db(ext, "ext", 27)
ext_state = os.path.join(ext, "state")
os.makedirs(ext_state)
with open(os.path.join(ext_state, f".agent-db-migrated-{VER}"), "w", encoding="utf-8") as fh:
    json.dump(normal_stamp(), fh)

rt = new_runtime()
target = make_db(rt, "a", 27)
link = db_path(rt, "b")
os.makedirs(os.path.dirname(link))
os.symlink(target, link)
expect_error("symlinked DB (verify)", lambda: verify(rt))
expect_error("symlinked DB (find_agent_dbs)", lambda: sv.find_agent_dbs(rt))
expect_error("symlinked DB (read_user_version)", lambda: sv.read_user_version(link))

rt = new_runtime()
junk = db_path(rt, "a")
os.makedirs(os.path.dirname(junk))
with open(junk, "wb") as fh:
    fh.write(b"this is not a sqlite database" * 64)
expect_error("non-SQLite DB file", lambda: verify(rt))

rt = new_runtime()
os.makedirs(db_path(rt, "a"))
expect_error("directory at DB path", lambda: verify(rt))

rt_real = new_runtime()
make_db(rt_real, "a", 27)
rt_link = os.path.join(work, "rt-symlink")
os.symlink(rt_real, rt_link)
expect_error("symlinked runtime (verify)", lambda: verify(rt_link))
expect_error("symlinked runtime (find_agent_dbs)", lambda: sv.find_agent_dbs(rt_link))
expect_error("symlinked runtime trailing slash", lambda: verify(rt_link + "/"))

rt = new_runtime()
os.symlink(os.path.join(ext, "agents"), os.path.join(rt, "agents"))
expect_error("symlinked agents dir", lambda: verify(rt))

sym_agent_id_rt = new_runtime()
os.makedirs(os.path.join(sym_agent_id_rt, "agents"))
os.symlink(os.path.join(ext, "agents", "ext"), os.path.join(sym_agent_id_rt, "agents", "a"))
expect_error("symlinked agents/<id> (verify)", lambda: verify(sym_agent_id_rt))
expect_error("symlinked agents/<id> (find_agent_dbs)", lambda: sv.find_agent_dbs(sym_agent_id_rt))

sym_agent_dir_rt = new_runtime()
os.makedirs(os.path.join(sym_agent_dir_rt, "agents", "a"))
os.symlink(os.path.join(ext, "agents", "ext", "agent"), os.path.join(sym_agent_dir_rt, "agents", "a", "agent"))
expect_error("symlinked agents/<id>/agent (verify)", lambda: verify(sym_agent_dir_rt))
expect_error("symlinked agents/<id>/agent (find_agent_dbs)", lambda: sv.find_agent_dbs(sym_agent_dir_rt))

for rel_path, target_name in [
    (os.path.join("agents", "dangling"), "does-not-exist"),
    (os.path.join("agents", "a", "agent"), "does-not-exist"),
]:
    rt = new_runtime()
    os.makedirs(os.path.dirname(os.path.join(rt, rel_path)))
    os.symlink(os.path.join(ext, target_name), os.path.join(rt, rel_path))
    expect_error(f"dangling symlink {rel_path}", lambda rt=rt: sv.find_agent_dbs(rt))

rt = new_runtime()
os.makedirs(os.path.join(rt, "agents"))
os.symlink(ext_db, os.path.join(rt, "agents", "file-link"))
expect_error("symlink-to-file agents/<id>", lambda: sv.find_agent_dbs(rt))

sym_state_rt = new_runtime()
make_db(sym_state_rt, "a", 27)
os.symlink(ext_state, os.path.join(sym_state_rt, "state"))
expect_error("symlinked state dir", lambda: verify(sym_state_rt))

# Intermediate symlinks, .., relative paths, and trailing slashes.
ext_nested = os.path.join(work, "external-nested")
ext_nested_sub = os.path.join(ext_nested, "sub", "deep")
os.makedirs(ext_nested_sub)
shutil.copy(ext_db, os.path.join(ext_nested_sub, "openclaw-agent.sqlite"))
with open(os.path.join(ext_nested_sub, f".agent-db-migrated-{VER}"), "w", encoding="utf-8") as fh:
    json.dump(normal_stamp(), fh)
ext_mid_link = os.path.join(ext_nested, "mid-link")
os.symlink(ext_nested, ext_mid_link)
ext_mid_stamp = os.path.join(ext_mid_link, "sub", "deep", f".agent-db-migrated-{VER}")
nested_rt_real = os.path.join(ext_nested, "nested-rt")
make_db(nested_rt_real, "a", 27)
nested_rt_via_link = os.path.join(ext_mid_link, "nested-rt")

valid_rt = new_runtime()
valid_db = make_db(valid_rt, "a", 27)
valid_stamp = write_stamp(valid_rt, normal_stamp())
os.symlink(ext_nested, os.path.join(valid_rt, "link"))

expect_error("read_user_version symlinked parent", lambda: sv.read_user_version(
    os.path.join(sym_agent_dir_rt, "agents", "a", "agent", "openclaw-agent.sqlite")
))
expect_error("read_user_version intermediate symlink", lambda: sv.read_user_version(
    os.path.join(valid_rt, "link", "sub", "deep", "openclaw-agent.sqlite")
))
expect_error("read_user_version dotdot through symlink", lambda: sv.read_user_version(
    os.path.join(sym_agent_id_rt, "agents", "a", "..", "a", "agent", "openclaw-agent.sqlite")
))
expect_error("read_user_version trailing slash", lambda: sv.read_user_version(valid_db + "/"))

expect_error("read_stamp symlinked parent", lambda: sv.read_stamp(
    os.path.join(sym_state_rt, "state", f".agent-db-migrated-{VER}")
))
expect_error("read_stamp intermediate symlink", lambda: sv.read_stamp(ext_mid_stamp))
expect_error("read_stamp dotdot through symlink", lambda: sv.read_stamp(
    os.path.join(sym_state_rt, "state", "..", "state", f".agent-db-migrated-{VER}")
))
expect_error("read_stamp missing child under symlink", lambda: sv.read_stamp(
    os.path.join(ext_mid_link, "missing", "stamp")
))
cases += 1
assert sv.read_stamp(os.path.join(valid_rt, "missing", "sub", "stamp")) is None
expect_error("read_stamp trailing slash", lambda: sv.read_stamp(valid_stamp + "/"))

saved_cwd = os.getcwd()
try:
    os.chdir(valid_rt)
    expect_error("read_user_version relative symlink", lambda: sv.read_user_version(
        os.path.join("link", "sub", "deep", "openclaw-agent.sqlite")
    ))
    expect_error("read_stamp relative symlink", lambda: sv.read_stamp(
        os.path.join("link", "sub", "deep", f".agent-db-migrated-{VER}")
    ))
finally:
    os.chdir(saved_cwd)

expect_error("verify explicit external stamp intermediate symlink", lambda: verify(valid_rt, stamp_path=ext_mid_stamp))
expect_error("verify explicit in-runtime stamp intermediate symlink", lambda: verify(
    valid_rt, stamp_path=os.path.join(valid_rt, "link", "sub", "deep", f".agent-db-migrated-{VER}")
))
expect_error("verify explicit stamp equal to runtime dir", lambda: verify(valid_rt, stamp_path=valid_rt))
expect_error("verify runtime with intermediate symlink", lambda: verify(nested_rt_via_link))

# Symlinked sidecars and FIFOs fail closed without blocking.
for suffix in ("-wal", "-journal"):
    rt = new_runtime()
    p = make_db(rt, "a", 27)
    ext_side = os.path.join(ext, f"side{suffix}")
    with open(ext_side, "wb") as fh:
        fh.write(b"x" * 16)
    os.symlink(ext_side, p + suffix)
    expect_error(f"symlinked {suffix} sidecar", lambda rt=rt: verify(rt))

    rt_f = new_runtime()
    pf = make_db(rt_f, "a", 27)
    os.mkfifo(pf + suffix)
    expect_error(f"FIFO {suffix} sidecar", lambda pf=pf: sv.read_user_version(pf))

rt = new_runtime()
fifo_db = db_path(rt, "a")
os.makedirs(os.path.dirname(fifo_db))
os.mkfifo(fifo_db)
expect_error("FIFO DB path", lambda: verify(rt))

rt = new_runtime()
make_db(rt, "a", 27)
os.makedirs(os.path.join(rt, "state"))
os.mkfifo(stamp_file(rt))
expect_error("FIFO stamp path", lambda: verify(rt))

# 11. WAL replay and validation: committed transactions still in -wal are read directly
#     without writing -wal or -shm files, matching SQLite.
def wal_runtime(steps, page_size=None, auto_vacuum=None):
    live = os.path.join(work, f"live-{seq}")
    os.makedirs(live)
    src = os.path.join(live, "db")
    con = sqlite3.connect(src)
    if page_size is not None:
        con.execute(f"PRAGMA page_size = {int(page_size)}")
    if auto_vacuum is not None:
        con.execute(f"PRAGMA auto_vacuum = {auto_vacuum}")
    con.execute("PRAGMA journal_mode = WAL")
    con.execute("PRAGMA wal_autocheckpoint = 0")
    con.execute("CREATE TABLE kv (k TEXT, v BLOB)")
    con.execute("PRAGMA user_version = 26")
    con.commit()
    con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    steps(con)
    rt = new_runtime()
    dst = db_path(rt, "a")
    os.makedirs(os.path.dirname(dst))
    shutil.copy(src, dst)
    if os.path.exists(src + "-wal"):
        shutil.copy(src + "-wal", dst + "-wal")
    con.close()
    return rt, dst


# Checkpointed WAL-mode DB (no -wal and 0-byte -wal after TRUNCATE).
rt = new_runtime()
p = db_path(rt, "a")
os.makedirs(os.path.dirname(p))
con = sqlite3.connect(p)
con.execute("PRAGMA journal_mode = WAL")
con.execute("CREATE TABLE kv (k TEXT, v BLOB)")
con.execute("PRAGMA user_version = 27")
con.commit()
con.close()
expect(verify(rt), "complete", True, "checkpointed WAL-mode DB (no -wal)")
assert sorted(os.listdir(os.path.dirname(p))) == ["openclaw-agent.sqlite"]

for ver, action, ok in [(27, "complete", True), (26, "migrate", False)]:
    rt, dst = wal_runtime(lambda c, v=ver: (c.execute(f"PRAGMA user_version = {v}"), c.commit(), c.execute("PRAGMA wal_checkpoint(TRUNCATE)")))
    assert os.path.getsize(dst + "-wal") == 0
    expect(verify(rt), action, ok, f"checkpointed WAL v{ver} (0-byte -wal)")


# Committed transaction still in -wal (main DB remains at v26).
def one_commit(con):
    con.execute("INSERT INTO kv VALUES ('pad', ?)", (b"x" * 20000,))
    con.execute("PRAGMA user_version = 27")
    con.commit()


def restarted_wal(con):
    con.execute("PRAGMA user_version = 25")
    con.execute("INSERT INTO kv VALUES ('pad', ?)", (b"x" * 20000,))
    con.commit()
    con.execute("PRAGMA wal_checkpoint(RESTART)")
    con.execute("PRAGMA user_version = 27")
    con.commit()


def uncommitted_tail(con):
    one_commit(con)
    con.execute("PRAGMA cache_size = 1")
    con.execute("BEGIN")
    con.execute("PRAGMA user_version = 99")
    con.executemany("INSERT INTO kv VALUES ('spill', ?)", [(b"y" * 4000,)] * 200)
    assert con.in_transaction


def shrinking_wal(con):
    con.executemany("INSERT INTO kv VALUES (?, ?)", [(str(i), b"x" * 3000) for i in range(40)])
    con.commit()
    con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    con.execute("PRAGMA cache_size = 1")
    con.execute("BEGIN")
    con.execute("PRAGMA user_version = 27")
    con.executemany("INSERT INTO kv VALUES (?, ?)", [(str(100 + i), b"y" * 3000) for i in range(40)])
    con.execute("DELETE FROM kv WHERE CAST(k AS INT) >= 2")
    con.commit()


for what, steps, kw in [
    ("committed transaction in WAL", one_commit, {}),
    ("restarted WAL with stale frames", restarted_wal, {}),
    ("uncommitted spilled frames after commit", uncommitted_tail, {}),
    ("auto_vacuum=FULL shrinking transaction in WAL", shrinking_wal, {"auto_vacuum": "FULL"}),
    ("64 KiB page-size commit in WAL", one_commit, {"page_size": 65536}),
]:
    rt, dst = wal_runtime(steps, **kw)
    assert os.path.getsize(dst + "-wal") > 0
    res = verify(rt)
    expect(res, "complete", True, what)
    assert res["versions"] == {REL_A: 27}, res
    assert sorted(os.listdir(os.path.dirname(dst))) == ["openclaw-agent.sqlite", "openclaw-agent.sqlite-wal"]
wal_committed_rt = rt

# Real SQLite VACUUM + PASSIVE checkpoint leaving a non-empty WAL still reads v27.
live_vac = os.path.join(work, f"live-vac-{seq}")
os.makedirs(live_vac)
src_vac = os.path.join(live_vac, "db")
con = sqlite3.connect(src_vac)
con.execute("PRAGMA journal_mode = WAL")
con.execute("CREATE TABLE t (k INTEGER PRIMARY KEY, v BLOB)")
con.executemany("INSERT INTO t (v) VALUES (?)", [(b"x" * 3500,) for _ in range(120)])
con.execute("DELETE FROM t WHERE k > 40")
con.execute("PRAGMA user_version = 21")
con.commit()
con.close()
con = sqlite3.connect(src_vac)
con.execute("PRAGMA user_version = 27")
con.execute("VACUUM")
con.execute("PRAGMA wal_checkpoint(PASSIVE)")
rt_vac = new_runtime()
dst_vac = db_path(rt_vac, "a")
os.makedirs(os.path.dirname(dst_vac))
shutil.copy(src_vac, dst_vac)
shutil.copy(src_vac + "-wal", dst_vac + "-wal")
con.close()
assert os.path.getsize(dst_vac + "-wal") > 0
expect(verify(rt_vac), "complete", True, "VACUUM + PASSIVE checkpoint leftover WAL")

# Corrupt WAL frame checksum falls back to main DB (v26), matching SQLite.
rt, dst = wal_runtime(one_commit)
with open(dst + "-wal", "r+b") as fh:
    fh.seek(40)
    fh.write(b"\xff" * 8)
expect(verify(rt), "migrate", False, "corrupt WAL frame checksum falls back to main DB")

# Hot rollback journal, non-WAL DB + -wal, and 0/1-byte DB + -wal fail closed.
hot_journal_rt = new_runtime()
hj_path = make_db(hot_journal_rt, "a", 27)
with open(hj_path + "-journal", "wb") as fh:
    fh.write(b"\xd9\xd5\x05\xf9\x20\xa1\x63\xd7" + b"\0" * 504)
expect_error("hot rollback journal", lambda: verify(hot_journal_rt))

rt_rb = new_runtime()
rb_path = make_db(rt_rb, "a", 26)
_src_rt, src_dst = wal_runtime(one_commit)
shutil.copy(src_dst + "-wal", rb_path + "-wal")
expect_error("non-WAL DB with non-empty -wal", lambda: verify(rt_rb))

for main_bytes, what in [(b"", "0-byte"), (b"S", "1-byte")]:
    rt, dst = wal_runtime(one_commit)
    with open(dst, "wb") as fh:
        fh.write(main_bytes)
    expect_error(f"{what} main DB with non-empty -wal", lambda rt=rt: verify(rt))

rt_empty = new_runtime()
ep = db_path(rt_empty, "a")
os.makedirs(os.path.dirname(ep))
with open(ep, "wb"):
    pass
expect(verify(rt_empty), "migrate", False, "0-byte main DB, no -wal")
with open(ep + "-wal", "wb"):
    pass
expect(verify(rt_empty), "migrate", False, "0-byte main DB, empty -wal")

# 11b. Incompatible WAL contracts via one compact helper.
def wal_sum(data, order, s0, s1):
    words = struct.unpack(f"{order}{len(data) // 4}I", data)
    for i in range(0, len(words), 2):
        s0 = (s0 + words[i] + s1) & 0xFFFFFFFF
        s1 = (s1 + words[i + 1] + s0) & 0xFFFFFFFF
    return s0, s1


def make_wal(page_size, frames, *, big_endian=False, fmt=3007000, salt=(0x1234, 0x5678)):
    order = ">" if big_endian else "<"
    head = struct.pack(">6I", 0x377F0683 if big_endian else 0x377F0682, fmt, page_size, 0, salt[0], salt[1])
    s0, s1 = wal_sum(head, order, 0, 0)
    out = bytearray(head + struct.pack(">2I", s0, s1))
    for pgno, commit_size, page in frames:
        frame = struct.pack(">2I", pgno, commit_size)
        s0, s1 = wal_sum(frame, order, s0, s1)
        s0, s1 = wal_sum(page, order, s0, s1)
        out += frame + struct.pack(">4I", salt[0], salt[1], s0, s1) + page
    return bytes(out)


def wal_base():
    rt, dst = wal_runtime(lambda c: c.execute("PRAGMA wal_checkpoint(TRUNCATE)"))
    with open(dst, "rb") as fh:
        main = fh.read()
    ps = struct.unpack(">H", main[16:18])[0]
    npages = len(main) // ps
    p1_27 = bytearray(main[:ps])
    p1_27[60:64] = struct.pack(">i", 27)
    return rt, dst, main, ps, npages, p1_27


rt, dst, _main, ps, npages, p1_27 = wal_base()
with open(dst + "-wal", "wb") as fh:
    fh.write(make_wal(ps, [(1, npages, bytes(p1_27))], big_endian=True))
expect(verify(rt), "complete", True, "valid big-endian WAL")

bad_ps_p1 = bytearray(1024)
bad_ps_p1[:100] = p1_27[:100]
bad_ps_p1[16:18] = struct.pack(">H", 1024)
bad_magic = bytearray(ps)
bad_magic[60:64] = struct.pack(">i", 27)
bad_enc = bytearray(p1_27)
bad_enc[56:60] = struct.pack(">I", 2)

for what, wal_builder in [
    ("unsupported format version", lambda ps, np, p1: make_wal(ps, [(1, np, bytes(p1))], fmt=3007001)),
    ("mismatched WAL page size", lambda ps, np, p1: make_wal(1024, [(1, np, bytes(bad_ps_p1))])),
    ("invalid frame pgno=0", lambda ps, np, p1: make_wal(ps, [(1, 0, bytes(p1)), (0, np, bytes(ps))])),
    ("pgno > commit_size", lambda ps, np, p1: make_wal(ps, [(1, 0, bytes(p1)), (5, 2, bytes(ps))])),
    ("commit_size != page-1 db size", lambda ps, np, p1: make_wal(ps, [(1, 1, bytes(p1))])),
    ("bad page-1 magic", lambda ps, np, p1: make_wal(ps, [(1, np, bytes(bad_magic))])),
    ("mismatched page-1 encoding", lambda ps, np, p1: make_wal(ps, [(1, np, bytes(bad_enc))])),
]:
    rt, dst, _main, ps, npages, p1_27 = wal_base()
    with open(dst + "-wal", "wb") as fh:
        fh.write(wal_builder(ps, npages, p1_27))
    expect_error(what, lambda rt=rt: verify(rt))

rt, dst, main, _ps, _npages, _p1_27 = wal_base()
os.unlink(dst + "-wal")
with open(dst, "wb") as fh:
    fh.write(main[:5000])
expect_error("truncated main DB", lambda: verify(rt))

# 12. Unusable paths fail closed with StampVerifyError and no absolute path.
state_is_file = new_runtime()
make_db(state_is_file, "a", 27)
with open(os.path.join(state_is_file, "state"), "w", encoding="utf-8") as fh:
    fh.write("not a directory")
expect_error("state is a regular file", lambda: verify(state_is_file))
expect_error("state is a regular file (read_stamp)", lambda: sv.read_stamp(stamp_file(state_is_file)))
expect_error("over-long stamp path", lambda: verify(valid_rt, stamp_path=os.path.join(valid_rt, "x" * 5000)))
expect_error("NUL in runtime", lambda: sv.find_agent_dbs(valid_rt + "\0"))
for what, bad in [("empty", ""), ("None", None), ("bytes", b"x"), ("int", 3), ("list", ["x"])]:
    expect_error(f"invalid DB path ({what})", lambda bad=bad: sv.read_user_version(bad))
    expect_error(f"invalid stamp_path ({what})", lambda bad=bad: sv.read_stamp(bad))

# 13. Inventory contract: AGENT_DB_GLOB, skipped entries, full-path sorting.
rt = new_runtime()
with open(os.path.join(rt, "agents"), "w", encoding="utf-8") as fh:
    fh.write("not a directory")
expect(verify(rt), "no-agent-dbs", False, "agents is a regular file")

rt = new_runtime()
make_db(rt, "a", 27)
make_db(rt, ".hidden", 21)
os.makedirs(os.path.join(rt, "agents", "no-agent-dir"))
os.makedirs(os.path.join(rt, "agents", "no-db", "agent"))
with open(os.path.join(rt, "agents", "file-id"), "w", encoding="utf-8") as fh:
    fh.write("x")
os.makedirs(os.path.join(rt, "agents", "file-agent"))
with open(os.path.join(rt, "agents", "file-agent", "agent"), "w", encoding="utf-8") as fh:
    fh.write("x")
res = verify(rt)
expect(res, "complete", True, "inventory skips non-database entries")
assert res["versions"] == {REL_A: 27}, res

cases += 1
assert sv.AGENT_DB_GLOB == os.path.join("agents", "*", "agent", "openclaw-agent.sqlite")
rt = new_runtime()
prefix_ids = ["main", "main-2", "main.x", "main0", "a"]
for agent in prefix_ids:
    make_db(rt, agent, 27)
found = sv.find_agent_dbs(rt)
assert found == sorted(db_path(rt, agent) for agent in prefix_ids), found
assert found.index(db_path(rt, "main-2")) < found.index(db_path(rt, "main")), found
res = verify(rt)
expect(res, "complete", True, "prefix-sharing agent ids")
assert list(res["versions"]) == sorted(res["versions"])

# 14. Permission checks (skipped when running as root).
if os.geteuid() != 0:
    def without_access(path, fn, mode=0):
        old = os.stat(path).st_mode & 0o7777
        os.chmod(path, mode)
        try:
            return fn()
        finally:
            os.chmod(path, old)

    def verify_without_access(rt, path, mode=0, **kw):
        before = snapshot(rt)
        try:
            return without_access(path, lambda: sv.verify_agent_db_state(
                rt, openclaw_version=VER, expected_schema=TARGET, **kw
            ), mode)
        finally:
            assert snapshot(rt) == before, "verifier changed the runtime"

    rt = new_runtime()
    make_db(rt, "a", 27)
    write_stamp(rt, normal_stamp())
    for rel in [
        "state",
        "agents",
        os.path.join("agents", "a"),
        os.path.join("agents", "a", "agent"),
        REL_A,
        os.path.join("state", f".agent-db-migrated-{VER}"),
    ]:
        expect_error(f"unreadable {rel}", lambda rel=rel: verify_without_access(rt, os.path.join(rt, rel), allow_empty=True))
    for mode in (0o400, 0o100):
        expect_error(f"agents dir mode {mode:o}", lambda m=mode: verify_without_access(rt, os.path.join(rt, "agents"), m, allow_empty=True))
    expect(verify(rt), "complete", True, "permissions restored")
    rt_w, dst_w = wal_runtime(one_commit)
    expect_error("unreadable -wal sidecar", lambda: verify_without_access(rt_w, dst_w + "-wal"))
else:
    print("stamp verifier: running as root, permission cases skipped")

# 15. CLI exit codes: 0 ok, 2 not ok, 3 error. Output never carries an absolute path.
def cli(*args):
    cmd = [sys.executable, os.path.join(module_dir, "stamp_verify.py"), *args]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60,
                          env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1"))
    assert work not in proc.stdout and work not in proc.stderr, (proc.stdout, proc.stderr)
    return proc


base = ["--openclaw-version", VER, "--expected-schema", str(TARGET)]
good = new_runtime()
make_db(good, "a", 27)
write_stamp(good, normal_stamp())
stale = new_runtime()
make_db(stale, "a", 26)
write_stamp(stale, normal_stamp())
broken = new_runtime()
make_db(broken, "a", 27)
write_stamp(broken, None, raw="{")
empty = new_runtime()
empty_bad_stamp = new_runtime()
write_stamp(empty_bad_stamp, {"openclawVersion": "2026.9.1", "dbCount": 0, "schemaVersion": 26})
snaps = {rt: snapshot(rt) for rt in (good, stale, broken, empty, empty_bad_stamp, wal_committed_rt, hot_journal_rt)}

cases += 1
proc = cli("--runtime", good, *base)
assert proc.returncode == 0 and "action=complete ok=true" in proc.stdout, (proc.returncode, proc.stdout)
proc = cli("--runtime", good, *base, "--json")
out = json.loads(proc.stdout)
assert proc.returncode == 0 and out["action"] == "complete" and out["ok"] is True
assert out["versions"] == {REL_A: 27} and out["stamp"]["schemaVersion"] == 27
proc = cli("--runtime", wal_committed_rt, *base)
assert proc.returncode == 0 and "action=complete ok=true" in proc.stdout, (proc.returncode, proc.stdout)
proc = cli("--runtime", stale, *base)
assert proc.returncode == 2 and "action=recheck-stamp ok=false" in proc.stdout
proc = cli("--runtime", stale, *base, "--stamp", os.path.join(stale, "state", "absent"))
assert proc.returncode == 2 and "action=migrate" in proc.stdout
proc = cli("--runtime", empty, *base)
assert proc.returncode == 2 and "action=no-agent-dbs ok=false" in proc.stdout
proc = cli("--runtime", empty, *base, "--allow-empty")
assert proc.returncode == 0 and "action=no-agent-dbs ok=true" in proc.stdout
proc = cli("--runtime", empty_bad_stamp, *base, "--allow-empty")
assert proc.returncode == 2 and "action=recheck-stamp ok=false" in proc.stdout
proc = cli("--runtime", broken, *base)
assert proc.returncode == 3 and proc.stdout == "" and "Traceback" not in proc.stderr
proc = cli("--runtime", hot_journal_rt, *base)
assert proc.returncode == 3 and proc.stdout == "" and "Traceback" not in proc.stderr
proc = cli("--runtime", sym_agent_id_rt, *base)
assert proc.returncode == 3 and proc.stdout == "" and "Traceback" not in proc.stderr
proc = cli("--runtime", valid_rt, *base, "--stamp", ext_mid_stamp)
assert proc.returncode == 3 and proc.stdout == "" and "Traceback" not in proc.stderr
for rt, snap in snaps.items():
    assert snapshot(rt) == snap, "CLI changed the runtime"

with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
    assert sv.main(["--runtime", good, *base]) == 0
    assert sv.main(["--runtime", wal_committed_rt, *base]) == 0
    assert sv.main(["--runtime", stale, *base]) == 2
    assert sv.main(["--runtime", hot_journal_rt, *base]) == 3

# 16. No leftover sidecars or bytecode.
assert sorted(os.listdir(module_dir)) == ["stamp_verify.py"], sorted(os.listdir(module_dir))
leftovers = [os.path.join(b, f) for b, _d, fs in os.walk(work) for f in fs
             if f.endswith(("-shm", ".tmp", ".bak")) and os.sep + "rt" in b]
assert not leftovers, leftovers

print(f"stamp verifier: {cases} cases passed")
PY

pass
