"""The image build plan does not publish the Akaunting module image."""

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

import build_plan
import jsonschema
import yaml


class BuildPlanAkaunting(unittest.TestCase):
    def test_shipped_manifests_are_not_the_akaunting_image(self):
        found = build_plan.manifests()
        self.assertGreater(len(found), 0)
        for key, path in found.items():
            doc = yaml.safe_load(path.read_text(encoding="utf-8"))
            self.assertEqual(build_plan.blocked_public_image(key, doc), "")
            self.assertNotEqual(doc["image"], "akaunting")
            self.assertFalse(str(doc["context"]).startswith("modules/akaunting"))

    def test_validate_only_accepts_the_tree(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            build_plan.main(["--validate-only"])
        self.assertIn("manifests valid", buf.getvalue())

    def test_blocked_shapes(self):
        self.assertEqual(
            build_plan.blocked_public_image("sidecar", {"image": "akaunting"}),
            "akaunting",
        )
        self.assertEqual(
            build_plan.blocked_public_image("sidecar", {"image": "team/akaunting"}),
            "team/akaunting",
        )
        self.assertEqual(
            build_plan.blocked_public_image("akaunting", {"image": "other"}),
            "akaunting",
        )
        self.assertEqual(
            build_plan.blocked_public_image(
                "sidecar",
                {"image": "other", "context": "modules/akaunting/image"},
            ),
            "modules/akaunting/image",
        )
        self.assertEqual(
            build_plan.blocked_public_image(
                "mcp/akaunting", {"image": "mcp-akaunting"}
            ),
            "",
        )

    def test_load_refuses_an_akaunting_image(self):
        schema = json.loads(build_plan.SCHEMA.read_text(encoding="utf-8"))
        validator = jsonschema.Draft202012Validator(schema)
        doc = {
            "version": 1,
            "image": "akaunting",
            "context": "services/sidecar",
            "smoke": [{"name": "present"}],
        }
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "build.yaml"
            path.write_text(yaml.safe_dump(doc), encoding="utf-8")
            with self.assertRaises(SystemExit) as caught:
                build_plan.load("sidecar", path, validator)
        self.assertIn("public ghcr.io", str(caught.exception))


class BuildPlanMcpCrm(unittest.TestCase):
    def test_mcp_crm_is_planned_and_named_mcp_crm(self):
        found = build_plan.manifests()
        self.assertIn("mcp/crm", found)
        doc = yaml.safe_load(found["mcp/crm"].read_text(encoding="utf-8"))
        self.assertEqual(doc["image"], "mcp-crm")
        self.assertEqual(doc["context"], "services/mcp/crm")
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            build_plan.main(["--event", "workflow_dispatch", "--service", "mcp/crm"])
        self.assertEqual(json.loads(buf.getvalue()), {"service": ["mcp/crm"]})


if __name__ == "__main__":
    unittest.main()
