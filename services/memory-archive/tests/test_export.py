import hashlib
import json

from conftest import HOUR, NOW, dm_thread, public_thread
from memory_archive.exporter import run_export


def read_jsonl(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


def test_thread_with_replies_becomes_expected_jsonl(tmp_path):
    repo = public_thread()
    summary = run_export(repo, str(tmp_path), now_ms=NOW, runid="R1")
    assert summary["exported"] == 1 and summary["dropped"] == 0

    thread_file = tmp_path / "R1" / "town-square" / "root1.jsonl"
    lines = read_jsonl(thread_file)
    header = lines[0]
    assert header["type"] == "session" and header["version"] == 3
    assert header["rootId"] == "root1"
    assert header["channel"] == "town-square"
    assert header["channelType"] == "O"
    assert header["team"] == "core"
    assert header["permalink"] == "/core/pl/root1"
    assert header["firstAt"].startswith("20") and header["firstAt"].endswith("Z")
    assert header["lastAt"] > header["firstAt"]

    messages = lines[1:]
    assert [m["author"] for m in messages] == [
        "Casey Roth",
        "Mara Voss",
        "hub-bot [bot]",
        "hub-bot [bot]",
    ]
    assert [m["message"]["role"] for m in messages] == [
        "user",
        "user",
        "assistant",
        "assistant",
    ]
    assert [m["message"]["content"] for m in messages] == [
        "shall we move the archive job to Sunday?",
        "yes, Sunday 04:00 UTC works",
        "noted, filing that",
        # attachments are name-only lines, emitted after their post
        "[attachment: schedule.ics]",
    ]

    manifest = read_jsonl(tmp_path / "R1" / "manifest.jsonl")
    assert len(manifest) == 1
    entry = manifest[0]
    assert entry["rootId"] == "root1"
    assert entry["channel"] == "town-square"
    assert entry["channelType"] == "O"
    assert entry["postCount"] == 3  # the deleted post is not in the file
    assert entry["deletedPostCount"] == 1  # but its count is recorded
    assert entry["hasFiles"] is True
    assert entry["file"] == "R1/town-square/root1.jsonl"
    assert entry["sha256"] == hashlib.sha256(thread_file.read_bytes()).hexdigest()

    state = json.loads((tmp_path / "state.json").read_text())
    assert state == {"last_create": NOW - 26 * HOUR, "last_root": "root1"}


def test_system_post_is_excluded(tmp_path):
    repo = public_thread()
    repo.add_post(
        "root1",
        "p9",
        NOW - 27 * HOUR,
        "system",
        message="added to channel",
        type="system_add_to_channel",
    )
    run_export(repo, str(tmp_path), now_ms=NOW, runid="R1")
    messages = read_jsonl(tmp_path / "R1" / "town-square" / "root1.jsonl")[1:]
    assert all(m["message"]["content"] != "added to channel" for m in messages)
    entry = read_jsonl(tmp_path / "R1" / "manifest.jsonl")[0]
    assert entry["postCount"] == 3  # the system post was never counted


def test_human_to_human_dm_is_excluded(tmp_path):
    repo = dm_thread("u1__u2", member_ids=["u1", "u2"])
    summary = run_export(repo, str(tmp_path), now_ms=NOW, runid="R1")
    assert summary["skippedScope"] == 1 and summary["exported"] == 0
    assert not (tmp_path / "R1" / "u1__u2" / "rootdm.jsonl").exists()
    # the mark still advances past the decided thread
    assert json.loads((tmp_path / "state.json").read_text())["last_root"] == "rootdm"


def test_dm_with_hub_admin_assistant_is_included(tmp_path):
    repo = dm_thread("u1__uagent", member_ids=["u1", "uagent"])
    repo.agent_ids = {"uagent"}  # users.Username = hub-admin-assistant -> Id uagent
    summary = run_export(repo, str(tmp_path), now_ms=NOW, runid="R1")
    assert summary["skippedScope"] == 0 and summary["exported"] == 1
    thread_file = tmp_path / "R1" / "u1__uagent" / "rootdm.jsonl"
    assert thread_file.exists()
    header = read_jsonl(thread_file)[0]
    assert header["channelType"] == "D" and header["channel"] == "u1__uagent"


def test_bot_membership_also_brings_a_group_channel_into_scope(tmp_path):
    repo = dm_thread("u1__u2__ubot", member_ids=["u1", "u2", "ubot"])
    repo.bot_ids = {"ubot"}
    summary = run_export(repo, str(tmp_path), now_ms=NOW, runid="R1")
    assert summary["exported"] == 1


def test_planted_token_drops_the_thread(tmp_path):
    fake_gitleaks = tmp_path / "bin" / "gitleaks"
    fake_gitleaks.parent.mkdir()
    fake_gitleaks.write_text(
        "#!/usr/bin/env python3\n"
        "import json, os, sys\n"
        "args = sys.argv[1:]\n"
        "source = report = None\n"
        "i = 0\n"
        "while i < len(args):\n"
        "    if args[i] == 'dir':\n"
        "        source = args[i + 1]\n"
        "    if args[i] == '--report-path':\n"
        "        report = args[i + 1]\n"
        "    i += 1\n"
        "findings = []\n"
        "for root, _dirs, names in os.walk(source):\n"
        "    for name in names:\n"
        "        path = os.path.join(root, name)\n"
        "        try:\n"
        "            text = open(path, encoding='utf-8').read()\n"
        "        except OSError:\n"
        "            continue\n"
        "        if 'xai-' in text:\n"
        "            findings.append({'File': os.path.relpath(path, source), 'RuleID': 'xai-api-key'})\n"
        "open(report, 'w').write(json.dumps(findings))\n"
    )
    fake_gitleaks.chmod(0o755)

    # xai-key shaped, assembled at runtime so this fixture's source does not
    # itself match the repository's xai rule; redact.py has no xai pattern, so
    # it survives the tree pass and the scan finds it.
    planted = "xai-" + "a1b2c3d4e5" * 4
    repo = public_thread()
    repo.add_post(
        "root1",
        "p5",
        NOW - 25 * HOUR,
        "Mara Voss",
        message=f"the customer pasted this in: {planted}",
    )
    summary = run_export(
        repo, str(tmp_path), now_ms=NOW, runid="R1", gitleaks_bin=str(fake_gitleaks)
    )
    assert summary["dropped"] == 1 and summary["exported"] == 0

    assert not (tmp_path / "R1" / "town-square" / "root1.jsonl").exists()
    drops = read_jsonl(tmp_path / "drops.jsonl")
    assert drops == [
        {"rootId": "root1", "channel": "town-square", "rule": "xai-api-key"}
    ]
    assert read_jsonl(tmp_path / "R1" / "manifest.jsonl") == []
    # the secret never reaches any output file
    for path in tmp_path.rglob("*"):
        if path.is_file():
            assert planted not in path.read_text(encoding="utf-8", errors="ignore")
    # and the mark advances, so the dropped thread is not retried
    assert json.loads((tmp_path / "state.json").read_text())["last_root"] == "root1"


def test_second_run_with_state_exports_nothing(tmp_path):
    repo = public_thread()
    first = run_export(repo, str(tmp_path), now_ms=NOW, runid="R1")
    assert first["exported"] == 1
    second = run_export(repo, str(tmp_path), now_ms=NOW, runid="R2")
    assert second["selected"] == 0 and second["exported"] == 0
    assert not (tmp_path / "R2").exists()
    assert json.loads((tmp_path / "state.json").read_text()) == {
        "last_create": NOW - 26 * HOUR,
        "last_root": "root1",
    }
    assert len(read_jsonl(tmp_path / "R1" / "manifest.jsonl")) == 1


def test_dry_run_writes_nothing(tmp_path):
    repo = public_thread()
    summary = run_export(repo, str(tmp_path), now_ms=NOW, runid="R1", dry_run=True)
    assert summary["dryRun"] is True and summary["exported"] == 1
    if tmp_path.exists():
        assert list(tmp_path.rglob("*")) == []


def test_fresh_thread_is_not_eligible_yet(tmp_path):
    repo = public_thread()
    repo.add_thread(
        "root2",
        "ch1",
        "town-square",
        "O",
        first_create=NOW - HOUR,
        last_create=NOW - HOUR,
    )
    repo.add_post("root2", "q1", NOW - HOUR, "Casey Roth", message="still active")
    summary = run_export(repo, str(tmp_path), now_ms=NOW, runid="R1")
    assert summary["selected"] == 1  # only the 26 h old thread
    assert not (tmp_path / "R1" / "town-square" / "root2.jsonl").exists()


def test_max_threads_bounds_the_run(tmp_path):
    repo = public_thread()  # last activity NOW - 26h
    repo.add_thread(
        "root2",
        "ch1",
        "town-square",
        "O",
        first_create=NOW - 40 * HOUR,
        last_create=NOW - 38 * HOUR,
    )
    repo.add_thread(
        "root3",
        "ch1",
        "town-square",
        "O",
        first_create=NOW - 50 * HOUR,
        last_create=NOW - 48 * HOUR,
    )
    for root in ("root2", "root3"):
        repo.add_post(root, "p1", NOW - 50 * HOUR, "Casey Roth", message="x")
    summary = run_export(repo, str(tmp_path), now_ms=NOW, runid="R1", max_threads=2)
    assert (
        summary["selected"] == 2
    )  # oldest first: root3 (-48h), root2 (-38h); root1 waits
    # manifest entries are sorted by file path
    exported = [e["rootId"] for e in read_jsonl(tmp_path / "R1" / "manifest.jsonl")]
    assert sorted(exported) == ["root2", "root3"]
    # and the third thread is picked up by the next run
    state = json.loads((tmp_path / "state.json").read_text())
    assert state["last_root"] == "root2"  # the last row of the bounded batch
    followup = run_export(repo, str(tmp_path), now_ms=NOW, runid="R2")
    assert followup["exported"] == 1
    assert read_jsonl(tmp_path / "R2" / "manifest.jsonl")[0]["rootId"] == "root1"


def test_missing_scanner_fails_the_run_instead_of_skipping_it(tmp_path, monkeypatch):
    import pytest
    from memory_archive import scan

    monkeypatch.delenv("MEMORY_ARCHIVE_GITLEAKS_BIN", raising=False)
    monkeypatch.setattr(scan.shutil, "which", lambda name: None)
    repo = public_thread()
    with pytest.raises(RuntimeError):
        run_export(repo, str(tmp_path), now_ms=NOW, runid="R1")
    # the staged run was discarded and the mark was not advanced
    assert not (tmp_path / "R1").exists()
    assert not (tmp_path / "state.json").exists()


def test_safe_component_never_leaves_the_prefix(tmp_path):
    from memory_archive.exporter import safe_component

    # separators become underscores; only the exact names "." and ".." traverse,
    # and those are mangled too
    assert safe_component("../../etc/passwd") == ".._.._etc_passwd"
    assert safe_component("..") == "_.."
    assert safe_component(".") == "_."
    assert safe_component("") == "_"
    assert safe_component("town-square") == "town-square"
