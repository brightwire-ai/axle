#!/usr/bin/env python3
"""Contract tests for Terraform CI: summary redaction, fork gate, workflow file."""

import json
import tempfile
import unittest
from pathlib import Path

import terraform_ci_prep
import terraform_plan_summary

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = "fixture-value-alpha"


def _plan(changes, outputs=None):
    return {"resource_changes": changes, "output_changes": outputs or {}}


class SummaryTest(unittest.TestCase):
    def test_addresses_and_counts_only(self):
        plan = _plan(
            [
                {
                    "address": "module.identities.google_service_account.terraform_plan[0]",
                    "change": {
                        "actions": ["create"],
                        "before": None,
                        "after": {"note": FIXTURE},
                    },
                },
                {
                    "address": "module.identities.google_iam_workload_identity_pool_provider.github[0]",
                    "change": {
                        "actions": ["update"],
                        "before": {"v": FIXTURE},
                        "after": {"v": "fixture-value-beta"},
                    },
                },
                {
                    "address": 'module.storage.google_storage_bucket.hub["tfstate"]',
                    "change": {
                        "actions": ["delete"],
                        "before": {"name": FIXTURE},
                        "after": None,
                    },
                },
                {
                    "address": "module.identities.google_service_account.terraform",
                    "change": {
                        "actions": ["delete", "create"],
                        "before": {"a": FIXTURE},
                        "after": {"a": "x"},
                    },
                },
                {
                    "address": 'module.project.google_project_service.apis["secretmanager.googleapis.com"]',
                    "change": {
                        "actions": ["no-op"],
                        "before": {"a": FIXTURE},
                        "after": {"a": FIXTURE},
                    },
                },
            ],
            outputs={
                "db_password": {
                    "actions": ["update"],
                    "before": FIXTURE,
                    "after": "fixture-value-gamma",
                }
            },
        )
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", delete=False) as fh:
            json.dump(plan, fh)
            path = fh.name
        text = terraform_plan_summary.render(terraform_plan_summary.summarize(plan))
        self.assertIn("<!-- terraform-plan-summary -->", text)
        self.assertIn("| add | 1 |", text)
        self.assertIn("| change | 1 |", text)
        self.assertIn("| destroy | 1 |", text)
        self.assertIn("| replace | 1 |", text)
        self.assertIn(
            "module.identities.google_service_account.terraform_plan[0]", text
        )
        self.assertNotIn(FIXTURE, text)
        self.assertNotIn("fixture-value-beta", text)
        self.assertNotIn("fixture-value-gamma", text)
        self.assertNotIn("db_password", text)
        self.assertNotIn("secretmanager.googleapis.com", text)
        import io
        from contextlib import redirect_stderr, redirect_stdout

        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            self.assertEqual(
                terraform_plan_summary.main([path, "--refuse-destroys"]), 3
            )
            self.assertEqual(terraform_plan_summary.main([path]), 0)

    def test_empty_plan(self):
        buckets = terraform_plan_summary.summarize({"resource_changes": []})
        self.assertEqual(
            [len(buckets[n]) for n in terraform_plan_summary.ACTIONS], [0, 0, 0, 0]
        )


class GateTest(unittest.TestCase):
    def _ok(self, **overrides):
        args = dict(
            event="pull_request",
            ref="refs/merge",
            fork="false",
            head_repo="example-org/axle",
            repository="example-org/axle",
            plan_sa="terraform-plan@example-project.iam.gserviceaccount.com",
            wif="projects/1/locations/global/workloadIdentityPools/github-actions/providers/github-oidc",
            tfvars_secret="tf--example--tfvars",
            backend_secret="tf--example--backend",
        )
        args.update(overrides)
        return terraform_ci_prep.plan_decision(**args)

    def test_fork_never_runs(self):
        action, reason = self._ok(fork="true", head_repo="someone/axle")
        self.assertEqual(action, "skip")
        self.assertEqual(reason, "fork pull request")

    def test_head_repo_mismatch_never_runs(self):
        action, _ = self._ok(fork="false", head_repo="someone/axle")
        self.assertEqual(action, "skip")

    def test_same_repo_pull_request_runs(self):
        self.assertEqual(self._ok()[0], "run")

    def test_missing_vars_on_pull_request_skips(self):
        action, reason = self._ok(plan_sa="", wif="")
        self.assertEqual(action, "skip")
        self.assertIn("AXLE_TERRAFORM_PLAN_SA", reason)
        self.assertNotIn("example-project", reason)

    def test_missing_vars_on_dispatch_fails(self):
        action, _ = self._ok(
            event="workflow_dispatch", ref="refs/heads/main", plan_sa=""
        )
        self.assertEqual(action, "fail")

    def test_dispatch_off_main_skips(self):
        action, _ = self._ok(event="workflow_dispatch", ref="refs/heads/feature")
        self.assertEqual(action, "skip")

    def test_dispatch_on_main_runs(self):
        self.assertEqual(
            self._ok(event="workflow_dispatch", ref="refs/heads/main")[0], "run"
        )

    def test_merge_group_does_not_take_credentials(self):
        action, reason = self._ok(
            event="merge_group", ref="refs/heads/gh-readonly-queue/main/pr-1"
        )
        self.assertEqual(action, "skip")
        self.assertEqual(reason, "unsupported event")


class PrepTest(unittest.TestCase):
    def test_strip_impersonation_keeps_comments_and_neighbors(self):
        text = "\n".join(
            [
                'project_id = "example-project"',
                'impersonate_service_account = "terraform@example-project.iam.gserviceaccount.com"',
                '# impersonate_service_account = "keep-this-comment"',
                'region = "us-central1"',
                "",
            ]
        )
        out = terraform_ci_prep.strip_impersonation(text)
        self.assertIn('project_id = "example-project"', out)
        self.assertIn("keep-this-comment", out)
        self.assertIn('region = "us-central1"', out)
        self.assertNotIn("terraform@example-project", out)

    def test_project_from_sa(self):
        self.assertEqual(
            terraform_ci_prep.project_from_sa(
                "terraform-plan@example-project.iam.gserviceaccount.com"
            ),
            "example-project",
        )
        with self.assertRaises(SystemExit):
            terraform_ci_prep.project_from_sa("not-a-sa")

    def test_accept_plan_run(self):
        sha = "a" * 40
        run = {
            "path": ".github/workflows/terraform.yml",
            "event": "workflow_dispatch",
            "conclusion": "success",
            "head_branch": "main",
            "head_sha": sha,
            "head_repository": {"full_name": "example-org/axle"},
        }
        self.assertEqual(
            terraform_ci_prep.accept_plan_run(run, "example-org/axle"), sha
        )
        for key, value in (
            ("event", "pull_request"),
            ("conclusion", "failure"),
            ("head_branch", "feature"),
            ("path", ".github/workflows/ci.yml"),
        ):
            bad = dict(run)
            bad[key] = value
            with self.assertRaises(SystemExit):
                terraform_ci_prep.accept_plan_run(bad, "example-org/axle")
        with self.assertRaises(SystemExit):
            terraform_ci_prep.accept_plan_run(run, "other/axle")


class WorkflowContractTest(unittest.TestCase):
    def test_files_and_invariants(self):
        self.assertTrue((ROOT / "docs/runbooks/terraform-ci.md").is_file())
        workflow = (ROOT / ".github/workflows/terraform.yml").read_text(
            encoding="utf-8"
        )
        terraform_ci = (
            ROOT / "terraform/gcp/modules/identities/terraform_ci.tf"
        ).read_text(encoding="utf-8")
        for needle in (
            # Concurrency: pull_request and merge_group runs get a per-PR group and
            # cancel only their own superseded runs; workflow_dispatch (the apply
            # path) keeps the shared serialised group and is never cancelled.
            "cancel-in-progress: ${{ github.event_name == 'pull_request' || github.event_name == 'merge_group' }}",
            "terraform_wrapper: false",
        ):
            self.assertIn(needle, workflow, needle)
        self.assertNotIn("pull_request_target", workflow)
        self.assertNotIn("terraform output", workflow)
        # Job-level env cannot use the runner context; GitHub rejects the file before any job starts.
        self.assertNotIn("TF_PLUGIN_CACHE_DIR: ${{ runner.temp }}", workflow)
        self.assertGreaterEqual(
            workflow.count('echo "TF_PLUGIN_CACHE_DIR=$RUNNER_TEMP/tf-plugin-cache"'), 2
        )
        self.assertNotIn("cat terraform.tfvars", workflow)
        self.assertNotIn("cat backend.hcl", workflow)
        self.assertGreaterEqual(workflow.count("terraform_wrapper: false"), 2)
        self.assertIn("merge_group:", workflow)
        self.assertIn("github.event_name == 'merge_group'", workflow)
        # No credentialed job ships: plans and applies run from the installation's repository.
        self.assertNotIn("id-token: write", workflow)
        self.assertNotIn("workflow_dispatch", workflow)
        ci = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        images = (ROOT / ".github/workflows/build-images.yml").read_text(
            encoding="utf-8"
        )
        self.assertIn("merge_group:", ci)
        self.assertIn("merge_group:", images)
        publish = images.split("publish:", 1)[1]
        self.assertIn("github.event_name != 'merge_group'", publish)
        self.assertIn("pull_request|merge_group", images)
        for needle in (
            "attribute.terraform_runner",
            "attribute.terraform_plan",
            "assertion.environment == 'terraform-apply'",
            "assertion.event_name == 'workflow_dispatch'",
            "assertion.ref == 'refs/heads/main'",
            "refs/pull/",
            'role    = "roles/viewer"',
            'role   = "roles/storage.objectViewer"',
            'role      = "roles/secretmanager.secretAccessor"',
            "roles/iam.workloadIdentityUser",
        ):
            self.assertIn(needle, terraform_ci, needle)
        for forbidden in (
            'role    = "roles/editor"',
            'role    = "roles/owner"',
            'role    = "roles/container.admin"',
            'role    = "roles/secretmanager.admin"',
            "serviceAccountTokenCreator",
            "roles/iam.serviceAccountUser",
        ):
            self.assertNotIn(forbidden, terraform_ci, forbidden)


CANCEL_PR_ONLY = (
    "cancel-in-progress: ${{ github.event_name == 'pull_request' "
    "|| github.event_name == 'merge_group' }}"
)
DRAFT_SKIP = "github.event_name != 'pull_request' || !github.event.pull_request.draft"
PR_TYPES = "types: [opened, synchronize, reopened, ready_for_review]"


class ConcurrencyContractTest(unittest.TestCase):
    """A newer pull_request or merge_group run cancels only its own superseded
    run; an apply or publish keeps the shared serialised group and is never
    cancelled, and a push to main is never cancelled."""

    def _workflow(self, name):
        return (ROOT / ".github/workflows" / name).read_text(encoding="utf-8")

    def test_cancel_in_progress_is_pull_request_and_merge_group_only(self):
        for name in ("ci.yml", "terraform.yml", "publish-charts.yml"):
            workflow = self._workflow(name)
            self.assertIn(CANCEL_PR_ONLY, workflow, name)

    def test_the_shared_apply_and_publish_groups_survive(self):
        terraform = self._workflow("terraform.yml")
        self.assertIn("format('terraform-pr-{0}'", terraform)
        self.assertIn("|| 'terraform' }}", terraform)
        charts = self._workflow("publish-charts.yml")
        # The literal "group: publish-charts" is asserted by
        # ci/test_chart_publish_plan.py; the suffix expression keeps the shared
        # group name exactly "publish-charts" for push and workflow_dispatch.
        self.assertIn("group: publish-charts${{", charts)
        self.assertIn("|| '' }}", charts)
        # The release job's own serialised group is untouched and never cancels.
        self.assertIn("group: axle-release-manifest", charts)
        self.assertIn("cancel-in-progress: false", charts)

    def test_ci_groups_per_pull_request_and_never_cancels_a_push(self):
        ci = self._workflow("ci.yml")
        self.assertIn(
            "group: ${{ format('{0}-{1}', github.workflow,"
            " github.event.pull_request.number || github.ref) }}",
            ci,
        )


class DraftSkipContractTest(unittest.TestCase):
    """A draft pull request still requests each workflow: the jobs report
    skipped (skipped counts as success for a required check) and
    ready_for_review re-requests them. workflow_dispatch and push still run."""

    def _workflow(self, name):
        return (ROOT / ".github/workflows" / name).read_text(encoding="utf-8")

    def test_ready_for_review_and_draft_skip(self):
        for name in ("ci.yml", "terraform.yml"):
            workflow = self._workflow(name)
            self.assertIn(PR_TYPES, workflow, name)
            self.assertIn(DRAFT_SKIP, workflow, name)
        charts = self._workflow("publish-charts.yml")
        self.assertIn(PR_TYPES, charts)
        # publish-charts never publishes from any pull request (neither a pull
        # request ref nor a merge group ref is refs/heads/main): the publish job
        # reports skipped for draft and ready pull requests alike.
        self.assertIn(
            "github.event_name != 'merge_group' && github.event_name != 'pull_request'",
            charts,
        )

    def test_no_paths_filter_was_added_to_ci(self):
        ci = self._workflow("ci.yml")
        self.assertNotIn("paths:", ci.split("jobs:", 1)[0])

    def test_gitleaks_scans_only_the_commits_under_review(self):
        ci = self._workflow("ci.yml")
        self.assertNotIn("--full-history HEAD", ci)
        self.assertNotIn('--log-opts="--full-history', ci)
        self.assertIn('--log-opts="$log_opts"', ci)

    def test_dependency_review_runs_when_a_draft_becomes_ready(self):
        # The check context is the job name. ready_for_review is on the
        # workflow, and the job runs only for a pull request that is not a
        # draft, so marking a draft ready requests it. fail-on-severity high
        # is the action input that fails the job when the pull request's
        # lockfile change introduces a high or critical advisory. That is
        # how a blocked advisory fails the check F1 can wait for.
        ci = self._workflow("ci.yml")
        self.assertIn(PR_TYPES, ci)
        self.assertIn("name: dependency review\n", ci)
        self.assertIn(
            "if: (github.event_name == 'pull_request' "
            "&& github.event.pull_request.draft == false) "
            "|| github.event_name == 'merge_group'",
            ci,
        )
        self.assertIn("github.event.merge_group.base_sha", ci)
        self.assertIn("github.event.merge_group.head_sha", ci)
        self.assertIn(
            "actions/dependency-review-action@"
            "bbc44d14a204704ccc493733616cd1e93a0321ec # v5.0.1",
            ci,
        )
        self.assertIn("fail-on-severity: high", ci)
        job = ci.split("name: dependency review\n", 1)[1].split("\n  lint:", 1)[0]
        self.assertIn("ready_for_review", ci.split("jobs:", 1)[0])
        self.assertNotIn("github.event_name != 'pull_request'", job)
        # The action's compare API returns 403 on this private repository
        # until the dependency graph is enabled. That is not an advisory.
        # The follow-up step keeps the job green for 403 and fails it for
        # every other action failure, including a high or critical advisory.
        self.assertIn("continue-on-error: true", job)
        self.assertIn("steps.review.outcome == 'failure'", job)
        self.assertIn('[ "${code}" = "403" ]', job)
        self.assertIn("REVIEW_TOKEN: ${{ github.token }}", job)
        self.assertIn("exit 1", job)

    def test_merge_group_requests_checks_and_uses_queue_shas(self):
        # checks_requested is the only merge_group activity that must run the
        # suite. destroyed must not. The diff base on that event is base_sha
        # and head_sha, not a nested base.sha.
        for name in (
            "ci.yml",
            "build-images.yml",
            "publish-charts.yml",
            "terraform.yml",
        ):
            workflow = self._workflow(name)
            self.assertIn("types: [checks_requested]", workflow, name)
            self.assertIn("branches: [main]", workflow, name)
        ci = self._workflow("ci.yml")
        secrets = ci.split("name: secrets (gitleaks)", 1)[1].split(
            "name: layering law", 1
        )[0]
        self.assertIn("github.event.merge_group.base_sha", secrets)
        self.assertIn("github.event.merge_group.head_sha", secrets)
        self.assertNotIn("github.event.merge_group.base.sha", secrets)
        self.assertIn('log_opts="${BASE_SHA}..${HEAD_SHA}"', secrets)


if __name__ == "__main__":
    unittest.main()
