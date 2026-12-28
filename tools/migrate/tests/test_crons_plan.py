"""Offline tests for tools/migrate/lib/crons-plan.py (crons.yaml -> openclaw cron argv).

    python3 -m unittest -v tools/migrate/tests/test_crons_plan.py

Covers the optional per-job `account` (channel account id the announce is sent as): validation,
the `--account` argv, and the diff against the live job's delivery.accountId.
"""

import importlib.util
import os
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(os.path.dirname(HERE), "lib", "crons-plan.py")

spec = importlib.util.spec_from_file_location("crons_plan", SCRIPT)
plan_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(plan_mod)

HEAD = "apiVersion: axle.dev/v1\nkind: SpokeCrons\njobs:\n"
JOB = """  - name: nightly-revops
    declarationKey: axle.acme.sales.nightly-revops
    agent: santiago-sales
    cron: "0 3 * * *"
    tz: America/Chicago
    timeoutSeconds: 900
    deliver: mattermost:channel:abc123
    description: nightly revops
    message: Run the nightly RevOps pass and post the summary.
"""


def load(yaml_text):
    with tempfile.NamedTemporaryFile("w", suffix=".yaml", delete=False) as f:
        f.write(HEAD + yaml_text)
    try:
        return plan_mod.load("acme", f.name)
    finally:
        os.unlink(f.name)


def current_for(job, account=None):
    """A live `openclaw cron list --json` row matching `job` exactly."""
    delivery = {"mode": "announce", "channel": "mattermost", "to": "channel:abc123"}
    if account:
        delivery["accountId"] = account
    return {
        "id": "j1",
        "agentId": job["agent"],
        "declarationKey": job["declarationKey"],
        "enabled": True,
        "description": plan_mod.description(job),
        "schedule": {"kind": "cron", "expr": job["cron"], "tz": job["tz"]},
        "payload": {
            "message": job["message"],
            "timeoutSeconds": job["timeoutSeconds"],
            "lightContext": True,
        },
        "delivery": delivery,
    }


class Account(unittest.TestCase):
    def test_absent_account_adds_no_flag(self):
        job = load(JOB)["jobs"][0]
        self.assertIsNone(job["account"])
        self.assertNotIn("--account", plan_mod.add_argv(job))

    def test_account_is_passed_with_announce(self):
        job = load(JOB + "    account: santiago_sales\n")["jobs"][0]
        argv = plan_mod.add_argv(job)
        self.assertIn("--announce", argv)
        self.assertEqual(argv[argv.index("--account") + 1], "santiago_sales")
        edit = plan_mod.add_argv(job, edit_id="j1")
        self.assertEqual(edit[:3], ["cron", "edit", "j1"])
        self.assertEqual(edit[edit.index("--account") + 1], "santiago_sales")

    def test_declaration_key_only_on_add(self):
        # `openclaw cron edit` rejects --declaration-key (brightwire mercury-books-sync, 2026-10-03).
        job = load(JOB)["jobs"][0]
        add = plan_mod.add_argv(job)
        self.assertEqual(add[add.index("--declaration-key") + 1], job["declarationKey"])
        self.assertNotIn("--declaration-key", plan_mod.add_argv(job, edit_id="j1"))

    def test_bad_account_rejected(self):
        for bad in ("Santiago", "a b", "x;rm", "acc.ount"):
            with self.assertRaises(SystemExit):
                load(JOB + f"    account: '{bad}'\n")

    def test_account_without_deliver_rejected(self):
        with self.assertRaises(SystemExit):
            load(
                JOB.replace("mattermost:channel:abc123", "none")
                + "    account: santiago_sales\n"
            )

    def test_same_account_keeps(self):
        p = load(JOB + "    account: santiago_sales\n")
        cur = current_for(p["jobs"][0], account="santiago_sales")
        self.assertEqual([a["op"] for a in plan_mod.actions(p, [cur], False)], ["keep"])

    def test_changed_account_edits(self):
        p = load(JOB + "    account: santiago_sales\n")
        for live in (None, "default"):
            cur = current_for(p["jobs"][0], account=live)
            acts = plan_mod.actions(p, [cur], False)
            self.assertEqual((acts[0]["op"], acts[0]["reason"]), ("edit", "account"))
            self.assertIn("--account", acts[0]["argv"])

    def test_undeclared_account_is_not_compared(self):
        # cron edit cannot clear an account, so an edit here would never converge.
        p = load(JOB)
        cur = current_for(p["jobs"][0], account="santiago_sales")
        self.assertEqual(plan_mod.actions(p, [cur], False)[0]["op"], "keep")


if __name__ == "__main__":
    unittest.main()
