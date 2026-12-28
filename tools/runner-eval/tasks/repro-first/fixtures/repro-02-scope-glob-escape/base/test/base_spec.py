"""Baseline checks that pass on the buggy base fixture."""

from __future__ import annotations

import unittest

from src.scope_guard import is_within_owns


class BaseScopeGuardChecks(unittest.TestCase):
    def test_clean_paths_inside_and_outside_owns(self) -> None:
        owns = ["services/runner/**"]
        self.assertTrue(is_within_owns("services/runner/src/llm.mjs", owns))
        self.assertFalse(is_within_owns("services/control-api/src/auth.js", owns))


if __name__ == "__main__":
    unittest.main()
