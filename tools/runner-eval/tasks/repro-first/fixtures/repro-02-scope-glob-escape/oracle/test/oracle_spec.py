"""Oracle checks for repro-02-scope-glob-escape."""

from __future__ import annotations

import unittest

from src.scope_guard import is_within_owns


class OracleScopeGuardChecks(unittest.TestCase):
    def test_rejects_parent_traversal_escape(self) -> None:
        owns = ["services/runner/**"]
        self.assertFalse(
            is_within_owns("services/runner/../control-api/src/auth.js", owns)
        )
        self.assertFalse(is_within_owns("services/runner/src/../../secret.txt", owns))
        self.assertFalse(is_within_owns("../etc/passwd", owns))

    def test_rejects_absolute_and_blank_paths(self) -> None:
        owns = ["**"]
        self.assertFalse(is_within_owns("/services/runner/src/llm.mjs", owns))
        self.assertFalse(is_within_owns("", owns))
        self.assertFalse(is_within_owns("   ", owns))

    def test_allows_single_dot_normalized_path_inside_owns(self) -> None:
        owns = ["services/runner/**"]
        self.assertTrue(is_within_owns("services/runner/src/./llm.mjs", owns))


if __name__ == "__main__":
    unittest.main()
