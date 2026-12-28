"""Repro and verification tests for N5 shared-material and 20-row validator."""

from __future__ import annotations

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from runner_eval.__main__ import main as cli_main  # noqa: E402
from runner_eval.n5_guard import (  # noqa: E402
    DEFAULT_MAX_DATA_ROWS,
    validate_shared_material,
)


class N5GuardTests(unittest.TestCase):
    def test_real_repo_shared_eval_and_rubric_dirs_pass(self) -> None:
        report = validate_shared_material(
            [str(ROOT / "tasks"), str(ROOT / "rubrics")],
        )
        self.assertTrue(report["ok"], report["violations"])
        self.assertEqual(report["max_rows"], DEFAULT_MAX_DATA_ROWS)
        self.assertGreater(report["files_scanned"], 0)
        self.assertGreater(report["data_files_checked"], 0)

    def test_row_limit_allows_20_and_refuses_21_across_formats(self) -> None:
        with tempfile.TemporaryDirectory(prefix="n5-rows-ok-") as ok_dir:
            root = Path(ok_dir)
            # 20-row CSV (1 header + 20 rows)
            csv_lines = ["id,value"] + [f"row-{i},{i}" for i in range(1, 21)]
            (root / "ok.csv").write_text("\n".join(csv_lines) + "\n", encoding="utf-8")
            # 20-row TSV
            tsv_lines = ["id\tvalue"] + [f"row-{i}\t{i}" for i in range(1, 21)]
            (root / "ok.tsv").write_text("\n".join(tsv_lines) + "\n", encoding="utf-8")
            # 20-row JSONL
            jsonl_lines = [json.dumps({"id": i}) for i in range(1, 21)]
            (root / "ok.jsonl").write_text(
                "\n".join(jsonl_lines) + "\n", encoding="utf-8"
            )
            # 20-item JSON array
            (root / "ok.json").write_text(
                json.dumps([{"id": i} for i in range(1, 21)]), encoding="utf-8"
            )
            ok_report = validate_shared_material([str(root)], check_layering=False)
            self.assertTrue(ok_report["ok"], ok_report["violations"])

        for filename, content in (
            (
                "too_many.csv",
                "\n".join(["id,value"] + [f"row-{i},{i}" for i in range(1, 22)]) + "\n",
            ),
            (
                "too_many.tsv",
                "\n".join(["id\tvalue"] + [f"row-{i}\t{i}" for i in range(1, 22)])
                + "\n",
            ),
            (
                "too_many.jsonl",
                "\n".join(json.dumps({"id": i}) for i in range(1, 22)) + "\n",
            ),
            (
                "too_many.json",
                json.dumps([{"id": i} for i in range(1, 22)]),
            ),
            (
                "too_many_rows_obj.json",
                json.dumps({"rows": [{"id": i} for i in range(1, 22)]}),
            ),
        ):
            with self.subTest(filename=filename):
                with tempfile.TemporaryDirectory(prefix="n5-rows-bad-") as bad_dir:
                    (Path(bad_dir) / filename).write_text(content, encoding="utf-8")
                    report = validate_shared_material([bad_dir], check_layering=False)
                    self.assertFalse(report["ok"])
                    rules = {v["rule"] for v in report["violations"]}
                    self.assertIn("row_limit_exceeded", rules)

    def test_refuses_forbidden_tenant_slug(self) -> None:
        with tempfile.TemporaryDirectory(prefix="n5-slug-") as tmp:
            (Path(tmp) / "task.json").write_text(
                json.dumps({"brief": "Build dashboard for northwind-demo workspace."}),
                encoding="utf-8",
            )
            report = validate_shared_material(
                [tmp],
                forbidden_slugs=["northwind-demo"],
                check_layering=False,
            )
            self.assertFalse(report["ok"])
            self.assertIn(
                "forbidden_tenant_slug", {v["rule"] for v in report["violations"]}
            )

    def test_refuses_non_placeholder_hostname_and_allows_placeholders(self) -> None:
        with tempfile.TemporaryDirectory(prefix="n5-hosts-ok-") as ok_dir:
            (Path(ok_dir) / "sample.json").write_text(
                json.dumps(
                    {
                        "$schema": "https://json-schema.org/draft/2020-12/schema",
                        "url": "https://docs.example.com/guide",
                        "alt": "https://example.org/help",
                        "net": "https://example.net/status",
                        "local": "http://localhost:8080/health",
                    }
                ),
                encoding="utf-8",
            )
            ok_report = validate_shared_material([ok_dir], check_layering=False)
            self.assertTrue(ok_report["ok"], ok_report["violations"])

        for sample_text in (
            '{"url": "https://portal.contoso-prod.com/dash"}',
            "Visit analytics.fabrikam.io for live metrics.",
            "contact: ops@tailspin-corp.net",
        ):
            with self.subTest(sample=sample_text):
                with tempfile.TemporaryDirectory(prefix="n5-hosts-bad-") as bad_dir:
                    (Path(bad_dir) / "sample.txt").write_text(
                        sample_text + "\n", encoding="utf-8"
                    )
                    report = validate_shared_material([bad_dir], check_layering=False)
                    self.assertFalse(report["ok"])
                    self.assertIn(
                        "non_placeholder_hostname",
                        {v["rule"] for v in report["violations"]},
                    )

        # Explicit forbidden_hostnames overrides placeholder allowlist.
        with tempfile.TemporaryDirectory(prefix="n5-hosts-override-") as tmp:
            (Path(tmp) / "sample.txt").write_text(
                "https://blocked.example.com/path\n", encoding="utf-8"
            )
            report = validate_shared_material(
                [tmp],
                forbidden_hostnames=["blocked.example.com"],
                check_layering=False,
            )
            self.assertFalse(report["ok"])
            self.assertIn(
                "forbidden_hostname", {v["rule"] for v in report["violations"]}
            )

    def test_refuses_forbidden_dataset_name(self) -> None:
        with tempfile.TemporaryDirectory(prefix="n5-ds-") as tmp:
            (Path(tmp) / "dashboard.json").write_text(
                json.dumps({"dataSource": {"ref": "billing_ledger_prod"}}),
                encoding="utf-8",
            )
            report = validate_shared_material(
                [tmp],
                forbidden_datasets=["billing_ledger_prod"],
                check_layering=False,
            )
            self.assertFalse(report["ok"])
            self.assertIn(
                "forbidden_dataset_name", {v["rule"] for v in report["violations"]}
            )

    def test_cli_n5_check_passes_clean_and_fails_dirty(self) -> None:
        ok_buf = io.StringIO()
        with contextlib.redirect_stdout(ok_buf):
            rc_ok = cli_main(["n5-check", "--json"])
        self.assertEqual(rc_ok, 0)
        self.assertTrue(json.loads(ok_buf.getvalue())["ok"])

        with tempfile.TemporaryDirectory(prefix="n5-cli-bad-") as tmp:
            (Path(tmp) / "oversized.csv").write_text(
                "\n".join(["col"] + [str(i) for i in range(21)]) + "\n",
                encoding="utf-8",
            )
            err_buf = io.StringIO()
            with contextlib.redirect_stderr(err_buf):
                rc_bad = cli_main(["n5-check", "--extra-dir", tmp])
            self.assertEqual(rc_bad, 1)
            self.assertIn("row_limit_exceeded", err_buf.getvalue())

    def test_refuses_nested_json_rows_malformed_jsonl_and_secret_shape(self) -> None:
        with tempfile.TemporaryDirectory(prefix="n5-nested-") as tmp:
            (Path(tmp) / "nested.json").write_text(
                json.dumps({"dataset": {"rows": [{"i": i} for i in range(21)]}}),
                encoding="utf-8",
            )
            rep = validate_shared_material([tmp], check_layering=False)
            self.assertFalse(rep["ok"])
            self.assertIn("row_limit_exceeded", {v["rule"] for v in rep["violations"]})

        with tempfile.TemporaryDirectory(prefix="n5-malformed-") as tmp:
            (Path(tmp) / "broken.jsonl").write_text("{not-json\n", encoding="utf-8")
            rep = validate_shared_material([tmp], check_layering=False)
            self.assertFalse(rep["ok"])
            self.assertIn("malformed_data_file", {v["rule"] for v in rep["violations"]})

        with tempfile.TemporaryDirectory(prefix="n5-secret-") as tmp:
            (Path(tmp) / "leak.txt").write_text(
                "token=ghs_" + "exampleleakvalue99\n", encoding="utf-8"
            )
            rep = validate_shared_material([tmp], check_layering=False)
            self.assertFalse(rep["ok"])
            self.assertIn("secret_shape", {v["rule"] for v in rep["violations"]})


if __name__ == "__main__":
    unittest.main()
