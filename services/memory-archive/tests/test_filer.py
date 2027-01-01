"""The filing pass (MP19.2): fake palace, local and fake-gs staging.

The fake hub answers `mempalace_search` with a drawer that names the rootId
through its source file — the shape a real drawer carries (the P0 spike note:
"search returned the fact with the source file"). The fake mine records the
directories it was asked to mine; the integration test
(tests/test_filer_palace.py) runs the real path when the mempalace CLI is on
PATH.
"""

import hashlib
import json
import os
import shutil
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from conftest import HOUR, NOW, public_thread
from memory_archive.exporter import run_export
from memory_archive.filer import (
    _pass_due,
    cron_matches,
    minute_key,
    parse_cron,
    run_filing,
)
from memory_archive.storage import GcsOutput, LocalOutput, open_output

STABLE = 900


class FakeMine:
    def __init__(self, wing="hub-chat", agent="hub-chat-archive"):
        self.wing = wing
        self.agent = agent
        self.mined = []

    def mine(self, directory):
        self.mined.append(Path(directory))


class FakeHub:
    """Search answers for rootIds in `filed`; each hit names the rootId through
    its source_file, as a real drawer does."""

    def __init__(self, filed=()):
        self.filed = set(filed)
        self.calls = []

    def search(self, query, wing, limit=10):
        self.calls.append((query, wing))
        if query in self.filed:
            return [
                {
                    "drawer_id": "d-" + query,
                    "wing": wing,
                    "source_file": f"R1/channel/{query}.jsonl",
                    "text": "a filed thread",
                }
            ]
        return []


def _staged_run(root="staging", runid="R1", age_s=3600):
    """A public_thread export on disk, its manifest `age_s` seconds old."""
    staging = Path(root)
    if staging.exists():
        raise RuntimeError("staging root must be fresh")
    run_export(public_thread(), str(staging), now_ms=NOW, runid=runid)
    manifest = staging / runid / "manifest.jsonl"
    old = time.time() - age_s
    os.utime(manifest, (old, old))
    return staging


def test_files_a_run_and_verifies_every_row(tmp_path):
    staging = _staged_run(str(tmp_path / "staging"))
    out = open_output(str(staging))
    rows = out.read_manifest("R1")
    assert rows and rows[0]["rootId"] == "root1"
    assert "verified" not in rows[0]

    work = tmp_path / "work"
    work.mkdir()
    mine, hub = FakeMine(), FakeHub(filed={"root1"})
    summary = run_filing(out, hub, mine, str(work), stable_seconds=STABLE)

    assert summary["filed"] == 1 and len(summary["runs"]) == 1
    record = summary["runs"][0]
    assert record["complete"] is True
    assert record["rows"] == 1 and record["verified"] == 1
    assert record["wing"] == "hub-chat" and record["agent"] == "hub-chat-archive"
    assert record["attempts"] == 1
    assert out.read_filed() == [record]
    # One mine per channel directory, never the run dir (manifest.jsonl is not
    # a session file) and never --direct (FakeMine stands in for the forward).
    assert [p.name for p in mine.mined] == ["town-square"]
    assert all(p.parent.name == "R1" for p in mine.mined)
    # The run is gone from staging once every row is verified.
    assert not (staging / "R1").exists()
    assert (staging / "state.json").exists()  # the exporter's mark stays


def test_unverified_rows_keep_the_run_and_are_retried(tmp_path):
    staging = _staged_run(str(tmp_path / "staging"))
    out = open_output(str(staging))
    work = tmp_path / "work"
    work.mkdir()
    hub = FakeHub()  # nothing filed yet

    first = run_filing(out, hub, FakeMine(), str(work), stable_seconds=STABLE)
    assert first["filed"] == 0
    record = first["runs"][0]
    assert record["complete"] is False and record["unverified"] == ["root1"]
    rows = out.read_manifest("R1")
    assert rows[0]["verified"] is False and rows[0]["filedAt"]
    assert (staging / "R1").exists(), "an unverified run stays staged"

    # The palace has the drawer by the next pass: the row is re-verified, the
    # run is completed and deleted. mine is idempotent, so the re-mine is safe.
    # The manifest the first pass rewrote counts as fresh again, so age it back:
    # a partial run is retried a stable window after its last pass.
    hub.filed.add("root1")
    old = time.time() - 3600
    os.utime(staging / "R1" / "manifest.jsonl", (old, old))
    second = run_filing(out, hub, FakeMine(), str(work), stable_seconds=STABLE)
    assert second["filed"] == 1
    assert second["runs"][0]["attempts"] == 2
    assert not (staging / "R1").exists()
    assert [r["complete"] for r in out.read_filed()] == [False, True]


def test_a_run_not_yet_stable_is_left_alone(tmp_path):
    staging = _staged_run(str(tmp_path / "staging"), age_s=10)
    out = open_output(str(staging))
    summary = run_filing(
        out,
        FakeHub(filed={"root1"}),
        FakeMine(),
        str(tmp_path / "work"),
        stable_seconds=STABLE,
    )
    assert summary == {"runs": [], "filed": 0}
    assert (staging / "R1" / "manifest.jsonl").exists()


def test_a_run_without_a_manifest_is_skipped(tmp_path):
    staging = _staged_run(str(tmp_path / "staging"))
    (staging / "R1" / "manifest.jsonl").unlink()  # a partial upload
    out = open_output(str(staging))
    assert out.list_runs() == []
    summary = run_filing(
        out,
        FakeHub(filed={"root1"}),
        FakeMine(),
        str(tmp_path / "work"),
        stable_seconds=STABLE,
    )
    assert summary == {"runs": [], "filed": 0}


def test_failed_runs_stop_after_three_attempts(tmp_path):
    staging = _staged_run(str(tmp_path / "staging"))
    out = open_output(str(staging))

    class BrokenMine(FakeMine):
        def mine(self, directory):
            raise RuntimeError("palace hub unreachable")

    for _ in range(4):
        run_filing(
            out, FakeHub(), BrokenMine(), str(tmp_path / "work"), stable_seconds=STABLE
        )
    records = out.read_filed()
    assert len(records) == 3, "the fourth pass leaves the run alone"
    assert all("palace hub unreachable" in r["error"] for r in records)
    assert (staging / "R1").exists()


def test_a_complete_run_is_never_refiled(tmp_path):
    staging = _staged_run(str(tmp_path / "staging"))
    out = open_output(str(staging))
    mine = FakeMine()
    run_filing(
        out,
        FakeHub(filed={"root1"}),
        mine,
        str(tmp_path / "work"),
        stable_seconds=STABLE,
    )
    assert len(mine.mined) == 1
    # A second pass finds nothing: the run directory was deleted.
    again = run_filing(
        out,
        FakeHub(filed={"root1"}),
        mine,
        str(tmp_path / "work"),
        stable_seconds=STABLE,
    )
    assert again == {"runs": [], "filed": 0} and len(mine.mined) == 1


# ---- the schedule ----


def test_parse_cron_and_matches():
    sched = parse_cron("30 5 * * *")
    assert cron_matches(sched, datetime(2026, 11, 15, 5, 30, tzinfo=UTC))
    assert not cron_matches(sched, datetime(2026, 11, 15, 5, 31, tzinfo=UTC))
    sunday = parse_cron("0 4 * * 0")
    assert cron_matches(sunday, datetime(2026, 11, 15, 4, 0, tzinfo=UTC))
    assert cron_matches(
        parse_cron("0 4 * * 7"), datetime(2026, 11, 15, 4, 0, tzinfo=UTC)
    )
    assert not cron_matches(
        parse_cron("0 4 * * 1"), datetime(2026, 11, 15, 4, 0, tzinfo=UTC)
    )
    for bad in ("30 5 * *", "* * * * * *", "61 * * * *", "* 24 * * *", "a * * * *"):
        try:
            parse_cron(bad)
        except ValueError:
            pass
        else:
            raise AssertionError(f"parse_cron accepted {bad!r}")


def test_pass_due_schedule_and_backfill_catchup(tmp_path):
    staging = _staged_run(str(tmp_path / "staging"), age_s=3600)
    out = open_output(str(staging))
    sched = parse_cron("30 5 * * *")

    # With a ready staged run, a pass is due at any minute (backfill catch-up).
    off = datetime(2026, 11, 15, 5, 29, tzinfo=UTC)
    old = off.timestamp() - 3600
    os.utime(staging / "R1" / "manifest.jsonl", (old, old))
    due, key = _pass_due(out, sched, None, off.timestamp() * 1000, STABLE)
    assert due is True and key == "2026-11-15T05:29"

    # Nothing staged: only the scheduled minute wakes the filer, once.
    shutil.rmtree(staging / "R1")
    due, _ = _pass_due(out, sched, None, off.timestamp() * 1000, STABLE)
    assert due is False, "05:29 UTC is off schedule"
    at = datetime(2026, 11, 15, 5, 30, tzinfo=UTC)
    due, key = _pass_due(out, sched, None, at.timestamp() * 1000, STABLE)
    assert due is True and key == minute_key(at)
    due, _ = _pass_due(out, sched, key, at.timestamp() * 1000, STABLE)
    assert due is False, "one pass per matching minute"
    later = datetime(2026, 11, 15, 6, 0, tzinfo=UTC)
    due, _ = _pass_due(out, sched, "2026-11-15T05:30", later.timestamp() * 1000, STABLE)
    assert due is False

    # A fresh export run appears: the next poll files it, off schedule. The
    # mark R1 left picks a new thread (root1 itself is past the mark now).
    repo = public_thread()
    repo.add_thread(
        "root2",
        "ch2",
        "town-square",
        "O",
        first_create=NOW - 30 * HOUR,
        last_create=NOW - 25 * HOUR,
        team_name="core",
    )
    repo.add_post(
        "root2", "q1", NOW - 25 * HOUR, "Mara Voss", message="a second thread"
    )
    run_export(repo, str(staging), now_ms=NOW, runid="R2")
    old = later.timestamp() - 3600
    os.utime(staging / "R2" / "manifest.jsonl", (old, old))
    due, _ = _pass_due(out, sched, "2026-11-15T05:30", later.timestamp() * 1000, STABLE)
    assert due is True
    # A run that is not stable yet does not wake the filer.
    os.utime(staging / "R2" / "manifest.jsonl", (later.timestamp(), later.timestamp()))
    due, _ = _pass_due(out, sched, "2026-11-15T05:30", later.timestamp() * 1000, STABLE)
    assert due is False


def test_minute_key_is_utc():
    assert minute_key(datetime(2026, 11, 15, 23, 59, tzinfo=UTC)) == "2026-11-15T23:59"


# ---- the gs:// staging path, over a fake Cloud Storage ----


class FakeStore:
    """The google.cloud.storage surface the filer and the exporter use."""

    def __init__(self):
        self.objects = {}  # key -> {"text", "updated"}

    def _touch(self, key, text):
        self.objects[key] = {"text": text, "updated": datetime.now(UTC)}

    def client(self):
        store = self

        class FakeClient:
            def bucket(self, name):
                return FakeBucket(store)

        return FakeClient()


class FakeBucket:
    def __init__(self, store):
        self.store = store

    def blob(self, key):
        return FakeBlob(self.store, key)

    def list_blobs(self, prefix="", delimiter=None):
        return FakeBlobIterator(self.store, prefix, delimiter)


class FakeBlob:
    def __init__(self, store, key):
        self.store = store
        self.key = key

    def exists(self):
        return self.key in self.store.objects

    def download_as_text(self):
        if self.key not in self.store.objects:
            raise KeyError(self.key)
        return self.store.objects[self.key]["text"]

    def upload_from_string(self, text):
        self.store._touch(self.key, text)

    def upload_from_filename(self, path):
        self.store._touch(self.key, Path(path).read_text(encoding="utf-8"))

    def download_to_filename(self, path):
        Path(path).write_text(self.download_as_text(), encoding="utf-8")

    @property
    def updated(self):
        entry = self.store.objects.get(self.key)
        return entry["updated"] if entry else None

    def delete(self):
        self.store.objects.pop(self.key, None)


class FakeBlobIterator:
    def __init__(self, store, prefix, delimiter):
        self.store = store
        self.prefix = prefix
        self.delimiter = delimiter
        self.prefixes = set()
        if delimiter:
            for key in store.objects:
                if key.startswith(prefix) and delimiter in key[len(prefix) :]:
                    token = key[len(prefix) :].split(delimiter, 1)[0]
                    self.prefixes.add(prefix + token + delimiter)

    def __iter__(self):
        for key in sorted(self.store.objects):
            rest = key[len(self.prefix) :] if key.startswith(self.prefix) else None
            if rest is None:
                continue
            if self.delimiter and self.delimiter in rest:
                continue
            yield FakeBlob(self.store, key)


def test_files_a_gs_staged_run(tmp_path, monkeypatch):
    store = FakeStore()
    monkeypatch.setattr(GcsOutput, "_client", lambda self: store.client())

    spec = "gs://example-project-b-hub-backups/chat-archive-staging/hub"
    run_export(public_thread(), spec, now_ms=NOW, runid="R1")
    out = open_output(spec)
    assert out.list_runs() == ["R1"]
    assert set(store.objects) == {
        "chat-archive-staging/hub/state.json",
        "chat-archive-staging/hub/R1/manifest.jsonl",
        "chat-archive-staging/hub/R1/town-square/root1.jsonl",
    }

    # The manifest is stable (its fake mtime is "now"): fake an older one.
    entry = store.objects["chat-archive-staging/hub/R1/manifest.jsonl"]
    entry["updated"] = datetime.now(UTC) - timedelta(seconds=3600)

    work = tmp_path / "work"
    work.mkdir()
    mine, hub = FakeMine(), FakeHub(filed={"root1"})
    summary = run_filing(out, hub, mine, str(work), stable_seconds=STABLE)

    assert summary["filed"] == 1
    assert [p.name for p in mine.mined] == ["town-square"]
    assert mine.mined[0].parent.parent == work, "gs:// runs are mined from the work dir"
    record = out.read_filed()[0]
    assert record["complete"] and record["verified"] == 1
    # The run prefix is deleted; filed.jsonl and the exporter's state remain.
    assert not [k for k in store.objects if "/R1/" in k]
    assert "chat-archive-staging/hub/filed.jsonl" in store.objects
    assert "chat-archive-staging/hub/state.json" in store.objects
    # The materialized copy is cleaned up with the run.
    assert not (work / "R1").exists()


def test_gs_run_missing_a_file_records_the_error(tmp_path, monkeypatch):
    store = FakeStore()
    monkeypatch.setattr(GcsOutput, "_client", lambda self: store.client())
    spec = "gs://b/chat-archive-staging/hub"
    run_export(public_thread(), spec, now_ms=NOW, runid="R1")
    store.objects.pop("chat-archive-staging/hub/R1/town-square/root1.jsonl")
    entry = store.objects["chat-archive-staging/hub/R1/manifest.jsonl"]
    entry["updated"] = datetime.now(UTC) - timedelta(seconds=3600)

    out = open_output(spec)
    summary = run_filing(
        out,
        FakeHub(filed={"root1"}),
        FakeMine(),
        str(tmp_path / "work"),
        stable_seconds=STABLE,
    )
    record = summary["runs"][0]
    assert record["complete"] is False and "missing" in record["error"]
    assert "chat-archive-staging/hub/R1/manifest.jsonl" in store.objects


# ---- local helpers used by the tests above ----


def test_local_output_filer_surface(tmp_path):
    staging = _staged_run(str(tmp_path / "staging"))
    out = LocalOutput(str(staging))
    assert out.list_runs() == ["R1"]
    assert out.run_age_seconds("R1", time.time()) >= 3600
    assert out.run_age_seconds("nope", time.time()) is None
    out.append_filed({"run": "R1", "complete": False})
    out.append_filed({"run": "R1", "complete": True})
    assert [r["complete"] for r in out.read_filed()] == [False, True]
    rows = out.read_manifest("R1")
    out.write_manifest("R1", rows)
    run_dir = out.materialize("R1", rows, tmp_path / "work")
    assert run_dir == staging / "R1"
    out.delete_run("R1")
    assert not (staging / "R1").exists()


def _rewrite_manifest(staging, rows, runid="R1"):
    path = Path(staging) / runid / "manifest.jsonl"
    path.write_text(
        "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows),
        encoding="utf-8",
    )
    old = time.time() - 3600
    os.utime(path, (old, old))


def test_manifest_absolute_file_entry_is_rejected(tmp_path):
    staging = _staged_run(str(tmp_path / "staging"))
    out = open_output(str(staging))
    rows = out.read_manifest("R1")
    rows[0]["file"] = "/etc/passwd"
    _rewrite_manifest(staging, rows)
    mine = FakeMine()
    summary = run_filing(
        out,
        FakeHub(filed={"root1"}),
        mine,
        str(tmp_path / "work"),
        stable_seconds=STABLE,
    )
    record = summary["runs"][0]
    assert record["complete"] is False
    assert "absolute" in record["error"]
    assert mine.mined == []
    assert (staging / "R1").exists()


def test_manifest_dotdot_file_entry_is_rejected(tmp_path):
    staging = _staged_run(str(tmp_path / "staging"))
    outside = tmp_path / "outside.jsonl"
    outside.write_text("secret\n", encoding="utf-8")
    out = open_output(str(staging))
    rows = out.read_manifest("R1")
    rows[0]["file"] = "R1/../../outside.jsonl"
    rows[0]["sha256"] = hashlib.sha256(outside.read_bytes()).hexdigest()
    _rewrite_manifest(staging, rows)
    mine = FakeMine()
    summary = run_filing(
        out,
        FakeHub(filed={"root1"}),
        mine,
        str(tmp_path / "work"),
        stable_seconds=STABLE,
    )
    record = summary["runs"][0]
    assert record["complete"] is False
    assert "outside" in record["error"]
    assert mine.mined == []
    assert outside.read_text(encoding="utf-8") == "secret\n"


def test_mine_only_reads_inside_the_run_directory(tmp_path):
    staging = _staged_run(str(tmp_path / "staging"))
    out = open_output(str(staging))
    work = tmp_path / "work"
    work.mkdir()
    mine = FakeMine()
    run_filing(
        out,
        FakeHub(filed={"root1"}),
        mine,
        str(work),
        stable_seconds=STABLE,
    )
    run_dir = (staging / "R1").resolve()
    assert mine.mined
    for directory in mine.mined:
        resolved = Path(directory).resolve()
        assert resolved == run_dir or run_dir in resolved.parents


def test_sha256_mismatch_fails_the_run(tmp_path):
    staging = _staged_run(str(tmp_path / "staging"))
    thread = staging / "R1" / "town-square" / "root1.jsonl"
    thread.write_text(
        thread.read_text(encoding="utf-8") + "tampered\n", encoding="utf-8"
    )
    out = open_output(str(staging))
    mine = FakeMine()
    summary = run_filing(
        out,
        FakeHub(filed={"root1"}),
        mine,
        str(tmp_path / "work"),
        stable_seconds=STABLE,
    )
    record = summary["runs"][0]
    assert record["complete"] is False
    assert "sha256" in record["error"]
    assert mine.mined == []
    assert (staging / "R1").exists()


def test_gs_sha256_mismatch_fails_the_run(tmp_path, monkeypatch):
    store = FakeStore()
    monkeypatch.setattr(GcsOutput, "_client", lambda self: store.client())
    spec = "gs://b/chat-archive-staging/hub"
    run_export(public_thread(), spec, now_ms=NOW, runid="R1")
    key = "chat-archive-staging/hub/R1/town-square/root1.jsonl"
    store.objects[key]["text"] = store.objects[key]["text"] + "tampered\n"
    entry = store.objects["chat-archive-staging/hub/R1/manifest.jsonl"]
    entry["updated"] = datetime.now(UTC) - timedelta(seconds=3600)
    out = open_output(spec)
    mine = FakeMine()
    summary = run_filing(
        out,
        FakeHub(filed={"root1"}),
        mine,
        str(tmp_path / "work"),
        stable_seconds=STABLE,
    )
    record = summary["runs"][0]
    assert record["complete"] is False
    assert "sha256" in record["error"]
    assert mine.mined == []


@pytest.mark.parametrize("runid", ["..", "../outside", "a/b", "a\\b", ".", ""])
def test_local_delete_run_rejects_escaping_ids(tmp_path, runid):
    staging = tmp_path / "staging"
    staging.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    marker = outside / "keep.txt"
    marker.write_text("keep", encoding="utf-8")
    (staging / "R1").mkdir()
    out = LocalOutput(str(staging))
    with pytest.raises(ValueError):
        out.delete_run(runid)
    assert marker.read_text(encoding="utf-8") == "keep"
    assert (staging / "R1").is_dir()


def test_local_delete_run_refuses_a_symlink(tmp_path):
    staging = tmp_path / "staging"
    staging.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    marker = outside / "keep.txt"
    marker.write_text("keep", encoding="utf-8")
    (staging / "R1").symlink_to(outside)
    out = LocalOutput(str(staging))
    with pytest.raises(ValueError, match="symlink"):
        out.delete_run("R1")
    assert marker.read_text(encoding="utf-8") == "keep"
    assert (staging / "R1").is_symlink()
    assert outside.is_dir()
