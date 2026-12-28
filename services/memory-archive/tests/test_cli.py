import json

from memory_archive import exporter
from memory_archive.cli import main


def test_missing_dsn_env_fails_without_leaking(monkeypatch, capsys):
    monkeypatch.delenv("MM_DSN", raising=False)
    assert main(["hub-chat", "export", "--out", "/tmp/nope"]) == 2
    err = capsys.readouterr().err
    assert "MM_DSN" in err
    assert "postgres://" not in err


def test_file_without_staging_or_hub_env_fails_cleanly(monkeypatch, capsys):
    monkeypatch.delenv("HUB_CHAT_ARCHIVE_STAGING", raising=False)
    assert main(["hub-chat", "file", "--once"]) == 2
    assert "HUB_CHAT_ARCHIVE_STAGING" in capsys.readouterr().err

    monkeypatch.setenv("HUB_CHAT_ARCHIVE_STAGING", "/tmp/staging")
    monkeypatch.setenv("HOME", "/tmp/home")
    monkeypatch.delenv("MEMPALACE_HUB_URL", raising=False)
    monkeypatch.delenv("MEMPALACE_HUB_TOKEN", raising=False)
    assert main(["hub-chat", "file", "--once"]) == 2
    err = capsys.readouterr().err
    assert "MEMPALACE_HUB_URL" in err and "MEMPALACE_HUB_TOKEN" in err
    assert "postgres://" not in err


def test_file_once_prints_the_pass_summary(monkeypatch, capsys, tmp_path):
    monkeypatch.setenv("HUB_CHAT_ARCHIVE_STAGING", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path / "palace-home"))
    monkeypatch.setenv("MEMPALACE_HUB_URL", "http://127.0.0.1:8097/mcp")
    monkeypatch.setenv("MEMPALACE_HUB_TOKEN", "not-a-real-bearer")
    seen = {}

    def fake_run_filing(out, hub, mine, work_dir, stable_seconds=None, **kw):
        seen["mine"] = mine
        return {"runs": [], "filed": 0}

    monkeypatch.setattr("memory_archive.cli.run_filing", fake_run_filing)
    rc = main(["hub-chat", "file", "--once"])
    assert rc == 0
    assert json.loads(capsys.readouterr().out) == {"runs": [], "filed": 0}
    # The mine command never carries --direct (the filer forwards to the
    # palace's single writer) and the bearer never appears on a command line.
    command = seen["mine"].command(str(tmp_path / "run"))
    assert command[-6:] == [
        "--mode",
        "convos",
        "--wing",
        "hub-chat",
        "--agent",
        "hub-chat-archive",
    ]
    assert "--direct" not in command
    assert "not-a-real-bearer" not in command


def test_hub_notes_missing_env_names_the_var_and_not_the_value(monkeypatch, capsys):
    monkeypatch.delenv("HUB_NOTES_CONTROL_URL", raising=False)
    monkeypatch.delenv("AXLE_CONTROL_API_URL", raising=False)
    monkeypatch.setenv("HUB_NOTES_TOKEN", "distinctive-token-value")
    assert main(["hub-notes", "file", "--once"]) == 2
    err = capsys.readouterr().err
    assert "HUB_NOTES_TOKEN" in err
    assert "distinctive-token-value" not in err

    monkeypatch.setenv("HUB_NOTES_CONTROL_URL", "http://control.example.test")
    monkeypatch.setenv("MEMPALACE_HUB_TOKEN", "distinctive-palace-token")
    monkeypatch.delenv("MEMPALACE_HUB_URL", raising=False)
    assert main(["hub-notes", "file", "--once"]) == 2
    err = capsys.readouterr().err
    assert "MEMPALACE_HUB_URL" in err
    assert "distinctive-token-value" not in err
    assert "distinctive-palace-token" not in err


def test_hub_notes_once_prints_counts_not_secrets(monkeypatch, capsys):
    monkeypatch.setenv("HUB_NOTES_CONTROL_URL", "http://control.example.test")
    monkeypatch.setenv("HUB_NOTES_TOKEN", "distinctive-token-value")
    monkeypatch.setenv("MEMPALACE_HUB_URL", "http://127.0.0.1:9/mcp")
    monkeypatch.setenv("MEMPALACE_HUB_TOKEN", "distinctive-palace-token")
    seen = {}

    def fake_pass(api, palace, wing=None, agent=None):
        seen["wing"] = wing
        seen["agent"] = agent
        seen["token"] = api.token
        return {
            "listed": 0,
            "filed": 0,
            "dropped": 0,
            "skipped": 0,
            "left_queued": 0,
            "errors": 0,
            "filed_ids": [],
            "dropped_ids": [],
            "left_queued_ids": [],
            "drop_reasons": {},
        }

    monkeypatch.setattr("memory_archive.cli.run_notes_pass", fake_pass)
    assert main(["hub-notes", "file", "--once", "--wing", "hub-admin-assistant"]) == 0
    out = capsys.readouterr()
    assert json.loads(out.out)["listed"] == 0
    assert seen["wing"] == "hub-admin-assistant"
    assert seen["agent"] == "hub-admin-archive"
    assert seen["token"] == "distinctive-token-value"
    blob = out.out + out.err
    assert "distinctive-token-value" not in blob
    assert "distinctive-palace-token" not in blob


def test_export_prints_a_json_summary(monkeypatch, capsys, tmp_path):
    monkeypatch.setenv(
        "MM_DSN", "postgresql://db.example.test:5432/mattermost?sslmode=require"
    )

    opened = {}

    class FakeConn:
        autocommit = False

        def execute(self, sql):
            opened["set"] = sql

        def cursor(self):
            raise AssertionError("no query should run when no thread is selected")

        def close(self):
            opened["closed"] = True

    monkeypatch.setattr(
        "memory_archive.db._psycopg_connect", lambda dsn, options: FakeConn()
    )
    monkeypatch.setattr(
        exporter, "run_export", lambda repo, out, **kw: {"run": "x", "selected": 0}
    )

    rc = main(["hub-chat", "export", "--out", str(tmp_path)])
    assert rc == 0
    assert opened["closed"] is True
    summary = json.loads(capsys.readouterr().out)
    assert summary == {"run": "x", "selected": 0}
