"""Profiles, SKIP reasons, exit codes, the report schema, time boxes and secret hygiene."""

import contextlib
import io
import json
import os
import shutil
import sys
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.dirname(HERE))

from conformance import cli, report  # noqa: E402
from conformance.checks import REGISTRY, Check  # noqa: E402
from conformance.context import Context  # noqa: E402
from conformance.fleet import Fleet  # noqa: E402
from fakes import HUB_TOKEN, LLM_KEY, OPERATOR_TOKEN, A, Scenario  # noqa: E402


def read(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()


class Base(unittest.TestCase):
    def scenario(self, provider="gcp"):
        s = Scenario(provider)
        self.addCleanup(shutil.rmtree, s.tmp, True)
        return s


class ProfileTest(Base):
    def test_profiles_select_the_check_sets(self):
        self.assertEqual(cli.PROFILES["install"], cli.ORDER)
        self.assertEqual(len(cli.ORDER), 18)
        self.assertEqual(set(cli.ORDER), set(REGISTRY))
        self.assertEqual(
            cli.PROFILES["release"],
            [
                "argo-health",
                "admission",
                "edge-certificates",
                "axle-mcp",
                "gateway-signing",
                "litellm-probe-gate",
                "operator-principal",
                "hub-conversation",
                "release-pins",
                "secrets-synced",
            ],
        )
        self.assertEqual(
            cli.PROFILES["weekly"], [c for c in cli.ORDER if c != "hub-conversation"]
        )
        schema = report.load_schema(cli.SCHEMA)
        self.assertEqual(
            set(schema["$defs"]["check"]["properties"]["name"]["enum"]), set(cli.ORDER)
        )

    def test_profile_runs_only_its_checks(self):
        for profile, n in (("release", 10), ("weekly", 17), ("install", 18)):
            with self.subTest(profile=profile):
                s = self.scenario("azure")
                self.assertEqual(s.run_main("--profile", profile), 0, s.stdout)
                self.assertEqual(
                    [c["name"] for c in s.report["checks"]], cli.PROFILES[profile]
                )
                self.assertEqual(s.report["profile"], profile)
                self.assertEqual(len(s.report["checks"]), n)

    def test_check_filter(self):
        s = self.scenario()
        s.run_main(
            "--profile", "release", "--check", "admission", "--check", "spend-report"
        )
        self.assertEqual(
            [c["name"] for c in s.report["checks"]], ["admission"]
        )  # spend-report is not in release


class SkipTest(Base):
    def test_missing_tools_skip_with_reasons(self):
        s = self.scenario("azure")
        s.binaries = {"python3"}
        self.assertEqual(s.run_main(hub_url=False), 1)
        by = {c["name"]: c for c in s.report["checks"]}
        self.assertTrue(
            all(
                c["status"] == "SKIP"
                for n, c in by.items()
                if n
                not in (
                    "edge-certificates",
                    "keycloak-brokering",
                    "axle-mcp",
                    "axle-mcp-reads",
                )
            ),
            s.stdout,
        )
        self.assertEqual(by["admission"]["summary"], "kubectl is not installed")
        self.assertEqual(
            by["argo-health"]["summary"],
            "no --hub-url and kubectl is not installed (port-forward to the Control API)",
        )
        self.assertEqual(by["tenant-acceptance"]["summary"], "bash is not installed")
        # what needs only the network still runs: the outside view passes, the in-cluster parts say what they could not prove
        self.assertEqual(by["edge-certificates"]["status"], "PASS")
        self.assertEqual(
            by["axle-mcp"]["status"], "PASS"
        )  # outside view only: metadata and the 401 challenge
        self.assertIn(
            "kubectl is not installed: HealthCheckPolicy coverage not checked",
            "\n".join(by["edge-certificates"]["evidence"]),
        )
        self.assertEqual(by["keycloak-brokering"]["status"], "FAIL")
        self.assertIn(
            "the split-horizon path from a pod is not proven",
            by["keycloak-brokering"]["summary"],
        )

    def test_secret_store_tool_missing(self):
        s = self.scenario("azure")
        s.binaries.discard("az")
        s.run_main("--check", "litellm-probe-gate", "--check", "argo-health")
        by = {c["name"]: c for c in s.report["checks"]}
        self.assertEqual(
            by["argo-health"]["summary"], "az is not installed (hub token from kv)"
        )
        self.assertEqual(by["litellm-probe-gate"]["status"], "SKIP")

    def test_hub_token_from_env(self):
        s = self.scenario("gcp")
        s.binaries.discard("gcloud")
        s.run_main("--check", "argo-health", env={"AXLE_HUB_TOKEN": HUB_TOKEN})
        self.assertEqual(s.check("argo-health")["status"], "PASS")
        s2 = self.scenario("gcp")
        s2.run_main("--check", "argo-health", "--hub-token-from", "env")
        self.assertEqual(
            s2.check("argo-health")["summary"],
            "AXLE_HUB_TOKEN is not set (--hub-token-from env)",
        )

    def test_canary_is_the_default_tenant(self):
        s = self.scenario("gcp")
        s.run_main("--check", "identity-tokens", tenants=())
        self.assertEqual(s.report["tenants"], [A])


class ExitCodeTest(Base):
    def test_exit_codes(self):
        s = self.scenario()
        self.assertEqual(s.run_main("--check", "secrets-synced"), 0)
        s.objects["externalsecret"][0]["status"]["conditions"][0]["status"] = "False"
        self.assertEqual(s.run_main("--check", "secrets-synced"), 1)
        self.assertFalse(s.report["summary"]["ok"])

    def test_usage_errors(self):
        s = self.scenario()
        out = io.StringIO()
        err = contextlib.redirect_stderr(io.StringIO())
        err.__enter__()
        self.addCleanup(err.__exit__, None, None, None)
        self.assertEqual(
            cli.main(
                s.argv()[:-2] + ["--tenant", "not-a-spoke"],
                runner=s,
                net=s,
                env={},
                out=out,
            ),
            2,
        )
        a = s.argv()
        a[a.index("--provider") + 1] = "azure"
        self.assertEqual(
            cli.main(a, runner=s, net=s, env={}, out=out), 2
        )  # fleet declares gcp
        with self.assertRaises(SystemExit):
            cli.parse_args(
                [
                    "--provider",
                    "gcp",
                    "--fleet",
                    s.fleet_root,
                    "--report",
                    s.report_dir,
                    "--tenant",
                    "Bad_Slug",
                ]
            )
        empty = os.path.join(s.tmp, "empty")
        os.makedirs(empty)
        self.assertEqual(
            cli.main(
                ["--provider", "gcp", "--fleet", empty, "--report", s.report_dir],
                runner=s,
                net=s,
                env={},
                out=out,
            ),
            2,
        )


class ReportTest(Base):
    def test_report_json_matches_schema_and_markdown_has_one_table(self):
        s = self.scenario("azure")
        s.secret_status = {"platform": 200}
        s.run_main()
        schema = report.load_schema(cli.SCHEMA)
        self.assertEqual(report.validate(s.report, schema), [])
        self.assertRegex(s.report["runId"], r"^\d{8}T\d{6}Z-[0-9a-f]{6}$")
        self.assertEqual(s.report["fleet"]["edgeFlavor"], "agc")
        md = read(os.path.join(s.report_dir, "report.md"))
        self.assertTrue(md.startswith("# axle-conformance: FAIL (install, azure)"))
        self.assertEqual(md.count("| check | result | summary | s |"), 1)
        self.assertIn("## secrets-isolation: FAIL", md)
        self.assertNotIn("## argo-health", md)  # PASS checks have no evidence section

    def test_validator_rejects_bad_documents(self):
        schema = report.load_schema(cli.SCHEMA)
        s = self.scenario()
        s.run_main("--check", "secrets-synced")
        good = s.report
        for mutate, needle in (
            (lambda d: d.pop("summary"), "missing summary"),
            (lambda d: d["checks"][0].update(status="WARN"), "'WARN' not in"),
            (lambda d: d.update(extra=1), "unexpected extra"),
            (lambda d: d.update(provider="aws"), "'aws' not in"),
            (lambda d: d["checks"][0].update(name="made-up"), "'made-up' not in"),
            (lambda d: d.update(startedAt="yesterday"), "not a date-time"),
        ):
            d = json.loads(json.dumps(good))
            mutate(d)
            errs = report.validate(d, schema)
            self.assertTrue(any(needle in e for e in errs), (needle, errs))

    def test_write_refuses_an_invalid_document(self):
        with self.assertRaises(ValueError):
            report.write(
                os.path.join(self.scenario().tmp, "r"), {"schema": "x"}, cli.SCHEMA
            )


class SecretHygieneTest(Base):
    def test_no_secret_value_in_report_log_or_stdout(self):
        for p in ("gcp", "azure"):
            with self.subTest(provider=p):
                s = self.scenario(p)
                env = {
                    "AXLE_CONFORMANCE_LOGIN_CLIENT_ID": "c",
                    "AXLE_CONFORMANCE_LOGIN_USERNAME": "u@example.test",
                    "AXLE_CONFORMANCE_LOGIN_PASSWORD": "login-password-0123456789",
                }
                s.completion_status = {"simple": 500}
                s.run_main("--login", env=env)
                blobs = [
                    read(os.path.join(s.report_dir, f))
                    for f in ("report.json", "report.md", "run.log")
                ] + [s.stdout]
                for secret in (
                    HUB_TOKEN,
                    LLM_KEY,
                    OPERATOR_TOKEN,
                    "login-password-0123456789",
                ):
                    for b in blobs:
                        self.assertNotIn(secret, b)
                for argv in s.calls:  # never in argv either
                    self.assertFalse(
                        any(
                            secret in x
                            for x in argv
                            for secret in (HUB_TOKEN, LLM_KEY, OPERATOR_TOKEN)
                        )
                    )

    def test_redact_known_values_and_shapes(self):
        from conformance.runner import redact

        self.assertEqual(redact("Bearer abcdefghijklmnop"), "Bearer [REDACTED]")
        self.assertEqual(redact(f"token={'abc123'}{'def456ghi'}"), "token=[REDACTED]")
        self.assertEqual(
            redact("HUB_TOKEN: denied HTTP 403"), "HUB_TOKEN: denied HTTP 403"
        )
        self.assertEqual(
            redact("x my-secret-value y", ["my-secret-value"]), "x [REDACTED] y"
        )


class TimeBoxTest(Base):
    def test_hanging_check_fails_with_time_box(self):
        s = self.scenario()
        fleet = Fleet(s.fleet_root)
        ctx = Context(
            provider="gcp",
            fleet=fleet,
            runner=s,
            net=s,
            run_id="20261023T000000Z-abcdef",
            report_dir=s.report_dir,
            tenants=[A],
            env={},
        )
        chk = Check("argo-health", "hangs", lambda c, r: time.sleep(5), ())
        t0 = time.monotonic()
        res = cli.run_check(ctx, chk, timeout=1, grace=0)
        self.assertLess(time.monotonic() - t0, 3)
        self.assertEqual(res.status, "FAIL")
        self.assertIn("timed out after 1 s", res.evidence[-1])

    def test_exception_in_a_check_is_a_fail_not_a_crash(self):
        s = self.scenario()
        ctx = Context(
            provider="gcp",
            fleet=Fleet(s.fleet_root),
            runner=s,
            net=s,
            run_id="20261023T000000Z-abcdef",
            report_dir=s.report_dir,
            tenants=[A],
            env={},
        )
        res = cli.run_check(
            ctx, Check("admission", "boom", lambda c, r: 1 / 0, ()), timeout=30
        )
        self.assertEqual(res.status, "FAIL")
        self.assertIn("ZeroDivisionError", res.summary)

    def test_every_external_call_has_a_timeout(self):
        s = self.scenario("azure")
        seen = []
        orig = s.run

        def run(argv, input=None, timeout=60, env=None):
            seen.append(timeout)
            return orig(argv, input=input, timeout=timeout, env=env)

        s.run = run
        s.run_main("--drills")
        self.assertTrue(
            seen and all(isinstance(t, (int, float)) and 0 < t <= 600 for t in seen),
            seen,
        )


if __name__ == "__main__":
    unittest.main()
