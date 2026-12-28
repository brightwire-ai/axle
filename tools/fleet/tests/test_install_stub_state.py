"""Shared stub state survives background readers and interrupted mutations."""

import contextlib
import importlib.util
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock


class StubStateTest(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location(
            "install_stubs", Path(__file__).with_name("install_stubs.py")
        )
        self.stub = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.stub)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.stub.D = Path(tmp.name)
        self.original = {
            "configmaps": {},
            "secrets": {"hub/gateway-tokens": {}},
            "applied": [],
            "restarts": [],
        }
        self.stub.save(self.original)

    def test_read_only_commands_cannot_overwrite_a_concurrent_update(self):
        for args in (
            ["-n", "platform", "port-forward", "svc/control-api", "18080:8080"],
            ["-n", "hub", "get", "secret", "gateway-tokens"],
            ["-n", "argocd", "get", "applications", "-o", "json"],
        ):
            with self.subTest(args=args):
                self.stub.save(self.original)
                updated = {**self.original, "restarts": ["hub/gateway"]}

                def concurrent_read(updated=updated):
                    snapshot = json.loads((self.stub.D / "k8s.json").read_text())
                    self.stub.save(updated)
                    return snapshot

                with (
                    mock.patch.object(self.stub, "state", side_effect=concurrent_read),
                    contextlib.redirect_stdout(io.StringIO()),
                ):
                    self.stub.kubectl(args)
                self.assertEqual(
                    json.loads((self.stub.D / "k8s.json").read_text()), updated
                )

    def test_interrupted_replacement_keeps_the_existing_json_and_cleans_temporary_file(
        self,
    ):
        with mock.patch.object(
            self.stub.os, "replace", side_effect=OSError("interrupted before replace")
        ):
            with self.assertRaises(OSError):
                self.stub.save({**self.original, "restarts": ["hub/new"]})
        self.assertEqual(
            json.loads((self.stub.D / "k8s.json").read_text()), self.original
        )
        self.assertEqual(list(self.stub.D.glob(".k8s-*")), [])
