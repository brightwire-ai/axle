#!/usr/bin/env python3
"""Selection rules for publish-charts.yml (push diff and workflow_dispatch)."""

import contextlib
import io
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import chart_publish_plan

ROOT = Path(__file__).resolve().parents[1]
ZERO = "0" * 40


def _git(repo, *args):
    subprocess.run(
        ["git", "-C", str(repo), *args], check=True, capture_output=True, text=True
    )


def _init(repo):
    _git(repo, "init", "-q")
    _git(repo, "config", "user.email", "test@example.com")
    _git(repo, "config", "user.name", "test")


def _write(repo, rel, text="x"):
    path = repo / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _commit(repo, message):
    _git(repo, "add", "-A")
    _git(repo, "commit", "-q", "-m", message)
    return subprocess.run(
        ["git", "-C", str(repo), "rev-parse", "HEAD"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


def _seed(repo):
    _init(repo)
    _write(repo, "charts/axle-hub/Chart.yaml")
    _write(repo, "charts/axle-spoke/Chart.yaml")
    _write(repo, "charts/axle-spoke/values.yaml", "spoke")
    _write(repo, "modules/site/chart/Chart.yaml")
    _write(repo, "modules/site/module.yaml", "mod")
    _write(repo, "ci/push-dev.sh", "#!/bin/sh\n")
    _write(repo, "ci/chart_publish_plan.py", "# planner\n")
    _write(repo, ".github/workflows/publish-charts.yml", "name: publish-charts\n")
    return _commit(repo, "base")


class DiscoverTest(unittest.TestCase):
    def test_this_repo_matches_publisher_directories(self):
        names = chart_publish_plan.discover(ROOT)
        expected = []
        for chart in sorted(
            (ROOT / "charts").glob("*/Chart.yaml"), key=lambda p: p.parent.name
        ):
            expected.append(chart.parent.name)
        for chart in sorted(
            (ROOT / "modules").glob("*/chart/Chart.yaml"),
            key=lambda p: p.parents[1].name,
        ):
            expected.append("module-" + chart.parents[1].name)
        self.assertEqual(names, expected)
        self.assertIn("axle-spoke", names)
        self.assertIn("module-site", names)
        self.assertTrue(all(chart_publish_plan._valid_name(n) for n in names))


class DispatchTest(unittest.TestCase):
    def test_all_and_named(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _seed(root)
            self.assertEqual(
                chart_publish_plan.select_dispatch(root, "all"),
                ["axle-hub", "axle-spoke", "module-site"],
            )
            self.assertEqual(
                chart_publish_plan.select_dispatch(root, "axle-spoke module-site"),
                ["axle-spoke", "module-site"],
            )
            self.assertEqual(
                chart_publish_plan.select_dispatch(root, "  axle-hub\taxle-spoke  "),
                ["axle-hub", "axle-spoke"],
            )

    def test_accepts_charts_prefix_and_mixed_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _seed(root)
            self.assertEqual(
                chart_publish_plan.select_dispatch(root, "charts/axle-hub"),
                ["axle-hub"],
            )
            self.assertEqual(
                chart_publish_plan.select_dispatch(
                    root, "charts/axle-spoke module-site"
                ),
                ["axle-spoke", "module-site"],
            )
            self.assertEqual(
                chart_publish_plan.select_dispatch(
                    root, "  charts/axle-hub\taxle-spoke\tmodule-site  "
                ),
                ["axle-hub", "axle-spoke", "module-site"],
            )
            self.assertEqual(
                chart_publish_plan.select_dispatch(
                    root, "charts/axle-spoke axle-hub axle-spoke charts/axle-hub"
                ),
                ["axle-spoke", "axle-hub"],
            )
        self.assertEqual(
            chart_publish_plan.select_dispatch(ROOT, "charts/axle-platform"),
            ["axle-platform"],
        )
        self.assertEqual(
            chart_publish_plan.select_dispatch(
                ROOT, "charts/axle-platform module-planka"
            ),
            ["axle-platform", "module-planka"],
        )

    def test_rejects_empty_and_bad_names(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _seed(root)
            _write(root, "charts/not-a-chart/values.yaml", "no Chart.yaml")
            for empty in ("", "   "):
                stderr = io.StringIO()
                with (
                    contextlib.redirect_stderr(stderr),
                    self.assertRaises(SystemExit) as ctx,
                ):
                    chart_publish_plan.select_dispatch(root, empty)
                self.assertEqual(ctx.exception.code, 1)
                self.assertIn("::error::no charts selected", stderr.getvalue())

            bad_cases = (
                "Axle-Hub",
                "../axle-spoke",
                "axle_spoke",
                "module-Site",
                "charts/",
                "charts/../x",
                "charts/../axle-hub",
                "charts/axle-hub/",
                "charts/axle-hub/extra",
                "charts/charts/axle-hub",
                "charts/BAD",
                "charts/Axle-Hub",
                "charts/-axle-hub",
                "charts/axle_hub",
                "charts/axle-hub;id",
                "charts/$(id)",
                "charts/module-site",
                "charts/no-such-chart",
                "charts/not-a-chart",
                "not-a-chart",
                "no-such-chart",
                "module-no-such",
                "other/x",
                "other/axle-hub",
                "./charts/axle-hub",
                "modules/site/chart",
                "charts/all",
                "all axle-hub",
            )
            for bad in bad_cases:
                with self.subTest(bad=bad):
                    stderr = io.StringIO()
                    with (
                        contextlib.redirect_stderr(stderr),
                        self.assertRaises(SystemExit) as ctx,
                    ):
                        chart_publish_plan.select_dispatch(root, bad)
                    self.assertEqual(ctx.exception.code, 1)
                    self.assertIn("::error::bad chart name:", stderr.getvalue())

    def test_cli_dispatch_emits_workflow_valid_bare_names(self):
        res = subprocess.run(
            [
                sys.executable,
                str(ROOT / "ci/chart_publish_plan.py"),
                "--event",
                "workflow_dispatch",
                "--charts",
                "charts/axle-platform module-planka",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        tokens = res.stdout.strip().split()
        self.assertEqual(tokens, ["axle-platform", "module-planka"])
        for token in tokens:
            self.assertRegex(token, re.compile(r"^[a-z0-9][a-z0-9-]*$"))

        bad = subprocess.run(
            [
                sys.executable,
                str(ROOT / "ci/chart_publish_plan.py"),
                "--event",
                "workflow_dispatch",
                "--charts",
                "charts/../x",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(bad.returncode, 1)
        self.assertEqual(bad.stdout.strip(), "")
        self.assertIn("::error::bad chart name: charts/../x", bad.stderr)


class PushTest(unittest.TestCase):
    def test_changed_chart_directories_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            before = _seed(root)
            _write(root, "charts/axle-spoke/values.yaml", "changed")
            _write(root, "modules/site/module.yaml", "not the chart")
            _write(root, "README.md", "notes")
            after = _commit(root, "spoke values")
            self.assertEqual(
                chart_publish_plan.select_push(root, before, after), ["axle-spoke"]
            )

    def test_module_chart_and_several_charts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            before = _seed(root)
            _write(root, "modules/site/chart/values.yaml", "site")
            _write(root, "charts/axle-hub/values.yaml", "hub")
            after = _commit(root, "hub and site")
            self.assertEqual(
                chart_publish_plan.select_push(root, before, after),
                ["axle-hub", "module-site"],
            )

    def test_deleted_chart_is_not_published(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            before = _seed(root)
            (root / "charts/axle-hub/Chart.yaml").unlink()
            after = _commit(root, "drop hub")
            self.assertEqual(chart_publish_plan.select_push(root, before, after), [])

    def test_rename_publishes_the_new_chart(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            before = _seed(root)
            _git(root, "mv", "charts/axle-hub", "charts/axle-edge")
            after = _commit(root, "rename hub")
            self.assertEqual(
                chart_publish_plan.select_push(root, before, after), ["axle-edge"]
            )

    def test_shared_tooling_publishes_all(self):
        for rel in chart_publish_plan.SHARED_FILES:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                before = _seed(root)
                _write(root, rel, "changed\n")
                _write(root, "charts/axle-spoke/values.yaml", "also")
                after = _commit(root, "tooling")
                self.assertEqual(
                    chart_publish_plan.select_push(root, before, after),
                    ["axle-hub", "axle-spoke", "module-site"],
                    rel,
                )

    def test_zero_before_publishes_all_without_diff(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _seed(root)
            self.assertEqual(
                chart_publish_plan.select_push(root, ZERO, "unused"),
                ["axle-hub", "axle-spoke", "module-site"],
            )
            self.assertEqual(
                chart_publish_plan.select_push(root, "", "unused"),
                ["axle-hub", "axle-spoke", "module-site"],
            )

    def test_unresolvable_before_publishes_all(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            after = _seed(root)
            missing = "deadbeef" * 5
            self.assertEqual(
                chart_publish_plan.select_push(root, missing, after),
                ["axle-hub", "axle-spoke", "module-site"],
            )


class WorkflowContractTest(unittest.TestCase):
    def test_push_paths_concurrency_and_dispatch_input(self):
        workflow = (ROOT / ".github/workflows/publish-charts.yml").read_text(
            encoding="utf-8"
        )
        for path in (
            "charts/**",
            "modules/*/chart/**",
            *chart_publish_plan.SHARED_FILES,
        ):
            self.assertIn(f'"{path}"', workflow, path)
        self.assertIn("branches: [main]", workflow)
        self.assertIn("group: publish-charts", workflow)
        self.assertIn("cancel-in-progress: false", workflow)
        self.assertIn("github.event.before", workflow)
        self.assertIn("github.sha", workflow)
        self.assertIn("inputs.charts", workflow)
        self.assertIn("default: all", workflow)
        self.assertIn("## Published charts", workflow)
        self.assertIn("| Chart | Version | Digest |", workflow)
        self.assertIn("merge_group:", workflow)
        self.assertIn("github.event_name != 'merge_group'", workflow)

    def test_image_publisher_attribute_does_not_filter_event_name(self):
        tf = (ROOT / "terraform/gcp/modules/identities/main.tf").read_text(
            encoding="utf-8"
        )
        line = next(
            item for item in tf.splitlines() if '"attribute.image_publisher"' in item
        )
        self.assertIn("assertion.ref == 'refs/heads/main'", line)
        self.assertIn("assertion.job_workflow_ref", line)
        self.assertIn("@refs/heads/main", line)
        self.assertNotIn("event_name", line)


if __name__ == "__main__":
    unittest.main()
