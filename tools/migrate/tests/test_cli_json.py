"""Memory CLI results must survive plugin logs without accepting partial/error output."""

import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "cli_json", Path(__file__).parents[1] / "lib/cli-json.py"
)
cli_json = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli_json)


class CliJsonTest(unittest.TestCase):
    def test_extracts_result_after_plugin_logs(self):
        text = '[plugin] ready\n{"log":"registered"}\n[{"status":{"chunks":23}}]\n'
        self.assertEqual(cli_json.extract(text), [{"status": {"chunks": 23}}])

    def test_extracts_search_results_with_brackets_in_snippet(self):
        self.assertEqual(
            cli_json.extract('[plugin] ready\n{"results":[{"snippet":"[fact]"}]}\n'),
            {"results": [{"snippet": "[fact]"}]},
        )

    def test_rejects_error_output_and_truncated_results(self):
        for text in [
            "[plugin] failed\n",
            '{"results": [',
            '{"log":"ready"}\ncommand failed',
        ]:
            with self.subTest(text=text), self.assertRaises(ValueError):
                cli_json.extract(text)
