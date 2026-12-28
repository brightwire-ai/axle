#!/usr/bin/env python3
"""Contract tests ensuring Node services and modules target Node 24 LTS."""

from __future__ import annotations

import json
import re
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NODE_24_PIN = "node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f"


def tracked_files(*patterns: str) -> list[Path]:
    out = subprocess.check_output(
        ["git", "-C", str(ROOT), "ls-files", "-z", *patterns],
        text=False,
    )
    return [
        ROOT / p.decode("utf-8")
        for p in out.split(b"\x00")
        if p and (ROOT / p.decode("utf-8")).is_file()
    ]


class NodeBaseImageContractTest(unittest.TestCase):
    def test_no_node22_base_images_in_services_or_modules(self):
        offenders: list[str] = []
        for path in tracked_files(
            "services/**/Dockerfile*",
            "services/**/build.yaml",
            "modules/**/Dockerfile*",
        ):
            for line in path.read_text(encoding="utf-8").splitlines():
                if line.lstrip().startswith("#"):
                    continue
                if re.search(r"node:22(?:-bookworm-slim)?\b", line):
                    offenders.append(str(path.relative_to(ROOT)))
                    break
        self.assertEqual(
            offenders, [], f"Node 22 base image still referenced in: {offenders}"
        )

    def test_migrated_dockerfiles_use_pinned_node24_digest(self):
        offenders: list[str] = []
        for path in tracked_files("services/**/Dockerfile*", "modules/**/Dockerfile*"):
            rel = str(path.relative_to(ROOT))
            if rel in {
                "services/site-builder/Dockerfile",
            }:
                continue
            text = path.read_text(encoding="utf-8")
            if "node:24-bookworm-slim" in text and NODE_24_PIN not in text:
                offenders.append(rel)
        self.assertEqual(
            offenders, [], f"Unpinned or mismatched Node 24 base image in: {offenders}"
        )

    def test_mempalace_images_keep_tokenizers_below_1(self):
        for rel in (
            "services/gateway-image/Dockerfile",
            "services/memory-archive/Dockerfile",
        ):
            text = (ROOT / rel).read_text(encoding="utf-8")
            self.assertIn(
                '"tokenizers<1"',
                text,
                f"{rel} must pin tokenizers below 1; 1.0 dropped enable_truncation",
            )

    def test_package_json_engines_node_at_least_24(self):
        offenders: list[str] = []
        for path in tracked_files(
            "services/**/package.json", "modules/**/package.json"
        ):
            data = json.loads(path.read_text(encoding="utf-8"))
            engine = data.get("engines", {}).get("node")
            if isinstance(engine, str) and re.search(r">=\s*22\b", engine):
                offenders.append(f"{path.relative_to(ROOT)}: {engine}")
        self.assertEqual(
            offenders,
            [],
            f"package.json engines.node still targets Node 22: {offenders}",
        )


if __name__ == "__main__":
    unittest.main()
