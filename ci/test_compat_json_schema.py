"""The MCP JSON Schema shim copies must match the canonical source."""

import hashlib
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CANONICAL = ROOT / "services" / "mcp" / "compat-json-schema.ts"


class CompatJsonSchemaCopyTest(unittest.TestCase):
    def test_every_mcp_copy_matches_the_canonical_shim(self) -> None:
        expected = hashlib.sha256(CANONICAL.read_bytes()).hexdigest()
        copies = sorted((ROOT / "services" / "mcp").glob("*/src/compat-json-schema.ts"))
        self.assertEqual(len(copies), 20)
        for copy in copies:
            digest = hashlib.sha256(copy.read_bytes()).hexdigest()
            self.assertEqual(digest, expected, copy.relative_to(ROOT).as_posix())


if __name__ == "__main__":
    unittest.main()
