#!/usr/bin/env python3
"""Behavior tests for the Google Workspace baseline script. No network."""

from __future__ import annotations

import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import check_google_workspace as gw  # noqa: E402

DRIVE_ID = "0ABCDEFGHIJKLmnop"
CLIENT = "123456789012345678901"
SA = "gdrive-example-spoke@example-project.iam.gserviceaccount.com"


def base_doc() -> dict:
    return {
        "version": 1,
        "spoke": "example-spoke",
        "baseline": 1,
        "secret": "int--workspace-grant--example-spoke--CONFIG",
        "secretVersion": "3",
        "domain": "example.test",
        "customerId": "C01234567",
        "mailbox": None,
        "drive": {
            "serviceAccountEmail": SA,
            "oauthClientId": CLIENT,
            "delegation": "none",
        },
        "gmail": {
            "serviceAccountEmail": None,
            "oauthClientId": None,
            "delegatedSubject": None,
        },
        "capabilities": {
            "driveWrite": True,
            "gmailCompose": False,
            "gmailRead": False,
            "calendarRead": False,
        },
        "driveTargets": [
            {"name": "Projects", "kind": "folder", "id": DRIVE_ID, "role": "writer"}
        ],
        "mailboxes": [],
        "exceptions": [],
        "unknowns": [],
    }


def fleet_doc(spoke: str = "brightwire") -> dict:
    return {
        "version": 1,
        "spoke": spoke,
        "baseline": 1,
        "secret": f"int--workspace-grant--{spoke}--CONFIG",
        "capabilities": {
            "driveWrite": True,
            "gmailCompose": True,
            "gmailRead": False,
            "calendarRead": False,
        },
    }


class Fake:
    def __init__(self, perms: list[dict] | None = None, customer_id: str = "C01234567"):
        self.perms = list(perms or [])
        self.customer_id = customer_id
        self.calls: list[tuple[str, str]] = []

    def __call__(self, method: str, url: str, token: str, body: dict | None):
        self.calls.append((method, url))
        if url.endswith("/customers/my_customer"):
            return 200, {"id": self.customer_id, "customerDomain": "example.test"}
        if "/files/" in url and "/permissions" not in url:
            return 200, {
                "id": DRIVE_ID,
                "mimeType": "application/vnd.google-apps.folder",
                "trashed": False,
            }
        if method == "GET" and "/permissions" in url:
            return 200, {"permissions": self.perms}
        if method == "POST" and "/permissions" in url:
            self.perms.append(
                {
                    "id": "perm1",
                    "type": "user",
                    "emailAddress": SA,
                    "role": body["role"],
                }
            )
            return 200, self.perms[-1]
        if method == "PATCH" and "/permissions/" in url:
            self.perms[0]["role"] = body["role"]
            return 200, self.perms[0]
        return 500, {"error": {"status": "unexpected"}}


def pasted_absent() -> dict:
    return {CLIENT: None}


class CheckTests(unittest.TestCase):
    def test_examples_validate(self):
        from jsonschema import Draft202012Validator

        schemas = {}
        for name in ("manifest.schema.json", "grant.schema.json", "merged.schema.json"):
            schema = json.loads((HERE / name).read_text(encoding="utf-8"))
            Draft202012Validator.check_schema(schema)
            schemas[name] = Draft202012Validator(schema)
        import yaml

        for path in sorted((HERE / "examples").glob("*.yaml")):
            proc = subprocess.run(
                [
                    sys.executable,
                    str(HERE / "check_google_workspace.py"),
                    "--validate",
                    "--manifest",
                    str(path),
                ],
                check=False,
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            summary = json.loads(proc.stdout)
            doc = yaml.safe_load(path.read_text(encoding="utf-8"))
            schemas["manifest.schema.json"].validate(doc)
            self.assertTrue(summary["fleetOnly"])
            self.assertEqual(summary["secret"], doc["secret"])
            self.assertNotIn("@", proc.stdout)
            self.assertNotIn("TODO", path.read_text(encoding="utf-8"))
        for name in ("grant.schema.json", "merged.schema.json"):
            raw = json.loads((HERE / name).read_text(encoding="utf-8"))
            for example in raw["examples"]:
                schemas[name].validate(example)

    def test_secret_key_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "manifest.json"
            path.write_text(
                json.dumps({**base_doc(), "clientSecret": "nope"}), encoding="utf-8"
            )
            with self.assertRaises(SystemExit) as caught:
                gw.load_doc(path)
            self.assertEqual(caught.exception.code, 2)

    def test_todo_blocks_check(self):
        doc = base_doc()
        doc["customerId"] = "TODO"
        errors, todos = gw.validate(doc)
        self.assertEqual(errors, [])
        self.assertIn("customerId", todos)
        self.assertIsNotNone(gw.ready(doc, todos))

    def test_missing_permission_is_created_once(self):
        fake = Fake()
        code, report = gw.execute(base_doc(), "check", fake, "tok", pasted_absent())
        self.assertEqual(code, 1)
        self.assertEqual(report["driveTargets"][0]["action"], "would-create")
        self.assertFalse(any(method == "POST" for method, _url in fake.calls))
        code, report = gw.execute(base_doc(), "apply", fake, "tok", pasted_absent())
        self.assertEqual(code, 0, report)
        self.assertEqual(
            report["mutations"], [{"name": "Projects", "op": "create", "status": "ok"}]
        )
        posts = [url for method, url in fake.calls if method == "POST"]
        self.assertEqual(len(posts), 1)
        self.assertIn("sendNotificationEmail=false", posts[0])
        code, report = gw.execute(base_doc(), "apply", fake, "tok", pasted_absent())
        self.assertEqual(code, 0)
        self.assertEqual(report["mutations"], [])

    def test_reader_is_raised_to_writer_and_not_past_it(self):
        fake = Fake(
            [{"id": "perm1", "type": "user", "emailAddress": SA, "role": "reader"}]
        )
        code, report = gw.execute(base_doc(), "apply", fake, "tok", pasted_absent())
        self.assertEqual(code, 0, report)
        self.assertEqual(report["mutations"][0]["op"], "patch")
        self.assertEqual(fake.perms[0]["role"], "writer")
        code, report = gw.execute(base_doc(), "apply", fake, "tok", pasted_absent())
        self.assertEqual(code, 0)
        self.assertEqual(report["mutations"], [])

    def test_organizer_is_not_downgraded(self):
        fake = Fake(
            [{"id": "perm1", "type": "user", "emailAddress": SA, "role": "organizer"}]
        )
        code, report = gw.execute(base_doc(), "apply", fake, "tok", pasted_absent())
        self.assertEqual(code, 1)
        self.assertEqual(report["mutations"], [])
        self.assertEqual(report["driveTargets"][0]["status"], "role-drift")
        self.assertFalse(any(method == "PATCH" for method, _url in fake.calls))

    def test_unexpected_delegation_scope_blocks_apply(self):
        fake = Fake()
        pasted = {CLIENT: {"https://www.googleapis.com/auth/drive"}}
        code, report = gw.execute(base_doc(), "apply", fake, "tok", pasted)
        self.assertEqual(code, 2)
        self.assertEqual(report["apply"], "refused")
        self.assertIn(
            "https://www.googleapis.com/auth/drive",
            report["delegation"][0]["unexpected"],
        )
        self.assertFalse(any(method == "POST" for method, _url in fake.calls))

    def test_customer_mismatch_blocks_apply(self):
        fake = Fake(customer_id="C99999999")
        code, report = gw.execute(base_doc(), "apply", fake, "tok", pasted_absent())
        self.assertEqual(code, 2)
        self.assertEqual(report["customer"]["status"], "mismatch")
        self.assertFalse(any(method == "POST" for method, _url in fake.calls))

    def test_script_does_not_write_delegation_or_delete(self):
        source = (HERE / "check_google_workspace.py").read_text(encoding="utf-8")
        self.assertNotIn('"DELETE"', source)
        self.assertNotIn("permissions.delete", source)
        self.assertNotIn("users.insert", source)
        self.assertNotIn("users.update", source)
        self.assertNotIn("domainwidedelegation", source)
        self.assertNotIn("secretmanager.googleapis.com", source)
        self.assertNotIn("gcloud", source)
        self.assertIn("does not read Secret Manager", source)
        self.assertIn("sendNotificationEmail=false", source)

    def test_secret_name_must_match_spoke(self):
        doc = base_doc()
        doc["secret"] = "int--gdrive--example-spoke--CONFIG"
        errors, _todos = gw.validate(doc)
        self.assertTrue(any("secret" in item for item in errors))

    def test_fleet_file_refuses_check(self):
        errors, todos = gw.validate(fleet_doc())
        self.assertEqual(errors, [])
        self.assertEqual(todos, [])
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "google-workspace.yaml"
            import yaml

            path.write_text(yaml.safe_dump(fleet_doc()), encoding="utf-8")
            delegation = Path(tmp) / "delegation.txt"
            delegation.write_text(
                "client 123456789012345678901\nabsent\n", encoding="utf-8"
            )
            proc = subprocess.run(
                [
                    sys.executable,
                    str(HERE / "check_google_workspace.py"),
                    "--check",
                    "--manifest",
                    str(path),
                    "--delegation",
                    str(delegation),
                    "--access-token-stdin",
                ],
                check=False,
                capture_output=True,
                text=True,
                input="tok\n",
            )
            self.assertEqual(proc.returncode, 2, proc.stderr)
            self.assertIn("does not read Secret Manager", proc.stderr)
            self.assertNotIn("@", proc.stdout + proc.stderr)

    def test_check_stdout_omits_identifiers(self):
        doc = base_doc()
        fake = Fake()
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            manifest = folder / "manifest.json"
            report = folder / "check.json"
            delegation = folder / "delegation.txt"
            manifest.write_text(json.dumps(doc), encoding="utf-8")
            delegation.write_text(f"client {CLIENT}\nabsent\n", encoding="utf-8")
            stdout = io.StringIO()
            stderr = io.StringIO()
            argv = [
                "--check",
                "--manifest",
                str(manifest),
                "--delegation",
                str(delegation),
                "--report",
                str(report),
                "--access-token-stdin",
            ]
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                old = sys.stdin
                sys.stdin = io.StringIO("tok\n")
                try:
                    with self.assertRaises(SystemExit) as caught:
                        gw.main(argv, transport=fake)
                finally:
                    sys.stdin = old
            self.assertEqual(caught.exception.code, 1)
            shown = stdout.getvalue() + stderr.getvalue()
            for hidden in (
                "example.test",
                "C01234567",
                SA,
                CLIENT,
                DRIVE_ID,
                "Projects",
            ):
                self.assertNotIn(hidden, shown, hidden)
            summary = json.loads(stdout.getvalue())
            self.assertEqual(summary["spoke"], "example-spoke")
            self.assertEqual(summary["secret"], doc["secret"])
            self.assertEqual(summary["secretVersion"], "3")
            self.assertEqual(summary["customer"], "match")
            self.assertEqual(summary["driveTargets"], {"missing": 1})
            body = report.read_text(encoding="utf-8")
            self.assertIn("C01234567", body)
            self.assertIn(DRIVE_ID, body)
            self.assertIn("Do not commit", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
