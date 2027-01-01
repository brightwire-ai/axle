"""Hub second factor in generated fleets: admin.hubSecondFactor -> hub identity provider postBrokerLogin."""

import pathlib
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))
from fleetlib import yamlio  # noqa: E402
from test_new_fleet import ANSWERS, install_block, run  # noqa: E402


class HubSecondFactorTest(unittest.TestCase):
    def setUp(self):
        self.work = pathlib.Path(tempfile.mkdtemp())

    def generate(self, second_factor=None, dest=None):
        answers = yamlio.loads(ANSWERS.read_text())
        if second_factor is not None:
            answers["admin"]["hubSecondFactor"] = second_factor
        path = self.work / f"answers-{second_factor}.yaml"
        path.write_text(yamlio.dumps(answers))
        dest = dest or self.work / f"fleet-{second_factor}"
        proc = run(dest, answers_path=path)
        return proc, dest

    def hub(self, dest):
        return install_block(dest / "hub/values.yaml")

    def idp(self, dest):
        hub_realm = self.hub(dest)["keycloak"]["realmBootstrap"]["hubRealm"]
        return hub_realm["identityProviders"][0]

    def test_default_is_unchanged(self):
        proc, dest = self.generate()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("postBrokerLogin", self.idp(dest))
        self.assertIs(self.hub(dest)["admin"]["mfaRequired"], False)

    def test_explicit_none_is_unchanged(self):
        proc, dest = self.generate("none")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("postBrokerLogin", self.idp(dest))
        self.assertIs(self.hub(dest)["admin"]["mfaRequired"], False)

    def test_opt_in_mfa(self):
        proc, dest = self.generate("mfa")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.idp(dest).get("postBrokerLogin"), "mfa")
        hub_realm = self.hub(dest)["keycloak"]["realmBootstrap"]["hubRealm"]
        self.assertEqual(
            hub_realm["browserLogin"],
            {"mode": "sso-only", "identityProvider": "microsoft"},
        )
        self.assertIs(self.hub(dest)["admin"]["mfaRequired"], False)
        self.assertIs(
            self.hub(dest)["controlApi"]["operator"]["mfa"]["required"], False
        )

    def test_opt_in_otp(self):
        proc, dest = self.generate("otp")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.idp(dest).get("postBrokerLogin"), "otp")
        self.assertIs(self.hub(dest)["admin"]["mfaRequired"], False)
        self.assertIs(
            self.hub(dest)["controlApi"]["operator"]["mfa"]["required"], False
        )

    def test_unknown_value_is_refused(self):
        proc, _ = self.generate("totp")
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("hubSecondFactor", proc.stderr + proc.stdout)

    def test_rerun_is_noop_and_opting_back_out_removes_it(self):
        proc, dest = self.generate("mfa")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        values = dest / "hub/values.yaml"
        text = values.read_text()
        proc2, _ = self.generate("mfa", dest=dest)
        self.assertEqual(proc2.returncode, 0, proc2.stderr)
        self.assertEqual(values.read_text(), text)
        proc3, _ = self.generate(dest=dest)
        self.assertEqual(proc3.returncode, 0, proc3.stderr)
        self.assertNotIn("postBrokerLogin", self.idp(dest))
        self.assertIs(self.hub(dest)["admin"]["mfaRequired"], False)
