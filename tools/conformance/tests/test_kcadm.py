"""kcadm login keeps the admin password off argv and does not interpolate the realm into sh -c."""

import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from conformance.checks.edge import _kcadm_brokers  # noqa: E402
from conformance.runner import CmdResult  # noqa: E402

REALM = "client-example-tenant; echo pwned"


class _Ctx:
    def __init__(self):
        self.calls = []

    def kubectl(self, *args, input=None, timeout=60):
        self.calls.append(args)
        return CmdResult(args, 0, "microsoft,true\n", "")


class KcadmExecTest(unittest.TestCase):
    def test_password_stays_off_argv_and_realm_is_a_separate_argument(self):
        ctx = _Ctx()
        brokers = _kcadm_brokers(ctx, "platform", "keycloak-0", REALM)
        self.assertEqual(brokers, {"microsoft": True})
        self.assertEqual(len(ctx.calls), 1)
        argv = ctx.calls[0]
        joined = " ".join(argv)
        self.assertNotIn("--password", joined)
        self.assertNotIn(REALM, argv[argv.index("-c") + 1] if "-c" in argv else joined)
        self.assertIn(REALM, argv)
        script = argv[argv.index("-c") + 1]
        self.assertNotIn("/tmp/kcadm-conf-", script)
        self.assertIn("mktemp", script)
        self.assertTrue(
            "KC_CLI_PASSWORD" in script or "stdin" in script.lower(),
            script,
        )
