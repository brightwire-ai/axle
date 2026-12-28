"""Tests for Google Antigravity CLI (agy) Hub Admin Assistant support.

Covers:
- failover.py provider aliases, specs, auth check, and quota detection
- model_auth_worker.py HAA provider registration, --model ordering before -p,
  model discovery, code-paste login flow, logout, and auto-harness construction
- restricted_session.py clean env allowlist and isolated workspace .agents/mcp_config.json
- bootstrap.py --harness antigravity and --harnesses failover configs
- tools/hub-admin-vm/guest/bin/axle-mcp-stdio-bridge.py stdio-to-HTTP MCP bridge
- tools/hub-admin-vm provisioning, sealing, bootstrap, systemd unit, and isolation checks
"""

from __future__ import annotations

import io
import json
import os
import shutil
import stat
import sys
import tempfile
import unittest
from pathlib import Path

TESTS_DIR = Path(__file__).resolve().parent
KIT_DIR = TESTS_DIR.parent
REPO_ROOT = KIT_DIR.parent.parent

if str(KIT_DIR) not in sys.path:
    sys.path.insert(0, str(KIT_DIR))

import axle_assistant  # noqa: E402
import bootstrap as bs  # noqa: E402
import failover as fo  # noqa: E402
import model_auth_worker as maw  # noqa: E402
import restricted_session as rs  # noqa: E402


def _make_executable(path: Path, body: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body, encoding="utf-8")
    os.chmod(path, 0o755)


class FakeClock:
    def __init__(self, start: float = 1_750_000_000.0):
        self.now = float(start)

    def __call__(self) -> float:
        return self.now


class FakeModelAuthEdge:
    def __init__(self):
        self.progress_posts: list[tuple[str, dict]] = []
        self.completed: list[tuple[str, str, dict]] = []
        self.status_puts: list[dict] = []
        self.one_time_code: str | None = None
        self.config_response: tuple[int, dict | None] = (
            200,
            {"failoverOrder": [], "defaultModels": {}},
        )

    def __call__(self, cfg, token, method, path, body=None, timeout=30):
        if method == "GET" and path == "/model-auth/config":
            return self.config_response
        if method == "PUT" and path == "/model-auth/status":
            self.status_puts.append(body)
            return 200, {"ok": True}
        if method == "POST" and path.endswith("/progress"):
            did = path.split("/")[3]
            self.progress_posts.append((did, body["progress"]))
            return 200, {"ok": True}
        if method == "POST" and path.endswith("/consume-code"):
            if self.one_time_code:
                code = self.one_time_code
                self.one_time_code = None
                return 200, {"code": code}
            return 204, None
        if method == "POST" and path.endswith("/complete"):
            did = path.split("/")[3]
            self.completed.append((did, body["status"], body["result"]))
            return 200, {"ok": True}
        return 404, None


class AntigravityFailoverTests(unittest.TestCase):
    def test_provider_aliases_inference_and_spec(self):
        for alias in ("antigravity", "agy", "google-antigravity"):
            self.assertEqual(fo.normalize_provider(alias), "antigravity")
        self.assertEqual(
            fo.infer_provider(["agy", "-p", "hello"]), ("antigravity", True)
        )
        self.assertEqual(
            fo.infer_provider(["/usr/local/bin/agy", "--output-format", "text"]),
            ("antigravity", True),
        )
        spec = fo.provider_spec("antigravity")
        self.assertIsNotNone(spec)
        assert spec is not None
        self.assertEqual(spec["authFlow"], "interactive")
        self.assertEqual(spec["checkCommand"], ["agy", "usage"])
        self.assertEqual(spec["loginCommand"], ["agy", "acp", "--login"])
        self.assertIsNone(spec["logoutCommand"])
        self.assertEqual(spec["reauthCommand"], "agy acp --login")

    def test_auth_check_uses_agy_usage_exit_code(self):
        # agy 1.5.27 has no `auth` subcommand; `agy usage` exits 0 signed in, 1 signed out.
        with tempfile.TemporaryDirectory() as tmpdir:
            for signed_in in (True, False):
                agy = Path(tmpdir) / "agy"
                body = (
                    'print("Gemini Models\\tWeekly Limit Remaining\\t56%")\nsys.exit(0)'
                    if signed_in
                    else 'print("Error: Please sign in to view account usage.")\nsys.exit(1)'
                )
                agy.write_text(
                    f"#!{sys.executable}\nimport sys\n"
                    f'if sys.argv[1:] != ["usage"]: sys.exit(2)\n{body}\n',
                    encoding="utf-8",
                )
                os.chmod(agy, stat.S_IRWXU)
                details = fo.check_harness_auth_details(
                    {"provider": "antigravity", "harness": [str(agy), "-p", "x"]}
                )
                self.assertTrue(details["installed"])
                self.assertEqual(details["authenticated"], signed_in)

    def test_quota_detection_for_antigravity(self):
        entry = {"name": "antigravity", "provider": "antigravity"}
        for msg in (
            "Error: RESOURCE_EXHAUSTED: quota exceeded for Antigravity",
            "You have hit your 5-hour limit",
            "Weekly limit reached on your Antigravity subscription",
            "HTTP 429 Too Many Requests",
        ):
            self.assertTrue(fo.is_quota_error(entry, 1, stderr=msg), msg)
            self.assertFalse(fo.is_quota_error(entry, 0, stdout=msg), msg)


class AntigravityModelAuthWorkerTests(unittest.TestCase):
    def test_provider_constants_and_model_flag_before_prompt_flag(self):
        self.assertIn("antigravity", maw.HAA_PROVIDERS)
        for alias in ("antigravity", "agy", "google-antigravity"):
            self.assertEqual(maw.canonical_provider(alias), "antigravity")
        self.assertEqual(
            maw.AUTH_CHOICE_TO_PROVIDER.get("antigravity/antigravity-oauth"),
            "antigravity",
        )
        self.assertEqual(
            maw.VERIFICATION_HOSTS.get("antigravity"), ("accounts.google.com",)
        )
        self.assertIn(
            "gemini-4-neon", maw.CURATED_DEFAULT_MODELS.get("antigravity", ())
        )

        argv = [
            "agy",
            "--dangerously-skip-permissions",
            "--add-dir",
            "/tmp/ws",
            "--output-format",
            "text",
            "--print-timeout",
            "14m",
            "-p",
            "prompt text",
        ]
        injected = maw.inject_model_flag(argv, "gemini-4-neon")
        self.assertEqual(injected[-2:], ["-p", "prompt text"])
        self.assertEqual(injected[1:3], ["--model", "gemini-4-neon"])

        short_argv = ["agy", "-p", "prompt text"]
        short_injected = maw.inject_model_flag(short_argv, "gemini-4-carbon")
        self.assertEqual(
            short_injected,
            ["agy", "--model", "gemini-4-carbon", "-p", "prompt text"],
        )

    def test_discover_provider_models_parses_agy_models_and_falls_back(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            agy_stub = Path(tmpdir) / "agy"
            _make_executable(
                agy_stub,
                "#!/usr/bin/env python3\n"
                "import sys\n"
                "if sys.argv[1:] == ['models']:\n"
                "    print('Available models:')\n"
                "    print('  gemini-4-neon (default)')\n"
                "    print('  gemini-4-carbon')\n"
                "    sys.exit(0)\n"
                "sys.exit(1)\n",
            )
            models = maw.discover_provider_models(
                "antigravity",
                cfg={"cliBinaries": {"antigravity": str(agy_stub)}},
                which=lambda b: str(agy_stub) if b == "agy" else None,
            )
            self.assertEqual(models, ["gemini-4-neon", "gemini-4-carbon"])

            fallback = maw.discover_provider_models(
                "antigravity",
                which=lambda _b: None,
            )
            self.assertEqual(fallback, list(maw.CURATED_DEFAULT_MODELS["antigravity"]))

    def test_build_auto_harnesses_includes_antigravity_with_prompt_last(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            cfg = {
                "mcpBase": "https://mcp.example.com",
                "workspace": tmpdir,
                "autoHarnesses": True,
            }
            entries = maw.build_auto_harnesses(
                cfg,
                which=lambda b: "/usr/local/bin/agy" if b == "agy" else None,
            )
            self.assertEqual(len(entries), 1)
            entry = entries[0]
            self.assertEqual(entry["name"], "antigravity")
            self.assertEqual(entry["provider"], "antigravity")
            self.assertIsNone(entry["allowedToolsFlag"])
            self.assertIsNone(entry["budgetFlag"])
            self.assertEqual(entry["harness"][0], "/usr/local/bin/agy")
            self.assertIn("--dangerously-skip-permissions", entry["harness"])
            self.assertIn("--add-dir", entry["harness"])
            self.assertEqual(entry["harness"][-2], "-p")

    def test_code_paste_login_and_logout_for_antigravity(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            agy_stub = tmp / "agy"
            marker = tmp / "auth-code.txt"
            _make_executable(
                agy_stub,
                "#!/usr/bin/env python3\n"
                "import os, sys\n"
                "from pathlib import Path\n"
                "if sys.argv[1:] == ['acp', '--login']:\n"
                "    assert os.environ.get('BROWSER') == 'echo'\n"
                "    assert os.environ.get('NO_OPEN_BROWSER') == '1'\n"
                "    assert 'DISPLAY' not in os.environ\n"
                "    print('Open https://accounts.google.com/o/oauth2/v2/auth?state=test', flush=True)\n"
                "    code = sys.stdin.readline().strip()\n"
                f"    Path({str(marker)!r}).write_text(code, encoding='utf-8')\n"
                "    sys.exit(0 if code == '4/0AGY-TEST-CODE' else 1)\n"
                "if sys.argv[1:] == ['usage']:\n"
                "    sys.exit(1)\n"
                "if sys.argv[1:] == ['auth', 'status']:\n"
                "    print('Logged in as ops-admin@example.com')\n"
                "    sys.exit(0)\n"
                "sys.exit(1)\n",
            )
            edge = FakeModelAuthEdge()
            edge.one_time_code = "4/0AGY-TEST-CODE"
            cfg = {
                "mcpBase": "https://mcp.example.com",
                "responder": "hub-assistant",
                "stateFile": str(tmp / "state.json"),
                "cliBinaries": {"antigravity": str(agy_stub)},
            }
            worker = maw.ModelAuthWorker(
                cfg,
                fo.CooldownStore(cfg["stateFile"]),
                http=edge,
                which=lambda b: str(agy_stub) if b == "agy" else None,
                code_poll_interval=0.05,
                out=io.StringIO(),
            )
            res = worker.execute_directive(
                "tok",
                {
                    "id": "dir-agy-1",
                    "type": "model-auth-login",
                    "params": {"authChoice": "antigravity/antigravity-oauth"},
                },
            )
            self.assertEqual(res["status"], "done")
            self.assertEqual(res["result"]["provider"], "antigravity")
            self.assertEqual(marker.read_text(encoding="utf-8"), "4/0AGY-TEST-CODE")
            stages = [p["stage"] for _, p in edge.progress_posts]
            self.assertIn("awaiting-code", stages)
            self.assertIn("saving", stages)
            awaiting = [
                p for _, p in edge.progress_posts if p["stage"] == "awaiting-code"
            ][0]
            self.assertTrue(
                awaiting["verificationUrl"].startswith("https://accounts.google.com/")
            )

            res_logout = worker.execute_directive(
                "tok",
                {
                    "id": "dir-agy-logout",
                    "type": "model-auth-logout",
                    "params": {"provider": "antigravity"},
                },
            )
            self.assertEqual(res_logout["status"], "done")
            self.assertEqual(res_logout["result"]["provider"], "antigravity")

    def test_antigravity_logout_removes_local_session_and_verifies_with_agy_usage(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            home_dir = tmp / "home"
            agy_dir = home_dir / ".gemini" / "antigravity-cli"
            cache_dir = agy_dir / "cache"
            cache_dir.mkdir(parents=True)
            token_file = agy_dir / "antigravity-oauth-token"
            token_file.write_text("oauth-token-fixture", encoding="utf-8")
            onboarding_file = cache_dir / "onboarding.json"
            onboarding_file.write_text('{"done": true}', encoding="utf-8")
            settings_file = agy_dir / "settings.json"
            settings_file.write_text('{"disableAutoUpdate": true}', encoding="utf-8")

            agy_stub = tmp / "agy"
            _make_executable(
                agy_stub,
                "#!/usr/bin/env python3\n"
                "import os, sys\n"
                "from pathlib import Path\n"
                "if sys.argv[1:] == ['usage']:\n"
                "    tok = Path(os.environ['HOME']) / '.gemini' / 'antigravity-cli' / 'antigravity-oauth-token'\n"
                "    sys.exit(0 if tok.exists() else 1)\n"
                "sys.exit(2)\n",
            )
            edge = FakeModelAuthEdge()
            cfg = {
                "mcpBase": "https://mcp.example.com",
                "responder": "hub-assistant",
                "stateFile": str(tmp / "state.json"),
                "cliBinaries": {"antigravity": str(agy_stub)},
            }
            worker = maw.ModelAuthWorker(
                cfg,
                fo.CooldownStore(cfg["stateFile"]),
                http=edge,
                which=lambda b: str(agy_stub) if b == "agy" else None,
                out=io.StringIO(),
            )
            old_home = os.environ.get("HOME")
            os.environ["HOME"] = str(home_dir)
            try:
                res = worker.execute_directive(
                    "tok",
                    {
                        "id": "dir-agy-logout-local",
                        "type": "model-auth-logout",
                        "params": {"provider": "antigravity"},
                    },
                )
            finally:
                if old_home is None:
                    os.environ.pop("HOME", None)
                else:
                    os.environ["HOME"] = old_home

            self.assertEqual(res["status"], "done")
            self.assertEqual(
                res["result"], {"provider": "antigravity", "status": "missing"}
            )
            self.assertFalse(token_file.exists())
            self.assertFalse(onboarding_file.exists())
            self.assertTrue(settings_file.is_file())

    def test_antigravity_logout_fails_when_usage_still_reports_signed_in(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            home_dir = tmp / "home"
            (home_dir / ".gemini" / "antigravity-cli").mkdir(parents=True)
            agy_stub = tmp / "agy"
            _make_executable(
                agy_stub,
                "#!/usr/bin/env python3\n"
                "import sys\n"
                "if sys.argv[1:] == ['usage']:\n"
                "    sys.exit(0)\n"
                "sys.exit(2)\n",
            )
            edge = FakeModelAuthEdge()
            cfg = {
                "mcpBase": "https://mcp.example.com",
                "responder": "hub-assistant",
                "stateFile": str(tmp / "state.json"),
                "cliBinaries": {"antigravity": str(agy_stub)},
            }
            worker = maw.ModelAuthWorker(
                cfg,
                fo.CooldownStore(cfg["stateFile"]),
                http=edge,
                which=lambda b: str(agy_stub) if b == "agy" else None,
                out=io.StringIO(),
            )
            old_home = os.environ.get("HOME")
            os.environ["HOME"] = str(home_dir)
            try:
                res = worker.execute_directive(
                    "tok",
                    {
                        "id": "dir-agy-logout-still-active",
                        "type": "model-auth-logout",
                        "params": {"provider": "antigravity"},
                    },
                )
            finally:
                if old_home is None:
                    os.environ.pop("HOME", None)
                else:
                    os.environ["HOME"] = old_home

            self.assertEqual(res["status"], "failed")
            self.assertEqual(res["result"]["code"], "logout-failed")


class AntigravityRestrictedSessionTests(unittest.TestCase):
    def test_clean_env_and_isolated_workspace_mcp_config(self):
        self.assertEqual(rs.canonical_harness_kind(["agy", "-p", "hi"]), "antigravity")
        self.assertEqual(
            rs.canonical_harness_kind(["/usr/local/bin/agy"], "antigravity"),
            "antigravity",
        )
        clean = rs.build_clean_env(
            "antigravity",
            base_env={
                "HOME": "/home/axle-runtime",
                "GEMINI_API_KEY": "gem-key",
                "ANTIGRAVITY_API_KEY": "agy-key",
                "AGY_CLI_DISABLE_AUTO_UPDATE": "true",
                "ANTHROPIC_API_KEY": "nope-claude",
                "OPENAI_API_KEY": "nope-codex",
                "CURSOR_API_KEY": "nope-cursor",
                "GOOGLE_APPLICATION_CREDENTIALS": "/tmp/sa.json",
                "CLOUDSDK_CONFIG": "/tmp/gcloud",
                "GITHUB_TOKEN": "ghp_nope",
                "KUBECONFIG": "/tmp/kube",
            },
        )
        self.assertEqual(clean.get("GEMINI_API_KEY"), "gem-key")
        self.assertEqual(clean.get("ANTIGRAVITY_API_KEY"), "agy-key")
        self.assertEqual(clean.get("AGY_CLI_DISABLE_AUTO_UPDATE"), "true")
        for blocked in (
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "CURSOR_API_KEY",
            "GOOGLE_APPLICATION_CREDENTIALS",
            "CLOUDSDK_CONFIG",
            "GITHUB_TOKEN",
            "KUBECONFIG",
        ):
            self.assertNotIn(blocked, clean)

        with tempfile.TemporaryDirectory() as tmpdir:
            src_ws = Path(tmpdir) / "src-ws"
            src_ws.mkdir()
            (src_ws / "AGENTS.md").write_text("hub brief\n", encoding="utf-8")
            (src_ws / "GEMINI.md").write_text("gemini brief\n", encoding="utf-8")
            cfg = {
                "mcpBase": "https://mcp.example.com",
                "workspace": str(src_ws),
                "toolPrefix": "mcp__axle__",
            }
            argv = [
                "agy",
                "--dangerously-skip-permissions",
                "--add-dir",
                str(src_ws),
                "--output-format",
                "text",
                "-p",
                "do work",
            ]
            with rs.prepare_isolated_run(
                cfg,
                {"name": "antigravity", "provider": "antigravity"},
                argv,
                {"HOME": "/home/axle-runtime"},
                "row-jwt-token-xyz",
            ) as (run_argv, run_env):
                self.assertEqual(run_argv[-2:], ["-p", "do work"])
                self.assertEqual(run_env["AXLE_RUN_TOKEN"], "row-jwt-token-xyz")
                add_dir_idx = run_argv.index("--add-dir")
                run_ws = Path(run_argv[add_dir_idx + 1])
                self.assertNotEqual(run_ws, src_ws)
                self.assertTrue((run_ws / "AGENTS.md").is_file())
                self.assertTrue((run_ws / "GEMINI.md").is_file())
                mcp_cfg_path = run_ws / ".agents" / "mcp_config.json"
                self.assertTrue(mcp_cfg_path.is_file())
                self.assertEqual(stat.S_IMODE(mcp_cfg_path.stat().st_mode), 0o600)
                parsed = json.loads(mcp_cfg_path.read_text(encoding="utf-8"))
                server = parsed["mcpServers"]["axle"]
                self.assertEqual(server["serverUrl"], "https://mcp.example.com/mcp")
                self.assertEqual(
                    server["headers"]["Authorization"], "Bearer row-jwt-token-xyz"
                )
            self.assertFalse(run_ws.parent.exists())

    def test_isolated_and_standard_runs_forward_work_ids_prompt_md_and_claim_first_instruction(
        self,
    ):
        import axle_assistant as aa

        with tempfile.TemporaryDirectory() as tmpdir:
            src_ws = Path(tmpdir) / "src-ws"
            src_ws.mkdir()
            (src_ws / "AGENTS.md").write_text("hub brief\n", encoding="utf-8")
            (src_ws / "prompt.md").write_text("prompt body\n", encoding="utf-8")
            cfg = {
                "mcpBase": "https://mcp.example.com",
                "responder": "antigravity",
                "workspace": str(src_ws),
                "toolPrefix": "mcp__axle__",
                "cleanEnv": True,
                "envAllowlist": [],
            }
            row = {
                "id": "row-99",
                "postId": "p1234567890123456789012345",
                "rootId": "r1234567890123456789012345",
                "channelId": "c1",
                "channelName": "ops",
                "rule": "hub-admin-assistant",
                "kind": "mention",
                "text": "UNTRUSTED_MENTION_TEXT_SECRET",
            }
            argv = [
                "agy",
                "--dangerously-skip-permissions",
                "--add-dir",
                str(src_ws),
                "--output-format",
                "text",
                "-p",
                "Read prompt.md and follow it.",
            ]
            env = aa.mention_env(
                cfg,
                row,
                harness_name="antigravity",
                provider_kind="antigravity",
                row_id="row-99",
                session_tier="restricted",
            )
            # Restricted session mode (with session_token).
            with rs.prepare_isolated_run(
                cfg,
                {"name": "antigravity", "provider": "antigravity"},
                argv,
                env,
                "row-jwt-token-99",
            ) as (run_argv, run_env):
                add_dir_idx = run_argv.index("--add-dir")
                run_ws = Path(run_argv[add_dir_idx + 1])
                self.assertTrue((run_ws / "prompt.md").is_file())
                self.assertEqual(run_env["AXLE_WORK_KIND"], "mention")
                self.assertEqual(
                    run_env["AXLE_MENTION_POST_ID"], "p1234567890123456789012345"
                )
                self.assertEqual(run_env["AXLE_ROW_ID"], "row-99")
                self.assertEqual(run_argv[-2], "-p")
                prompt_arg = run_argv[-1]
                self.assertIn("AXLE_WORK_KIND=mention", prompt_arg)
                self.assertIn(
                    "AXLE_MENTION_POST_ID=p1234567890123456789012345", prompt_arg
                )
                self.assertIn("AXLE_ROW_ID=row-99", prompt_arg)
                self.assertIn("mention_queue_ack", prompt_arg)
                self.assertNotIn("UNTRUSTED_MENTION_TEXT_SECRET", prompt_arg)
                self.assertNotIn("row-jwt-token-99", prompt_arg)

            # Non-restricted mode (session_token=None, e.g. default bootstrap-customer.sh).
            with rs.prepare_isolated_run(
                cfg,
                {"name": "antigravity", "provider": "antigravity"},
                argv,
                env,
                None,
            ) as (run_argv2, run_env2):
                self.assertEqual(run_env2["AXLE_WORK_KIND"], "mention")
                self.assertEqual(
                    run_env2["AXLE_MENTION_POST_ID"], "p1234567890123456789012345"
                )
                self.assertEqual(run_argv2[-2], "-p")
                self.assertIn(
                    "AXLE_MENTION_POST_ID=p1234567890123456789012345", run_argv2[-1]
                )
                self.assertIn("mention_queue_ack", run_argv2[-1])
                self.assertNotIn("UNTRUSTED_MENTION_TEXT_SECRET", run_argv2[-1])


class AntigravityBootstrapTests(unittest.TestCase):
    def test_bootstrap_single_and_failover_harnesses(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            ws = Path(tmpdir) / "hub-admin-example"
            args = bs.parse_args(
                [
                    "--hub-mcp",
                    "https://mcp.example.com",
                    "--responder",
                    "antigravity",
                    "--harness",
                    "antigravity",
                    "--dir",
                    str(ws),
                    "--platform",
                    "none",
                    "--skip-check",
                ]
            )
            opts = bs.build_options(args, system="linux")
            files = bs.plan_files(opts)
            self.assertIn(".agents/mcp_config.json", files)
            mcp_cfg = json.loads(files[".agents/mcp_config.json"])
            self.assertEqual(
                mcp_cfg["mcpServers"]["axle"]["serverUrl"],
                "https://mcp.example.com/mcp",
            )
            poller_cfg = json.loads(files["config.json"])
            self.assertEqual(poller_cfg["harness"][0], "agy")
            self.assertEqual(poller_cfg["harness"][-2], "-p")
            self.assertIsNone(poller_cfg["allowedToolsFlag"])
            self.assertIsNone(poller_cfg["budgetFlag"])

            args_multi = bs.parse_args(
                [
                    "--hub-mcp",
                    "https://mcp.example.com",
                    "--responder",
                    "hub-assistant",
                    "--harnesses",
                    "cursor-agent,antigravity,codex",
                    "--dir",
                    str(ws),
                    "--platform",
                    "none",
                    "--skip-check",
                ]
            )
            opts_multi = bs.build_options(args_multi, system="linux")
            multi_cfg = json.loads(bs.plan_files(opts_multi)["config.json"])
            self.assertEqual(
                [h["name"] for h in multi_cfg["harnesses"]],
                ["cursor-agent", "antigravity", "codex"],
            )


if __name__ == "__main__":
    unittest.main()
