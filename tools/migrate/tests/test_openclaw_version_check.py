"""Offline repro & unit tests for openclaw_version_check.py (#2583).

Verifies tenant-acceptance rejects unsupported or unknown observed OpenClaw runtimes even when the
chart declaration looks supported, accepts image-only pin upgrades and supported rollbacks, and
rejects stale sidecar reports that disagree with the running gateway package metadata.
"""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import openclaw_version_check as check  # noqa: E402


class OpenClawVersionCheckTest(unittest.TestCase):
    def test_image_only_pin_upgrade_passes_when_observed_supported_and_consistent(self):
        res = check.evaluate(
            sidecar_status={
                "openclawVersion": "2026.10.35",
                "observedOpenclawVersion": "2026.10.35",
                "chartOpenclawVersion": "2026.9.5",
                "openclawVersionSource": "gateway-rpc",
            },
            gateway_version="2026.10.35",
        )
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["observedVersion"], "2026.10.35")
        self.assertEqual(res["chartVersion"], "2026.9.5")

    def test_missing_version_source_fails_even_when_chart_is_supported(self):
        res = check.evaluate(
            sidecar_status={
                "openclawVersion": "unknown",
                "observedOpenclawVersion": "unknown",
                "chartOpenclawVersion": "2026.9.5",
                "openclawVersionSource": "unknown",
            },
            gateway_version="",
        )
        self.assertFalse(res["ok"], res)
        self.assertEqual(res["observedVersion"], "unknown")
        self.assertTrue(
            any("unknown" in e.lower() for e in res["errors"]), res["errors"]
        )

    def test_stale_sidecar_reporting_chart_value_disagreeing_with_gateway_package_fails(
        self,
    ):
        res = check.evaluate(
            sidecar_status={
                "openclawVersion": "2026.9.5",
                "observedOpenclawVersion": "2026.9.5",
                "chartOpenclawVersion": "2026.9.5",
            },
            gateway_version="2026.10.35",
        )
        self.assertFalse(res["ok"], res)
        self.assertTrue(
            any("disagrees" in e or "mismatch" in e for e in res["errors"]),
            res["errors"],
        )

    def test_sidecar_reporting_unknown_while_gateway_package_present_fails(self):
        res = check.evaluate(
            sidecar_status={
                "openclawVersion": "unknown",
                "observedOpenclawVersion": "unknown",
                "chartOpenclawVersion": "2026.9.5",
                "openclawVersionSource": "unknown",
            },
            gateway_version="2026.10.35",
        )
        self.assertFalse(res["ok"], res)
        self.assertTrue(
            any("unknown" in e.lower() for e in res["errors"]), res["errors"]
        )

    def test_rollback_to_supported_older_version_passes(self):
        res = check.evaluate(
            sidecar_status={
                "openclawVersion": "2026.9.5",
                "observedOpenclawVersion": "2026.9.5",
                "chartOpenclawVersion": "2026.10.35",
                "openclawVersionSource": "gateway-package",
            },
            gateway_version="2026.9.5",
        )
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["observedVersion"], "2026.9.5")
        self.assertEqual(res["chartVersion"], "2026.10.35")

    def test_unsupported_observed_runtime_rejected_even_when_chart_default_looks_supported(
        self,
    ):
        for bad in (
            "2026.8.0",
            "2026.9.4",
            "2027.0.0",
            "2027.0.0-rc.1",
            "2026.10.35-rc.1",
        ):
            with self.subTest(bad=bad):
                res = check.evaluate(
                    sidecar_status={
                        "openclawVersion": bad,
                        "observedOpenclawVersion": bad,
                        "chartOpenclawVersion": "2026.9.5",
                        "openclawVersionSource": "gateway-rpc",
                    },
                    gateway_version=bad,
                )
                self.assertFalse(res["ok"], res)
                self.assertTrue(any(bad in e for e in res["errors"]), res["errors"])

    def test_semver_prerelease_and_malformed_or_clauses_fail_closed(self):
        self.assertFalse(check.satisfies_range("2027.0.0-rc.1", ">=2026.9.5 <2027.0.0"))
        self.assertFalse(
            check.satisfies_range("2026.10.35-rc.1", ">=2026.9.5 <2027.0.0")
        )
        self.assertTrue(
            check.satisfies_range("2026.10.35-rc.2", ">=2026.10.35-rc.1 <2027.0.0")
        )
        self.assertFalse(
            check.satisfies_range("2027.0.0-rc.1", ">=2026.10.35-rc.1 <2027.0.0")
        )
        self.assertFalse(check.satisfies_range("2026.10.35", "bad || >=2026.9.5"))
        self.assertFalse(check.satisfies_range("2026.10.35", ">=2026.9.5 || bad"))
        self.assertFalse(check.satisfies_range("2026.10.35", ">=2026.9.5 || "))
        self.assertFalse(check.satisfies_range("2026.10.35", " || >=2026.9.5"))

    def test_require_sidecar_observed_rejects_healthz_fallback_and_legacy_sidecar(self):
        # Empty /healthz-like status fails closed when sidecar is present.
        healthz_only = check.evaluate(
            sidecar_status={"ok": True},
            gateway_version="2026.10.35",
            require_sidecar_observed=True,
        )
        self.assertFalse(healthz_only["ok"], healthz_only)
        self.assertTrue(
            any("observedOpenclawVersion" in e for e in healthz_only["errors"]),
            healthz_only["errors"],
        )

        # Un-upgraded sidecar reporting only legacy openclawVersion fails when require_sidecar_observed=True.
        legacy_same = check.evaluate(
            sidecar_status={"openclawVersion": "2026.10.35"},
            gateway_version="2026.10.35",
            require_sidecar_observed=True,
        )
        self.assertFalse(legacy_same["ok"], legacy_same)
        self.assertTrue(
            any("observedOpenclawVersion" in e for e in legacy_same["errors"]),
            legacy_same["errors"],
        )

        # Conflicting legacy sidecar openclawVersion fails even without require_sidecar_observed.
        legacy_conflict = check.evaluate(
            sidecar_status={"openclawVersion": "2026.9.5"},
            gateway_version="2026.10.35",
        )
        self.assertFalse(legacy_conflict["ok"], legacy_conflict)
        self.assertTrue(
            any("disagree" in e for e in legacy_conflict["errors"]),
            legacy_conflict["errors"],
        )

    def test_cli_exit_codes(self):
        with tempfile.TemporaryDirectory() as tmp:
            ok_st = Path(tmp) / "ok.json"
            ok_st.write_text(
                json.dumps(
                    {
                        "openclawVersion": "2026.10.35",
                        "observedOpenclawVersion": "2026.10.35",
                        "chartOpenclawVersion": "2026.9.5",
                        "openclawVersionSource": "gateway-rpc",
                    }
                )
            )
            self.assertEqual(
                check.main(
                    ["--sidecar-status", str(ok_st), "--gateway-version", "2026.10.35"]
                ),
                0,
            )
            bad_st = Path(tmp) / "bad.json"
            bad_st.write_text(
                json.dumps(
                    {
                        "openclawVersion": "2026.8.0",
                        "observedOpenclawVersion": "2026.8.0",
                        "chartOpenclawVersion": "2026.9.5",
                        "openclawVersionSource": "gateway-rpc",
                    }
                )
            )
            self.assertEqual(
                check.main(
                    ["--sidecar-status", str(bad_st), "--gateway-version", "2026.8.0"]
                ),
                1,
            )


if __name__ == "__main__":
    unittest.main()
