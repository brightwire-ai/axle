"""Tests for AX10 axle-kit CLI (PRD hub-admin-assistant-kit 7.6, 9.11, 12.1-12.2, A15, A19, A22)."""

from __future__ import annotations

import hashlib
import json
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent.parent
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import axle_kit  # noqa: E402


def sha256_bytes(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


class AxleKitTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.lib_dir = self.root / "library"
        self.lib_dir.mkdir()
        self.rendered_dir = self.root / "rendered"
        self.rendered_dir.mkdir()
        self.receipts_dir = self.root / "receipts"

        # Create a signed attended action script + action metadata
        self.script_path = self.lib_dir / "actions" / "breakglass-recover" / "run.sh"
        self.script_path.parent.mkdir(parents=True)
        self.script_bytes = b"#!/bin/sh\necho recovered:$AXLE_PARAM_NAMESPACE\nexit 0\n"
        self.script_path.write_bytes(self.script_bytes)
        os.chmod(self.script_path, 0o755)

        self.action_spec = {
            "id": "breakglass-recover",
            "executor": "attended",
            "protected_effect": True,
            "script": "actions/breakglass-recover/run.sh",
            "params": {
                "namespace": {"type": "string", "required": True},
            },
        }
        action_spec_path = (
            self.lib_dir / "actions" / "breakglass-recover" / "action.json"
        )
        action_spec_bytes = json.dumps(self.action_spec, sort_keys=True).encode("utf-8")
        action_spec_path.write_bytes(action_spec_bytes)

        # Operator-local routine script (e.g. weekly memory upload)
        self.op_script = self.lib_dir / "routines" / "memory-upload.sh"
        self.op_script.parent.mkdir(parents=True)
        self.op_script_bytes = b"#!/bin/sh\necho memory-uploaded\nexit 0\n"
        self.op_script.write_bytes(self.op_script_bytes)
        os.chmod(self.op_script, 0o755)

        self.manifest = {
            "version": "1.0.0",
            "files": {
                "actions/breakglass-recover/run.sh": sha256_bytes(self.script_bytes),
                "actions/breakglass-recover/action.json": sha256_bytes(
                    action_spec_bytes
                ),
                "routines/memory-upload.sh": sha256_bytes(self.op_script_bytes),
            },
        }
        self.manifest_path = self.root / "manifest.json"
        self.manifest_path.write_text(json.dumps(self.manifest), encoding="utf-8")

        # Rendered clean config with expected digests
        cfg_file = self.rendered_dir / "config.json"
        cfg_bytes = json.dumps(
            {"hubMcp": "https://mcp.example.test", "responder": "claude"}
        ).encode()
        cfg_file.write_bytes(cfg_bytes)
        self.digests_path = self.root / "digests.json"
        self.digests_path.write_text(
            json.dumps({"config.json": sha256_bytes(cfg_bytes)}), encoding="utf-8"
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_doctor_passes_clean_install_and_fails_on_tampered_digest_or_local_schedule(
        self,
    ) -> None:
        ruleset = self.root / "ruleset.json"
        ruleset.write_text(
            json.dumps(
                {
                    "protectedPathsCovered": True,
                    "requireCodeOwnerReviews": True,
                    "blockForcePush": True,
                    "allowBypass": False,
                }
            ),
            encoding="utf-8",
        )
        clean_env = {
            "USER": "_axle-example",
            "HOME": str(self.root / "runtime-home"),
            "PATH": "/usr/bin:/bin",
        }
        report = axle_kit.run_doctor(
            role="runtime",
            rendered_dir=self.rendered_dir,
            digests_path=self.digests_path,
            library_dir=self.lib_dir,
            manifest_path=self.manifest_path,
            ruleset_path=ruleset,
            env=clean_env,
        )
        self.assertTrue(report["ok"], report)

        # A19/A15: ambient cloud or GitHub credential in runtime env MUST fail doctor!
        bad_env = dict(
            clean_env, GH_TOKEN="ambient-gh-cred", AZURE_CLIENT_SECRET="ambient-az"
        )
        bad_env_report = axle_kit.run_doctor(
            role="runtime",
            rendered_dir=self.rendered_dir,
            digests_path=self.digests_path,
            library_dir=self.lib_dir,
            manifest_path=self.manifest_path,
            env=bad_env,
        )
        self.assertFalse(bad_env_report["ok"])
        env_check = next(
            c for c in bad_env_report["checks"] if c["name"] == "runtime_env_clean"
        )
        self.assertFalse(env_check["ok"])

        # A22: local routine schedule in rendered files MUST fail doctor!
        sched_file = self.rendered_dir / "local-cron.plist"
        sched_file.write_text("<key>StartCalendarInterval</key>", encoding="utf-8")
        sched_report = axle_kit.run_doctor(
            role="runtime",
            rendered_dir=self.rendered_dir,
            digests_path=self.digests_path,
            library_dir=self.lib_dir,
            manifest_path=self.manifest_path,
            env=clean_env,
        )
        self.assertFalse(sched_report["ok"])
        no_sched = next(
            c for c in sched_report["checks"] if c["name"] == "no_local_routine_logic"
        )
        self.assertFalse(no_sched["ok"])
        sched_file.unlink()

        # Tampered rendered file MUST fail digest check!
        (self.rendered_dir / "config.json").write_text(
            '{"tampered":true}', encoding="utf-8"
        )
        tampered_report = axle_kit.run_doctor(
            role="runtime",
            rendered_dir=self.rendered_dir,
            digests_path=self.digests_path,
            library_dir=self.lib_dir,
            manifest_path=self.manifest_path,
            env=clean_env,
        )
        self.assertFalse(tampered_report["ok"])
        dig = next(
            c for c in tampered_report["checks"] if c["name"] == "rendered_digests"
        )
        self.assertFalse(dig["ok"])

    def test_run_attended_refuses_runtime_user_and_tampered_script_and_reconciles_offline_receipt(
        self,
    ) -> None:
        # Runtime user MUST be refused for attended actions (PRD 7.6)
        with self.assertRaises(axle_kit.AxleKitError):
            axle_kit.run_attended(
                action_id="breakglass-recover",
                params={"namespace": "axle-hub"},
                library_dir=self.lib_dir,
                manifest_path=self.manifest_path,
                receipts_dir=self.receipts_dir,
                role="runtime",
                operator_user="_axle-example",
            )

        # Unknown / missing params refused before execution
        with self.assertRaises(axle_kit.AxleKitError):
            axle_kit.run_attended(
                action_id="breakglass-recover",
                params={"extra": "bad"},
                library_dir=self.lib_dir,
                manifest_path=self.manifest_path,
                receipts_dir=self.receipts_dir,
                role="operator",
                operator_user="hub-operator",
            )

        # Hub-down recovery drill: succeeds offline and writes 0600 local receipt with reconciled=False
        receipt = axle_kit.run_attended(
            action_id="breakglass-recover",
            params={"namespace": "axle-hub"},
            plan_id="plan-recover-1",
            library_dir=self.lib_dir,
            manifest_path=self.manifest_path,
            receipts_dir=self.receipts_dir,
            role="operator",
            operator_user="hub-operator",
            reconcile_fn=lambda _rec: (_ for _ in ()).throw(
                ConnectionError("hub unreachable")
            ),
        )
        self.assertEqual(receipt["exitCode"], 0)
        self.assertEqual(receipt["reconciled"], False)
        self.assertEqual(receipt["planId"], "plan-recover-1")
        receipt_file = self.receipts_dir / f"{receipt['receiptId']}.json"
        self.assertTrue(receipt_file.exists())
        mode = stat.S_IMODE(receipt_file.stat().st_mode)
        self.assertEqual(mode, 0o600)

        # Hub recovers -> reconcile_receipts sends the offline receipt and marks reconciled=True
        reconciled_payloads = []
        summary = axle_kit.reconcile_receipts(
            receipts_dir=self.receipts_dir,
            reconcile_fn=lambda rec: reconciled_payloads.append(rec),
        )
        self.assertEqual(summary["reconciled"], 1)
        self.assertEqual(summary["failed"], 0)
        self.assertEqual(len(reconciled_payloads), 1)
        saved = json.loads(receipt_file.read_text(encoding="utf-8"))
        self.assertTrue(saved["reconciled"])

        # Tampered library script MUST be refused (PRD 7.6: verify digest against signed library!)
        self.script_path.write_bytes(b"#!/bin/sh\necho pwned\n")
        with self.assertRaises(axle_kit.AxleKitError):
            axle_kit.run_attended(
                action_id="breakglass-recover",
                params={"namespace": "axle-hub"},
                library_dir=self.lib_dir,
                manifest_path=self.manifest_path,
                receipts_dir=self.receipts_dir,
                role="operator",
                operator_user="hub-operator",
            )

    def test_operator_tick_claims_only_operator_local_rows_and_refuses_runtime_user(
        self,
    ) -> None:
        # Runtime user refused
        with self.assertRaises(axle_kit.AxleKitError):
            axle_kit.run_operator_tick(
                role="runtime",
                operator_user="_axle-example",
                library_dir=self.lib_dir,
                manifest_path=self.manifest_path,
                fetch_rows_fn=lambda: [],
                ack_fn=lambda _row_id, _action: None,
            )

        rows = [
            {
                "id": "row-mention-1",
                "kind": "mention",
                "caps": {
                    "execution": "operator-local",
                    "script": "routines/memory-upload.sh",
                },
            },
            {
                "id": "row-routine-normal",
                "kind": "routine",
                "routine": "release-watch",
                "caps": {
                    "execution": "restricted",
                    "script": "routines/memory-upload.sh",
                },
            },
            {
                "id": "row-routine-oplocal",
                "kind": "routine",
                "routine": "memory-upload",
                "caps": {
                    "execution": "operator-local",
                    "script": "routines/memory-upload.sh",
                },
            },
        ]
        acks: list[tuple[str, str]] = []
        result = axle_kit.run_operator_tick(
            role="operator",
            operator_user="hub-operator",
            library_dir=self.lib_dir,
            manifest_path=self.manifest_path,
            fetch_rows_fn=lambda: rows,
            ack_fn=lambda row_id, action: acks.append((row_id, action)),
        )
        self.assertEqual(result["processed"], ["row-routine-oplocal"])
        self.assertEqual(result["skipped"], ["row-mention-1", "row-routine-normal"])
        self.assertEqual(
            acks,
            [("row-routine-oplocal", "ack"), ("row-routine-oplocal", "handled")],
        )

    def test_adversarial_inputs_fail_closed(self) -> None:
        # Reject file:// and remote plaintext http:// hub URLs; accept https and loopback
        with self.assertRaises(axle_kit.AxleKitError):
            axle_kit._validate_hub_url("file:///etc/passwd")
        with self.assertRaises(axle_kit.AxleKitError):
            axle_kit._validate_hub_url("http://hub.example.test")
        self.assertEqual(
            axle_kit._validate_hub_url("https://hub.example.test/"),
            "https://hub.example.test",
        )
        self.assertEqual(
            axle_kit._validate_hub_url("http://127.0.0.1:8080/"),
            "http://127.0.0.1:8080",
        )

        # Reject path-traversal receiptId
        with self.assertRaises(axle_kit.AxleKitError):
            axle_kit._write_receipt_0600(
                self.receipts_dir, {"receiptId": "../../escape"}
            )

        # Corrupt JSON in digests or ruleset fails closed in doctor without raising
        bad_digests = self.root / "bad-digests.json"
        bad_digests.write_text("{not valid json", encoding="utf-8")
        bad_ruleset = self.root / "bad-ruleset.json"
        bad_ruleset.write_text("[]", encoding="utf-8")
        report = axle_kit.run_doctor(
            role="runtime",
            rendered_dir=self.rendered_dir,
            digests_path=bad_digests,
            ruleset_path=bad_ruleset,
            env={"PATH": "/usr/bin:/bin"},
        )
        self.assertFalse(report["ok"])
        by_name = {c["name"]: c for c in report["checks"]}
        self.assertFalse(by_name["rendered_digests"]["ok"])
        self.assertFalse(by_name["ruleset_evidence"]["ok"])

        # CLI main() exits 1 on failing doctor check
        rc = axle_kit.main(
            [
                "doctor",
                "--role",
                "runtime",
                "--rendered-dir",
                str(self.rendered_dir),
                "--digests",
                str(bad_digests),
            ]
        )
        self.assertEqual(rc, 1)

    def test_install_renders_clean_launchdaemon_and_passes_doctor(self) -> None:
        install_dir = self.root / "installed-kit"
        summary = axle_kit.run_install(
            slug="example",
            hub_mcp_url="https://mcp.example.test",
            harness="claude-code",
            out_dir=install_dir,
        )
        self.assertEqual(summary["runtimeUser"], "_axle-example")
        plist = install_dir / "com.brightwire.axle-assistant.example.plist"
        config = install_dir / "config.json"
        digests = install_dir / "digests.json"
        self.assertTrue(plist.is_file())
        self.assertTrue(config.is_file())
        self.assertTrue(digests.is_file())
        plist_text = plist.read_text(encoding="utf-8")
        self.assertIn("_axle-example", plist_text)
        self.assertNotIn("StartCalendarInterval", plist_text)
        cfg = json.loads(config.read_text(encoding="utf-8"))
        self.assertEqual(cfg["restrictedSession"], "required")
        self.assertTrue(cfg["cleanEnv"])

        # Rendered config.json MUST load cleanly into axle_assistant.load_config!
        import axle_assistant

        loaded = axle_assistant.load_config(config)
        self.assertEqual(loaded["restrictedSession"], "required")
        self.assertEqual(loaded["cleanEnv"], True)

        # Doctor MUST pass immediately on freshly installed files (A15, A22)
        report = axle_kit.run_doctor(
            role="runtime",
            rendered_dir=install_dir,
            digests_path=digests,
            env={"USER": "_axle-example", "PATH": "/usr/bin:/bin"},
        )
        self.assertTrue(report["ok"], report)

    def test_poller_handles_plan_finished_and_ak_d6_turns_minutes_cap(self) -> None:
        import axle_assistant

        self.assertEqual(
            axle_assistant.work_kind({"kind": "plan.finished"}), "plan.finished"
        )
        cfg_off = axle_assistant.load_config_dict(
            {
                "mcpBase": "https://mcp.example.test",
                "tokenCommand": ["echo", "tok"],
                "responder": "claude-1",
                "harness": [
                    "claude",
                    "-p",
                    "--append-system-prompt-file",
                    "prompt.md",
                ],
                "restrictedSession": "off",
            }
        )
        cfg_req = axle_assistant.load_config_dict(
            {
                "mcpBase": "https://mcp.example.test",
                "tokenCommand": ["echo", "tok"],
                "responder": "cursor-1",
                "harness": [
                    "cursor-agent",
                    "-p",
                    "--append-system-prompt-file",
                    "prompt.md",
                ],
                "budgetFlag": None,
                "turnsFlag": "--max-turns",
                "restrictedSession": "required",
            }
        )
        self.assertEqual(
            axle_assistant.wait_kinds(cfg_off),
            "mention,routine,event,turn,issue.watch",
        )
        self.assertEqual(
            axle_assistant.wait_kinds(cfg_req),
            "mention,routine,event,turn,issue.watch,plan.finished",
        )

        # plan.finished row swaps prompt and populates AXLE_PLAN_* env vars (both ordinary and workflow metadata)
        pf_row = {
            "id": "row-pf-1",
            "postId": "plan-finished:plan-42:done",
            "kind": "plan.finished",
            "source": "workflow",
            "executor": "workflow",
            "reason": "workflow_succeeded",
            "runId": "9001",
            "caps": {
                "source": "workflow",
                "executor": "workflow",
                "planId": "plan-42",
                "n": 7,
                "actionId": "aks-rollout-restart",
                "state": "done",
                "repo": "example-org/example-fleet",
                "workflow": "adopt-release.yml",
                "prNumber": 55,
                "prUrl": "https://evil.example.test/ignored",
                "turns": 12,
            },
        }
        argv_pf = axle_assistant.harness_argv(cfg_req, ["plan_list"], pf_row)
        prompt_idx = argv_pf.index("--append-system-prompt-file") + 1
        self.assertTrue(argv_pf[prompt_idx].endswith("plan-finished.md"), argv_pf)
        env_pf = axle_assistant.mention_env(cfg_req, pf_row)
        self.assertEqual(env_pf["AXLE_WORK_KIND"], "plan.finished")
        self.assertEqual(env_pf["AXLE_WORK_SOURCE"], "workflow")
        self.assertEqual(env_pf["AXLE_PLAN_EXECUTOR"], "workflow")
        self.assertEqual(env_pf["AXLE_WORK_REASON"], "workflow_succeeded")
        self.assertEqual(env_pf["AXLE_RUN_ID"], "9001")
        self.assertEqual(env_pf["AXLE_PLAN_ID"], "plan-42")
        self.assertEqual(env_pf["AXLE_PLAN_NUMBER"], "7")
        self.assertEqual(env_pf["AXLE_PLAN_ACTION_ID"], "aks-rollout-restart")
        self.assertEqual(env_pf["AXLE_PLAN_STATE"], "done")
        self.assertEqual(env_pf["AXLE_PLAN_REPO"], "example-org/example-fleet")
        self.assertEqual(env_pf["AXLE_PLAN_WORKFLOW"], "adopt-release.yml")
        self.assertEqual(env_pf["AXLE_PLAN_PR_NUMBER"], "55")
        self.assertEqual(
            env_pf["AXLE_PLAN_PR_URL"],
            "https://github.com/example-org/example-fleet/pull/55",
        )
        self.assertEqual(env_pf["AXLE_CAP_TURNS"], "12")

        # AK-D6: harness without budgetFlag enforces turnsFlag + minutes cap on routine rows
        routine_row = {
            "id": "row-rt-1",
            "kind": "routine",
            "routine": "release-watch",
            "caps": {"usd_per_run": 0.5, "minutes": 10, "turns": 15},
        }
        argv_rt = axle_assistant.harness_argv(cfg_req, ["plan_record"], routine_row)
        self.assertIn("--max-turns", argv_rt)
        self.assertEqual(argv_rt[argv_rt.index("--max-turns") + 1], "15")

        # Harness without budgetFlag OR turnsFlag still refuses capped routine with CapError
        cfg_nocap = dict(cfg_req, turnsFlag=None)
        with self.assertRaises(axle_assistant.CapError):
            axle_assistant.harness_argv(cfg_nocap, ["plan_record"], routine_row)


if __name__ == "__main__":
    unittest.main()
