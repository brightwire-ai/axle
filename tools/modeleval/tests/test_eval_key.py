"""Eval harness key resolution: environment variable preferred, --key still accepted."""

from __future__ import annotations

import pytest
from modeleval import router_fixtures, toolsafe
from modeleval.keys import KEY_ENV, resolve_api_key


def test_env_key_is_used_when_flag_omitted(monkeypatch):
    monkeypatch.setenv(KEY_ENV, "env-eval-key")
    assert resolve_api_key(None) == "env-eval-key"


def test_cli_key_still_works_and_warns(monkeypatch, capsys):
    monkeypatch.delenv(KEY_ENV, raising=False)
    assert resolve_api_key("cli-eval-key") == "cli-eval-key"
    err = capsys.readouterr().err
    assert "--key" in err
    assert KEY_ENV in err


def test_env_preferred_when_both_are_set(monkeypatch, capsys):
    monkeypatch.setenv(KEY_ENV, "env-eval-key")
    assert resolve_api_key("cli-eval-key") == "env-eval-key"
    err = capsys.readouterr().err
    assert "--key" in err


def test_missing_key_returns_none(monkeypatch):
    monkeypatch.delenv(KEY_ENV, raising=False)
    assert resolve_api_key(None) is None


def test_toolsafe_remote_mode_accepts_env_key(monkeypatch, tmp_path):
    monkeypatch.setenv(KEY_ENV, "env-eval-key")
    fixtures = tmp_path / "fx"
    fixtures.mkdir()
    (fixtures / "a.json").write_text(
        '{"id": "a", "request": {"messages": []}, "expects_tool": true}'
    )
    seen = {}

    def fake_remote(proxy, key):
        seen["proxy"] = proxy
        seen["key"] = key
        return lambda alias, body: {
            "choices": [
                {
                    "finish_reason": "tool_calls",
                    "message": {
                        "tool_calls": [
                            {"function": {"name": "read", "arguments": "{}"}}
                        ]
                    },
                }
            ],
            "usage": {"completion_tokens": 1},
        }

    monkeypatch.setattr(toolsafe, "remote_call", fake_remote)
    rc = toolsafe.main(
        [
            "--fixtures",
            str(fixtures),
            "--alias",
            "medium",
            "--proxy",
            "http://127.0.0.1:9",
            "--repeats",
            "1",
            "--out",
            str(tmp_path / "packets"),
        ]
    )
    assert rc == 0
    assert seen["key"] == "env-eval-key"


def test_router_remote_mode_requires_proxy_and_key(monkeypatch, tmp_path, fixtures_dir):
    monkeypatch.delenv(KEY_ENV, raising=False)
    cfg = tmp_path / "cfg.yaml"
    cfg.write_text("tiers: {SIMPLE: simple}\n")
    with pytest.raises(SystemExit):
        router_fixtures.main(
            [
                "--fixtures",
                str(fixtures_dir / "router" / "legacy-smoke.jsonl"),
                "--config",
                str(cfg),
                "--split",
                "smoke",
            ]
        )
