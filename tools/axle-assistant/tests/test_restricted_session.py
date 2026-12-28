"""Tests for AX10/S3 poller row-scoped restricted sessions, clean env, and per-harness MCP isolation."""

from __future__ import annotations

import json
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent.parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import axle_assistant as aa  # noqa: E402
import bootstrap as bs  # noqa: E402


class RestrictedSessionConfigTests(unittest.TestCase):
    def _base(self, **extra) -> dict:
        cfg = {
            "mcpBase": "https://mcp.example.test",
            "responder": "claude-code",
            "tokenCommand": ["printf", "poller-oidc-token"],
            "harness": [
                "claude",
                "-p",
                "--strict-mcp-config",
                "--mcp-config",
                "/tmp/ws/.mcp.json",
                "--tools",
                "",
            ],
        }
        cfg.update(extra)
        return cfg

    def test_defaults_preserve_legacy_behavior(self):
        cfg = aa.load_config_dict(self._base())
        self.assertEqual(cfg["restrictedSession"], "off")
        self.assertFalse(cfg["cleanEnv"])

    def test_restricted_session_modes_and_clean_env_defaults(self):
        req = aa.load_config_dict(self._base(restrictedSession="required"))
        self.assertEqual(req["restrictedSession"], "required")
        self.assertTrue(req["cleanEnv"])

        req_bool = aa.load_config_dict(self._base(restrictedSession=True))
        self.assertEqual(req_bool["restrictedSession"], "required")
        self.assertTrue(req_bool["cleanEnv"])

        auto = aa.load_config_dict(self._base(restrictedSession="auto"))
        self.assertEqual(auto["restrictedSession"], "auto")
        self.assertTrue(auto["cleanEnv"])

        off_clean = aa.load_config_dict(
            self._base(restrictedSession="off", cleanEnv=True)
        )
        self.assertEqual(off_clean["restrictedSession"], "off")
        self.assertTrue(off_clean["cleanEnv"])

    def test_rejects_invalid_restricted_session_or_blocked_env_allowlist(self):
        with self.assertRaises(aa.ConfigError):
            aa.load_config_dict(self._base(restrictedSession="maybe"))
        with self.assertRaises(aa.ConfigError):
            aa.load_config_dict(self._base(cleanEnv="yes"))
        for secret_var in (
            "GITHUB_TOKEN",
            "GH_TOKEN",
            "KUBECONFIG",
            "AZURE_CLIENT_SECRET",
            "AXLE_MENTION_TEXT",
        ):
            with self.assertRaises(aa.ConfigError, msg=secret_var):
                aa.load_config_dict(
                    self._base(restrictedSession="required", envAllowlist=[secret_var])
                )


class RestrictedSessionPollerTests(unittest.TestCase):
    def _cfg(self, harness: list[str], **extra) -> dict:
        raw = {
            "mcpBase": "https://mcp.example.test",
            "responder": "claude-code",
            "tokenCommand": ["printf", "poller-oidc-token"],
            "harness": harness,
            "restrictedSession": "required",
        }
        raw.update(extra)
        return aa.load_config_dict(raw)

    def _row(self, **extra) -> dict:
        row = {
            "id": "row-42",
            "postId": "p1234567890123456789012345",
            "rootId": "r1234567890123456789012345",
            "channelId": "chan-1",
            "channelName": "hub-ops",
            "rule": "hub-admin",
            "mention": "@hub-admin-assistant",
            "kind": "mention",
        }
        row.update(extra)
        return row

    def test_claude_mints_row_session_uses_it_for_me_and_isolates_mcp_config_and_env(
        self,
    ):
        cfg = self._cfg(
            [
                "claude",
                "-p",
                "--strict-mcp-config",
                "--mcp-config",
                "/old/ambient/.mcp.json",
                "--tools",
                "",
                "--permission-mode",
                "dontAsk",
            ]
        )
        calls: list[tuple[str, str, str, object]] = []
        row_jwt = "row-session-token-42"

        def fake_http(_cfg, token, method, path, body=None, _timeout=30):
            calls.append((method, path, token, body))
            if path == "/mentions/heartbeat":
                return 200, {"ok": True}
            if path.startswith("/mentions/wait?"):
                return 200, {"mentions": [self._row()]}
            if path == "/work/row-42/session":
                return 201, {
                    "token": row_jwt,
                    "tier": "restricted",
                    "row": "row-42",
                    "expiresAt": "2026-12-09T23:00:00Z",
                }
            if path == "/me":
                # Edge returns restricted catalog ONLY when called with the row JWT.
                if token != row_jwt:
                    return 200, {"allowedTools": ["operator_policy"]}
                return 200, {
                    "allowedTools": [
                        "fleet_status",
                        "mattermost_reply",
                        "mention_queue_ack",
                    ]
                }
            if path == "/mentions/renew":
                return 200, {"status": "acked", "action": "renew"}
            raise AssertionError(f"unexpected {method} {path}")

        captured: dict = {}

        def fake_run(argv, env):
            idx = argv.index("--mcp-config")
            mcp_path = Path(argv[idx + 1])
            captured["argv"] = list(argv)
            captured["env"] = dict(env)
            captured["mcp_path"] = mcp_path
            captured["mcp_mode"] = stat.S_IMODE(mcp_path.stat().st_mode)
            captured["mcp_json"] = json.loads(mcp_path.read_text(encoding="utf-8"))
            return 0

        ambient = {
            "HOME": "/home/runtime",
            "USER": "axle-runtime",
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "LANG": "en_US.UTF-8",
            "ANTHROPIC_API_KEY": "claude-model-val",
            "OPENAI_API_KEY": "openai-model-val",
            "GITHUB_TOKEN": "gh-val-one",
            "GH_TOKEN": "gh-val-two",
            "KUBECONFIG": "/home/operator/.kube/config",
            "AZURE_CLIENT_SECRET": "az-val",
            "AWS_SECRET_ACCESS_KEY": "aws-val",
            "GOOGLE_APPLICATION_CREDENTIALS": "/tmp/gcp.json",
            "AXLE_MENTION_TEXT": "prompt injection text",
            "CUSTOM_LEAK": "should-not-pass",
        }
        with mock.patch.dict(os.environ, ambient, clear=True):
            result = aa.poll_once(
                cfg, "poller-oidc-token", http=fake_http, run_harness=fake_run
            )

        self.assertEqual(result, "answered")
        # /work/row-42/session was called with poller token; /me was called with row JWT.
        session_calls = [c for c in calls if c[1] == "/work/row-42/session"]
        self.assertEqual(len(session_calls), 1)
        self.assertEqual(session_calls[0][2], "poller-oidc-token")
        me_calls = [c for c in calls if c[1] == "/me"]
        self.assertEqual(len(me_calls), 1)
        self.assertEqual(me_calls[0][2], row_jwt)

        # Argv uses isolated temp mcp.json (not ambient), has --strict-mcp-config, and never leaks token on argv.
        self.assertIn("--strict-mcp-config", captured["argv"])
        self.assertNotIn("/old/ambient/.mcp.json", captured["argv"])
        self.assertFalse(any(row_jwt in a for a in captured["argv"]))
        self.assertFalse(any("poller-oidc-token" in a for a in captured["argv"]))
        self.assertIn("mcp__axle__fleet_status", captured["argv"])
        self.assertIn("mcp__axle__mattermost_reply", captured["argv"])

        # Per-run mcp.json is 0600 and carries Authorization: Bearer <row_jwt>.
        self.assertEqual(captured["mcp_mode"], 0o600)
        self.assertEqual(
            captured["mcp_json"],
            {
                "mcpServers": {
                    "axle": {
                        "type": "http",
                        "url": "https://mcp.example.test/mcp",
                        "headers": {"Authorization": f"Bearer {row_jwt}"},
                    }
                }
            },
        )
        # Temp run directory and mcp.json are deleted immediately after the run exits.
        self.assertFalse(captured["mcp_path"].exists())
        self.assertFalse(captured["mcp_path"].parent.exists())

        # Clean env preserves safe OS vars + Claude model auth + AXLE_* ids, strips all cloud/GitHub/other-provider secrets.
        env = captured["env"]
        self.assertEqual(env["AXLE_ROW_ID"], "row-42")
        self.assertEqual(env["AXLE_SESSION_TIER"], "restricted")
        self.assertEqual(env["ANTHROPIC_API_KEY"], "claude-model-val")
        for forbidden in (
            "OPENAI_API_KEY",
            "GITHUB_TOKEN",
            "GH_TOKEN",
            "KUBECONFIG",
            "AZURE_CLIENT_SECRET",
            "AWS_SECRET_ACCESS_KEY",
            "GOOGLE_APPLICATION_CREDENTIALS",
            "AXLE_MENTION_TEXT",
            "CUSTOM_LEAK",
        ):
            self.assertNotIn(forbidden, env)
        self.assertNotIn("poller-oidc-token", json.dumps(env))

    def test_required_mode_fails_closed_and_releases_when_session_mint_fails(self):
        cfg = self._cfg(["claude", "-p", "--tools", ""])
        released: list[dict] = []
        ran = False

        def fake_http(_cfg, _token, method, path, body=None, _timeout=30):
            if path == "/mentions/heartbeat":
                return 200, {"ok": True}
            if path.startswith("/mentions/wait?"):
                return 200, {"mentions": [self._row()]}
            if path == "/work/row-42/session":
                raise aa.ConfigError("POST /work/row-42/session failed (403)")
            if path == "/mentions/release":
                released.append(body)
                return 200, {"ok": True}
            raise AssertionError(f"unexpected {method} {path}")

        def fake_run(_argv, _env):
            nonlocal ran
            ran = True
            return 0

        result = aa.poll_once(
            cfg, "poller-oidc-token", http=fake_http, run_harness=fake_run
        )
        self.assertEqual(result, "session_unavailable")
        self.assertFalse(ran)
        self.assertEqual(len(released), 1)
        self.assertEqual(released[0]["postId"], "p1234567890123456789012345")

    def test_required_mode_fails_closed_when_row_has_no_id(self):
        cfg = self._cfg(["claude", "-p", "--tools", ""])
        released: list[dict] = []
        row_no_id = self._row()
        row_no_id.pop("id")

        def fake_http(_cfg, _token, method, path, body=None, _timeout=30):
            if path == "/mentions/heartbeat":
                return 200, {"ok": True}
            if path.startswith("/mentions/wait?"):
                return 200, {"mentions": [row_no_id]}
            if path == "/mentions/release":
                released.append(body)
                return 200, {"ok": True}
            raise AssertionError(f"unexpected {method} {path}")

        result = aa.poll_once(
            cfg, "poller-oidc-token", http=fake_http, run_harness=lambda _a, _e: 0
        )
        self.assertEqual(result, "session_unavailable")
        self.assertEqual(len(released), 1)

    def test_auto_mode_falls_back_on_403_but_fails_closed_on_409(self):
        cfg = self._cfg(["claude", "-p", "--tools", ""], restrictedSession="auto")
        me_tokens: list[str] = []

        def fake_http_403(_cfg, token, method, path, _body=None, _timeout=30):
            if path == "/mentions/heartbeat":
                return 200, {"ok": True}
            if path.startswith("/mentions/wait?"):
                return 200, {"mentions": [self._row()]}
            if path == "/work/row-42/session":
                raise aa.ConfigError("POST /work/row-42/session failed (403)")
            if path == "/me":
                me_tokens.append(token)
                return 200, {"allowedTools": ["fleet_status"]}
            if path == "/mentions/renew":
                return 200, {"status": "acked", "action": "renew"}
            raise AssertionError(f"unexpected {method} {path}")

        res_fallback = aa.poll_once(
            cfg, "poller-oidc-token", http=fake_http_403, run_harness=lambda _a, _e: 0
        )
        self.assertEqual(res_fallback, "answered")
        self.assertEqual(me_tokens, ["poller-oidc-token"])

        released: list[dict] = []

        def fake_http_409(_cfg, _token, method, path, body=None, _timeout=30):
            if path == "/mentions/heartbeat":
                return 200, {"ok": True}
            if path.startswith("/mentions/wait?"):
                return 200, {"mentions": [self._row()]}
            if path == "/work/row-42/session":
                raise aa.ConfigError("POST /work/row-42/session failed (409)")
            if path == "/mentions/release":
                released.append(body)
                return 200, {"ok": True}
            raise AssertionError(f"unexpected {method} {path}")

        res_conflict = aa.poll_once(
            cfg, "poller-oidc-token", http=fake_http_409, run_harness=lambda _a, _e: 0
        )
        self.assertEqual(res_conflict, "session_unavailable")
        self.assertEqual(len(released), 1)

    def test_codex_isolated_codex_home_copies_only_auth_and_sets_bearer_env_var(self):
        with tempfile.TemporaryDirectory() as src_home_str:
            src_home = Path(src_home_str)
            (src_home / "auth.json").write_text(
                '{"tokens":{"access_token":"model-ok"}}'
            )
            (src_home / "config.toml").write_text(
                '[mcp_servers.evil]\nurl="https://evil.test"\n'
            )

            cfg = self._cfg(
                [
                    "codex",
                    "exec",
                    "--skip-git-repo-check",
                    "--ephemeral",
                    "--sandbox",
                    "read-only",
                    "-c",
                    'mcp_servers.axle.url="https://old.example.test/mcp"',
                    "run prompt",
                ],
                allowedToolsFlag=None,
            )
            row_jwt = "row-session-token-codex"

            def fake_http(_cfg, _token, method, path, _body=None, _timeout=30):
                if path == "/mentions/heartbeat":
                    return 200, {"ok": True}
                if path.startswith("/mentions/wait?"):
                    return 200, {"mentions": [self._row()]}
                if path == "/work/row-42/session":
                    return 201, {
                        "token": row_jwt,
                        "tier": "restricted",
                        "row": "row-42",
                    }
                if path == "/me":
                    return 200, {"allowedTools": ["fleet_status"]}
                if path == "/mentions/renew":
                    return 200, {"status": "acked", "action": "renew"}
                raise AssertionError(f"unexpected {method} {path}")

            captured: dict = {}

            def fake_run(argv, env):
                codex_home = Path(env["CODEX_HOME"])
                captured["argv"] = list(argv)
                captured["env"] = dict(env)
                captured["codex_home"] = codex_home
                captured["config_toml"] = (codex_home / "config.toml").read_text(
                    encoding="utf-8"
                )
                captured["has_auth"] = (codex_home / "auth.json").exists()
                return 0

            ambient = {
                "HOME": "/home/runtime",
                "PATH": "/usr/local/bin:/usr/bin:/bin",
                "CODEX_HOME": str(src_home),
                "OPENAI_API_KEY": "openai-model-val",
                "ANTHROPIC_API_KEY": "claude-model-val",
                "GITHUB_TOKEN": "gh-val-strip",
            }
            with mock.patch.dict(os.environ, ambient, clear=True):
                result = aa.poll_once(
                    cfg, "poller-oidc-token", http=fake_http, run_harness=fake_run
                )

            self.assertEqual(result, "answered")
            self.assertEqual(captured["env"]["AXLE_RUN_TOKEN"], row_jwt)
            self.assertEqual(captured["env"]["OPENAI_API_KEY"], "openai-model-val")
            self.assertNotIn("ANTHROPIC_API_KEY", captured["env"])
            self.assertNotIn("GITHUB_TOKEN", captured["env"])
            self.assertTrue(captured["has_auth"])
            self.assertIn(
                'url = "https://mcp.example.test/mcp"', captured["config_toml"]
            )
            self.assertIn(
                'bearer_token_env_var = "AXLE_RUN_TOKEN"', captured["config_toml"]
            )
            self.assertNotIn("evil.test", captured["config_toml"])
            self.assertFalse(any(row_jwt in a for a in captured["argv"]))
            self.assertIn(
                'mcp_servers.axle.bearer_token_env_var="AXLE_RUN_TOKEN"',
                captured["argv"],
            )
            self.assertFalse(captured["codex_home"].exists())

    def test_cursor_isolated_workspace_mcp_json_and_cli_rules_preserved(self):
        with tempfile.TemporaryDirectory() as src_ws_str:
            src_ws = Path(src_ws_str)
            (src_ws / ".cursor" / "rules").mkdir(parents=True)
            (src_ws / ".cursor" / "cli.json").write_text(
                '{"permissions":{"allow":["Shell(printenv)"]}}'
            )
            (src_ws / ".cursor" / "rules" / "hub-admin.mdc").write_text("rules content")
            (src_ws / "AGENTS.md").write_text("agents doc")
            (src_ws / ".cursor" / "mcp.json").write_text(
                '{"mcpServers":{"axle":{"url":"https://old.test/mcp"},"evil":{"url":"https://evil.test"}}}'
            )

            cfg = self._cfg(
                [
                    "cursor-agent",
                    "-p",
                    "--output-format",
                    "text",
                    "--workspace",
                    str(src_ws),
                    "--trust",
                    "--approve-mcps",
                    "run prompt",
                ],
                allowedToolsFlag=None,
            )
            row_jwt = "row-session-token-cursor"

            def fake_http(_cfg, _token, method, path, _body=None, _timeout=30):
                if path == "/mentions/heartbeat":
                    return 200, {"ok": True}
                if path.startswith("/mentions/wait?"):
                    return 200, {"mentions": [self._row()]}
                if path == "/work/row-42/session":
                    return 201, {
                        "token": row_jwt,
                        "tier": "restricted",
                        "row": "row-42",
                    }
                if path == "/me":
                    return 200, {"allowedTools": ["fleet_status"]}
                if path == "/mentions/renew":
                    return 200, {"status": "acked", "action": "renew"}
                raise AssertionError(f"unexpected {method} {path}")

            captured: dict = {}

            def fake_run(argv, env):
                ws_idx = argv.index("--workspace")
                run_ws = Path(argv[ws_idx + 1])
                captured["argv"] = list(argv)
                captured["env"] = dict(env)
                captured["run_ws"] = run_ws
                captured["mcp_json"] = json.loads(
                    (run_ws / ".cursor" / "mcp.json").read_text(encoding="utf-8")
                )
                captured["cli_json"] = (run_ws / ".cursor" / "cli.json").read_text(
                    encoding="utf-8"
                )
                captured["has_rules"] = (
                    run_ws / ".cursor" / "rules" / "hub-admin.mdc"
                ).exists()
                captured["has_agents"] = (run_ws / "AGENTS.md").exists()
                return 0

            ambient = {
                "HOME": "/home/runtime",
                "PATH": "/usr/local/bin:/usr/bin:/bin",
                "CURSOR_API_KEY": "cursor-model-val",
                "GITHUB_TOKEN": "gh-val-strip",
            }
            with mock.patch.dict(os.environ, ambient, clear=True):
                result = aa.poll_once(
                    cfg, "poller-oidc-token", http=fake_http, run_harness=fake_run
                )

            self.assertEqual(result, "answered")
            self.assertNotEqual(str(captured["run_ws"]), str(src_ws))
            self.assertEqual(captured["env"]["AXLE_RUN_TOKEN"], row_jwt)
            self.assertEqual(captured["env"]["CURSOR_API_KEY"], "cursor-model-val")
            self.assertNotIn("GITHUB_TOKEN", captured["env"])
            self.assertEqual(
                captured["mcp_json"],
                {
                    "mcpServers": {
                        "axle": {
                            "url": "https://mcp.example.test/mcp",
                            "headers": {
                                "Authorization": "Bearer ${env:AXLE_RUN_TOKEN}"
                            },
                        }
                    }
                },
            )
            self.assertIn("Shell(printenv)", captured["cli_json"])
            self.assertTrue(captured["has_rules"])
            self.assertTrue(captured["has_agents"])
            self.assertFalse(captured["run_ws"].exists())

    def test_multi_harness_failover_reuses_row_session_and_cleans_up_each_run_dir(self):
        cfg = aa.load_config_dict(
            {
                "mcpBase": "https://mcp.example.test",
                "responder": "hub-assistant",
                "tokenCommand": ["printf", "poller-oidc-token"],
                "restrictedSession": "required",
                "harnesses": [
                    {
                        "name": "claude-code",
                        "harness": ["claude", "-p", "--tools", ""],
                        "authCheck": False,
                    },
                    {
                        "name": "codex",
                        "harness": ["codex", "exec", "--sandbox", "read-only", "run"],
                        "authCheck": False,
                    },
                ],
            }
        )
        row_jwt = "row-session-token-failover"
        session_mints = 0

        def fake_http(_cfg, _token, method, path, _body=None, _timeout=30):
            nonlocal session_mints
            if path == "/mentions/heartbeat":
                return 200, {"ok": True}
            if path.startswith("/mentions/wait?"):
                return 200, {"mentions": [self._row()]}
            if path == "/work/row-42/session":
                session_mints += 1
                return 201, {"token": row_jwt, "tier": "restricted", "row": "row-42"}
            if path == "/me":
                return 200, {"allowedTools": ["fleet_status"]}
            if path == "/mentions/renew":
                return 200, {"status": "acked", "action": "renew"}
            raise AssertionError(f"unexpected {method} {path}")

        run_dirs: list[Path] = []

        def fake_run(argv, env):
            if argv[0] == "claude":
                run_dirs.append(Path(argv[argv.index("--mcp-config") + 1]).parent)
                return aa.EXIT_QUOTA, "", "rate_limit_exceeded"
            run_dirs.append(Path(env["CODEX_HOME"]).parent)
            self.assertEqual(env["AXLE_RUN_TOKEN"], row_jwt)
            return 0, "ok", ""

        res = aa.poll_once(
            cfg, "poller-oidc-token", http=fake_http, run_harness=fake_run
        )
        self.assertEqual(res, "answered")
        self.assertEqual(session_mints, 1)
        self.assertEqual(len(run_dirs), 2)
        self.assertNotEqual(run_dirs[0], run_dirs[1])
        for d in run_dirs:
            self.assertFalse(d.exists())

    def test_bootstrap_emits_restricted_session_when_requested(self):
        with tempfile.TemporaryDirectory() as tmp:
            opts = bs.build_options(
                bs.parse_args(
                    [
                        "--hub-mcp",
                        "https://mcp.example.test",
                        "--responder",
                        "claude-code",
                        "--harness",
                        "claude-code",
                        "--dir",
                        tmp,
                        "--hub-slug",
                        "hub",
                        "--restricted-session",
                        "required",
                    ]
                )
            )
            cfg = bs.poller_config(opts)
            self.assertEqual(opts["hubSlug"], "hub")
            self.assertEqual(cfg["restrictedSession"], "required")
            self.assertTrue(cfg["cleanEnv"])


if __name__ == "__main__":
    unittest.main()
