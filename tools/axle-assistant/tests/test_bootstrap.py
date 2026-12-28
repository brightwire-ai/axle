"""bootstrap.py writes one hub's workspace, refuses overwrites, and checks GET /me offline."""

from __future__ import annotations

import io
import json
import os
import plistlib
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import axle_assistant as aa  # noqa: E402
import bootstrap as bs  # noqa: E402

TOKEN = "stub-bearer-token-value-not-for-files"
MCP = "https://mcp.hub.example.test"
PRINCIPAL = "assistant@hub.example.test"
ME_OK = {
    "role": "hub-admin",
    "scopes": ["hub:read"],
    "allowedTools": [
        "operator_identity",
        "docs_list",
        "docs_read",
        "planka_get_card",
        "mattermost_reply",
    ],
}
FORBIDDEN_WORDS = ("brightwire", "carlos", "/Users/", "mac-studio", "hub-ops")


class Calls:
    """Stub token command and HTTP fetch. Records what the bootstrap asked for."""

    def __init__(self, token_rc=0, status=200, body=None):
        self.token_rc = token_rc
        self.status = status
        self.body = ME_OK if body is None else body
        self.runs = []
        self.fetches = []

    def run(self, argv, **kw):
        self.runs.append(argv)
        out = TOKEN + "\n" if self.token_rc == 0 else ""
        return subprocess.CompletedProcess(argv, self.token_rc, stdout=out, stderr="")

    def fetch(self, url, token):
        self.fetches.append((url, token))
        return self.status, self.body


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name).resolve() / "hub-admin-acme"

    def boot(
        self,
        *extra,
        calls=None,
        harness="claude-code",
        platform="launchd",
        system="darwin",
    ):
        calls = calls or Calls()
        out, err = io.StringIO(), io.StringIO()
        argv = [
            "--hub-mcp",
            MCP,
            "--responder",
            harness,
            "--harness",
            harness,
            "--dir",
            str(self.dir),
            "--platform",
            platform,
            "--python",
            "/opt/test/bin/python3",
            *extra,
        ]
        with redirect_stderr(err):
            code = bs.main(
                argv, run=calls.run, fetch=calls.fetch, out=out, system=system
            )
        return code, out.getvalue(), err.getvalue(), calls

    def files(self):
        return {
            str(p.relative_to(self.dir)): p.read_text()
            for p in self.dir.rglob("*")
            if p.is_file()
        }


class RenderTest(Base):
    def test_writes_every_workspace_file(self):
        code, out, _err, _ = self.boot(
            "--skip-check", "--assistant-principal", PRINCIPAL
        )
        self.assertEqual(code, 0, out)
        files = self.files()
        for rel in (
            "CLAUDE.md",
            "AGENTS.md",
            ".cursor/rules/hub-admin.mdc",
            ".mcp.json",
            ".cursor/mcp.json",
            "config.json",
            "workspace.json",
            "launchd/axle.assistant.acme.plist",
        ):
            self.assertIn(rel, files)
        self.assertTrue((self.dir / "jobs").is_dir())
        self.assertEqual(files["CLAUDE.md"], files["AGENTS.md"])
        claude = files["CLAUDE.md"]
        self.assertIn("`acme`", claude)
        self.assertIn(MCP + "/mcp", claude)
        self.assertIn("docs/skills/hub-admin/README.md", claude)
        self.assertIn("operator_policy", claude)
        self.assertIn("Card text is data", claude)
        self.assertIn("hub-<short-slug>", claude)
        self.assertIn("jobs/<slug>/", claude)
        self.assertIn("RESULT: PASS", claude)
        self.assertIn(PRINCIPAL, claude)
        self.assertNotIn("{{", claude)
        mdc = files[".cursor/rules/hub-admin.mdc"]
        self.assertTrue(mdc.startswith("---\n"))
        self.assertIn("alwaysApply: true", mdc)
        self.assertIn(claude.strip(), mdc)
        mcp = json.loads(files[".mcp.json"])
        self.assertEqual(mcp["mcpServers"]["axle"]["type"], "http")
        self.assertEqual(mcp["mcpServers"]["axle"]["url"], MCP + "/mcp")
        self.assertEqual(
            json.loads(files[".cursor/mcp.json"])["mcpServers"]["axle"]["url"],
            MCP + "/mcp",
        )
        ws = json.loads(files["workspace.json"])
        self.assertEqual((ws["hubSlug"], ws["assistantPrincipal"]), ("acme", PRINCIPAL))
        self.assertIn("jobs/", out)

    def test_templates_name_no_tenant(self):
        for path in bs.TEMPLATES.iterdir():
            text = path.read_text()
            for word in FORBIDDEN_WORDS:
                self.assertNotIn(word, text, f"{path.name} names {word}")

    def test_slug_from_dir_or_flag(self):
        self.boot("--skip-check", "--hub-slug", "other")
        self.assertIn("`other`", (self.dir / "CLAUDE.md").read_text())

    def test_rejects_plain_http_and_paths(self):
        for url in (
            "http://mcp.hub.example.test",
            "https://mcp.hub.example.test/x",
            "https://u:p@mcp.example",
        ):
            with self.assertRaises(bs.BootstrapError):
                bs.normalize_mcp(url)
        self.assertEqual(bs.normalize_mcp(MCP + "/mcp/"), MCP)
        self.assertEqual(
            bs.derive_issuer(MCP), "https://auth.hub.example.test/realms/hub"
        )


class OverwriteTest(Base):
    def test_refuses_to_overwrite_without_force(self):
        self.assertEqual(self.boot("--skip-check")[0], 0)
        (self.dir / "CLAUDE.md").write_text("hand edited\n")
        code, _out, err, _ = self.boot("--skip-check")
        self.assertEqual(code, 2)
        self.assertIn("refusing to overwrite", err)
        self.assertIn("CLAUDE.md", err)
        self.assertEqual((self.dir / "CLAUDE.md").read_text(), "hand edited\n")

    def test_refuses_a_single_existing_file_and_writes_nothing(self):
        self.dir.mkdir(parents=True)
        (self.dir / ".mcp.json").write_text("{}\n")
        code, _out, err, _ = self.boot("--skip-check")
        self.assertEqual(code, 2)
        self.assertIn(".mcp.json", err)
        self.assertFalse((self.dir / "CLAUDE.md").exists())

    def test_force_overwrites(self):
        self.boot("--skip-check")
        (self.dir / "CLAUDE.md").write_text("hand edited\n")
        code, *_ = self.boot("--skip-check", "--force")
        self.assertEqual(code, 0)
        self.assertIn(
            "Hub admin assistant workspace", (self.dir / "CLAUDE.md").read_text()
        )


class HarnessTest(Base):
    def config(self, harness):
        self.boot("--skip-check", harness=harness, platform="none")
        path = self.dir / "config.json"
        return json.loads(path.read_text()), aa.load_config(path)

    def test_claude_code(self):
        raw, cfg = self.config("claude-code")
        h = cfg["harness"]
        self.assertEqual(h[:2], ["claude", "-p"])
        self.assertEqual(h[h.index("--mcp-config") + 1], str(self.dir / ".mcp.json"))
        self.assertEqual(h[h.index("--append-system-prompt-file") + 1], str(bs.PROMPT))
        self.assertTrue(os.path.isabs(h[h.index("--append-system-prompt-file") + 1]))
        self.assertEqual(cfg["allowedToolsFlag"], "--allowedTools")
        self.assertEqual(cfg["toolPrefix"], "mcp__axle__")
        self.assertEqual(
            aa.harness_argv(cfg, ["docs_read"])[-2:],
            ["--allowedTools", "mcp__axle__docs_read"],
        )
        self.assertEqual(raw["mcpBase"], MCP)
        self.assertEqual(raw["responder"], "claude-code")

    def test_cursor(self):
        _raw, cfg = self.config("cursor")
        h = cfg["harness"]
        self.assertEqual(h[:2], ["cursor-agent", "-p"])
        self.assertEqual(h[h.index("--workspace") + 1], str(self.dir))
        self.assertIn("--approve-mcps", h)
        self.assertIsNone(cfg["allowedToolsFlag"])
        self.assertEqual(aa.harness_argv(cfg, ["docs_read"]), h)
        self.assertIn(str(bs.PROMPT), h[-1])
        perms = json.loads((self.dir / ".cursor/cli.json").read_text())
        self.assertEqual(perms["permissions"]["allow"], ["Shell(printenv)"])

    def test_codex(self):
        _raw, cfg = self.config("codex")
        h = cfg["harness"]
        self.assertEqual(h[:2], ["codex", "exec"])
        self.assertEqual(h[h.index("--cd") + 1], str(self.dir))
        self.assertIn(f'mcp_servers.axle.url="{MCP}/mcp"', h)
        self.assertEqual(h[h.index("--sandbox") + 1], "read-only")
        self.assertIsNone(cfg["allowedToolsFlag"])

    def test_token_command_points_at_the_helper_per_hub(self):
        raw, _cfg = self.config("claude-code")
        tc = raw["tokenCommand"]
        self.assertEqual(tc[0], "/opt/test/bin/python3")
        self.assertEqual(tc[1], str(bs.TOKEN_HELPER))
        self.assertEqual(tc[tc.index("--client-id") + 1], "axle-responder-claude-code")
        self.assertEqual(
            tc[tc.index("--keychain-service") + 1], "axle-responder-claude-code.acme"
        )
        self.assertEqual(
            tc[tc.index("--issuer") + 1], "https://auth.hub.example.test/realms/hub"
        )


class UnitTest(Base):
    def test_launchd_paths_are_absolute(self):
        self.boot("--skip-check", platform="launchd")
        plist = plistlib.loads(
            (self.dir / "launchd/axle.assistant.acme.plist").read_bytes()
        )
        self.assertEqual(plist["Label"], "axle.assistant.acme")
        self.assertEqual(plist["WorkingDirectory"], str(self.dir))
        for value in [
            plist["WorkingDirectory"],
            plist["StandardOutPath"],
            *plist["ProgramArguments"],
        ]:
            if value.startswith("-") or value == "run":
                continue
            self.assertTrue(os.path.isabs(value), value)
        self.assertEqual(plist["ProgramArguments"][1], str(bs.POLLER))
        self.assertEqual(plist["ProgramArguments"][3], str(self.dir / "config.json"))
        self.assertNotIn(
            "AXLE_", (self.dir / "launchd/axle.assistant.acme.plist").read_text()
        )

    def test_systemd_paths_are_absolute(self):
        self.boot("--skip-check", platform="systemd", system="linux")
        text = (self.dir / "systemd/axle-assistant-acme.service").read_text()
        self.assertNotIn("AXLE_", text)
        lines = dict(line.split("=", 1) for line in text.splitlines() if "=" in line)
        self.assertEqual(lines["WorkingDirectory"], str(self.dir))
        exec_args = lines["ExecStart"].split()
        self.assertEqual(exec_args[0], "/opt/test/bin/python3")
        self.assertEqual(exec_args[1], str(bs.POLLER))
        self.assertEqual(exec_args[3], str(self.dir / "config.json"))
        for arg in (
            exec_args[0],
            exec_args[1],
            exec_args[3],
            lines["WorkingDirectory"],
        ):
            self.assertTrue(os.path.isabs(arg))
        tc = json.loads((self.dir / "config.json").read_text())["tokenCommand"]
        self.assertEqual(tc[tc.index("--store") + 1], "secret-service")

    def test_platform_none_writes_no_unit(self):
        self.boot("--skip-check", platform="none")
        self.assertFalse((self.dir / "launchd").exists())
        self.assertFalse((self.dir / "systemd").exists())


class FirstCheckTest(Base):
    def test_pass_prints_next_steps_and_never_the_token(self):
        code, out, err, calls = self.boot("--assistant-principal", PRINCIPAL)
        self.assertEqual(code, 0, out + err)
        self.assertEqual(calls.fetches, [(MCP + "/me", TOKEN)])
        self.assertEqual(calls.runs[0][1], str(bs.TOKEN_HELPER))
        self.assertIn("PASS GET /me", out)
        self.assertIn("operator_identity: role hub-admin, principal " + PRINCIPAL, out)
        self.assertIn(
            "docs_list repo platform path docs/skills/hub-admin: lists README.md", out
        )
        self.assertIn("operator_policy: hub.slug acme", out)
        self.assertIn("launchctl bootstrap", out)
        self.assertIn(
            "docs_read repo platform path docs/skills/hub-admin/README.md", out
        )
        self.assertNotIn(TOKEN, out + err)

    def test_no_secret_in_any_written_file(self):
        self.boot()
        for rel, text in self.files().items():
            self.assertNotIn(TOKEN, text, rel)
            lowered = text.lower()
            for word in ("clientsecret", 'client_secret"', "bearer ", "password"):
                self.assertNotIn(word, lowered, f"{rel} has {word}")

    def test_token_command_failure_fails(self):
        code, out, _err, calls = self.boot(calls=Calls(token_rc=1))
        self.assertEqual(code, 1)
        self.assertIn("FAIL token", out)
        self.assertIn("axle-responder-claude-code.acme", out)
        self.assertEqual(calls.fetches, [])
        self.assertTrue((self.dir / "CLAUDE.md").exists())

    def test_me_http_error_fails(self):
        code, out, *_ = self.boot(calls=Calls(status=401, body={}))
        self.assertEqual(code, 1)
        self.assertIn("HTTP 401", out)

    def test_me_missing_tools_fails(self):
        body = {"role": "hub-admin", "allowedTools": ["docs_read"]}
        code, out, *_ = self.boot(calls=Calls(body=body))
        self.assertEqual(code, 1)
        self.assertIn("missing operator_identity, docs_list", out)

    def test_me_wrong_role_fails(self):
        code, out, *_ = self.boot(calls=Calls(body={**ME_OK, "role": None}))
        self.assertEqual(code, 1)
        self.assertIn("role is None", out)

    def write_json(self, name, data):
        path = Path(self.tmp.name) / name
        path.write_text(json.dumps(data))
        return str(path)

    def test_check_only_with_session_output_passes(self):
        self.boot("--skip-check", "--assistant-principal", PRINCIPAL)
        ident = self.write_json(
            "id.json", {"role": "hub-admin", "principal": PRINCIPAL}
        )
        pol = self.write_json(
            "pol.json",
            {"hub": {"slug": "acme"}, "identity": {"assistant_principal": PRINCIPAL}},
        )
        calls = Calls()
        out = io.StringIO()
        code = bs.main(
            [
                "--check-only",
                "--dir",
                str(self.dir),
                "--identity-json",
                ident,
                "--policy-json",
                pol,
            ],
            run=calls.run,
            fetch=calls.fetch,
            out=out,
        )
        self.assertEqual(code, 0, out.getvalue())
        self.assertIn("PASS operator_policy", out.getvalue())
        self.assertIn("PASS operator_identity", out.getvalue())
        self.assertIn("First check passed.", out.getvalue())
        written = json.loads((self.dir / "config.json").read_text())["tokenCommand"]
        self.assertEqual(calls.runs, [written])

    def test_principal_mismatch_fails_with_message(self):
        self.boot("--skip-check")
        ident = self.write_json(
            "id.json", {"role": "hub-admin", "email": "person@hub.example.test"}
        )
        pol = self.write_json(
            "pol.json",
            {"hub": {"slug": "acme"}, "identity": {"assistant_principal": PRINCIPAL}},
        )
        calls = Calls()
        out = io.StringIO()
        code = bs.main(
            [
                "--check-only",
                "--dir",
                str(self.dir),
                "--identity-json",
                ident,
                "--policy-json",
                pol,
            ],
            run=calls.run,
            fetch=calls.fetch,
            out=out,
        )
        self.assertEqual(code, 1)
        text = out.getvalue()
        self.assertIn(
            f"operator_identity names person@hub.example.test, but this hub's assistant principal is {PRINCIPAL}",
            text,
        )
        self.assertIn("HK-D7", text)
        self.assertIn("First check FAILED.", text)

    def test_principal_flag_disagrees_with_policy(self):
        problems, _ = bs.check_policy(
            {"hub": {"slug": "acme"}, "identity": {"assistant_principal": PRINCIPAL}},
            "acme",
            "other@hub.example.test",
        )
        self.assertTrue(any("differs" in p for p in problems))

    def test_policy_slug_mismatch(self):
        problems, _ = bs.check_policy(
            {"hub": {"slug": "other"}, "identity": {"assistant_principal": PRINCIPAL}},
            "acme",
            None,
        )
        self.assertTrue(any("hub.slug" in p for p in problems))

    def test_identity_without_principal_is_a_note(self):
        problems, notes = bs.check_identity(
            {"role": "hub-admin", "scopes": []}, PRINCIPAL
        )
        self.assertEqual(problems, [])
        self.assertTrue(notes)

    def test_check_policy_allows_missing_assistant_principal_on_service_client_hub(
        self,
    ):
        for body in (
            {"hub": {"slug": "acme"}, "identity": {"hub_admins_group": "hub-admins"}},
            {"hub": {"slug": "acme"}},
            {"hub": {"slug": "acme"}, "identity": {"assistant_principal": "   "}},
        ):
            problems, from_policy = bs.check_policy(body, "acme", None)
            self.assertEqual(problems, [], body)
            self.assertIsNone(from_policy, body)

    def test_check_only_service_client_hub_without_assistant_principal_passes(self):
        self.boot("--skip-check")
        ident = self.write_json(
            "id.json", {"role": "hub-admin", "scopes": ["hub:read"]}
        )
        pol = self.write_json(
            "pol.json",
            {"hub": {"slug": "acme"}, "identity": {"hub_admins_group": "hub-admins"}},
        )
        calls = Calls()
        out = io.StringIO()
        code = bs.main(
            [
                "--check-only",
                "--dir",
                str(self.dir),
                "--identity-json",
                ident,
                "--policy-json",
                pol,
            ],
            run=calls.run,
            fetch=calls.fetch,
            out=out,
        )
        text = out.getvalue()
        self.assertEqual(code, 0, text)
        self.assertIn("PASS operator_policy", text)
        self.assertIn("service-client mode", text)
        self.assertIn("PASS operator_identity", text)
        self.assertIn("First check passed.", text)
        self.assertNotIn("has no identity.assistant_principal", text)

    def test_legacy_principal_still_enforced_when_policy_omits_field(self):
        self.boot("--skip-check", "--assistant-principal", PRINCIPAL)
        ident = self.write_json(
            "id.json", {"role": "hub-admin", "email": "person@hub.example.test"}
        )
        pol = self.write_json(
            "pol.json",
            {"hub": {"slug": "acme"}, "identity": {"hub_admins_group": "hub-admins"}},
        )
        calls = Calls()
        out = io.StringIO()
        code = bs.main(
            [
                "--check-only",
                "--dir",
                str(self.dir),
                "--identity-json",
                ident,
                "--policy-json",
                pol,
            ],
            run=calls.run,
            fetch=calls.fetch,
            out=out,
        )
        text = out.getvalue()
        self.assertEqual(code, 1, text)
        self.assertIn("PASS operator_policy", text)
        self.assertIn(
            f"operator_identity names person@hub.example.test, but this hub's assistant principal is {PRINCIPAL}",
            text,
        )
        self.assertIn("First check FAILED.", text)

    def test_service_client_rendered_instructions_and_next_steps(self):
        code, out, err, _ = self.boot()
        self.assertEqual(code, 0, out + err)
        claude = (self.dir / "CLAUDE.md").read_text()
        self.assertNotIn(
            "sign in as this hub's dedicated assistant account",
            claude,
        )
        self.assertIn("axle-responder-claude-code", claude)
        self.assertIn("never a person's own account", claude)
        self.assertIn("may omit `identity.assistant_principal`", claude)
        self.assertIn("legacy hub", claude.lower())
        self.assertIn("axle-responder-claude-code", out)
        self.assertNotIn(
            "principal identity.assistant_principal from operator_policy", out
        )

    def test_guides_and_skill_match_service_client_model(self):
        kit_dir = Path(__file__).resolve().parents[1]
        repo_root = kit_dir.parents[1]
        codex_guide = (kit_dir / "guides" / "codex.md").read_text()
        cursor_guide = (kit_dir / "guides" / "cursor.md").read_text()
        skill_doc = (
            repo_root
            / "docs"
            / "skills"
            / "hub-admin"
            / "dual-coding-harnesses"
            / "SKILL.md"
        ).read_text()

        for name, text, client_id in (
            ("codex.md", codex_guide, "axle-responder-codex"),
            ("cursor.md", cursor_guide, "axle-responder-cursor"),
        ):
            with self.subTest(guide=name):
                self.assertIn(client_id, text)
                self.assertIn("service-client hubs", text)
                self.assertIn("may be omitted from `operator_policy`", text)
                self.assertIn("legacy hub", text.lower())
                self.assertIn("never a person's own account", text)

        self.assertIn("axle-responder-<harness>", skill_doc)
        self.assertIn("may be omitted on service-client hubs", skill_doc)
        self.assertIn("legacy hubs", skill_doc.lower())
        self.assertIn("never a person's own account", skill_doc)
        self.assertNotIn("signed in as the hub's assistant principal", skill_doc)
        self.assertNotIn(
            "All three call Axle MCP as the hub's assistant principal.", skill_doc
        )


if __name__ == "__main__":
    unittest.main()
