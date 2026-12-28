import sys
import unittest
from pathlib import Path

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from twenty_auth_guard import check_spoke, check_tree, microsoft_slugs

HOST = "acme-crm.axle.example.com"
GOOD_TWENTY = f"""
  - name: twenty
    enabled: true
    values:
      twenty:
        auth:
          microsoft:
            enabled: true
            clientIdKey: TWENTY_MICROSOFT_CLIENT_ID
            clientSecretKey: TWENTY_MICROSOFT_CLIENT_SECRET
        extraEnv:
          - name: AUTH_MICROSOFT_APIS_CALLBACK_URL
            value: https://{HOST}/auth/microsoft-apis/get-access-token
      module:
        hostname: {HOST}
"""
PLANKA = """
  - name: planka
    enabled: true
    values:
      module:
        hostname: acme-boards.axle.example.com
"""
# A first attempt: the Microsoft block under planka, nothing under twenty.
PLANKA_WITH_AUTH = (
    PLANKA
    + """      auth:
        microsoft:
          enabled: true
          clientIdKey: TWENTY_MICROSOFT_CLIENT_ID
          clientSecretKey: TWENTY_MICROSOFT_CLIENT_SECRET
"""
)
BARE_TWENTY = f"""
  - name: twenty
    enabled: true
    values:
      module:
        hostname: {HOST}
"""


def doc(*entries):
    return yaml.safe_load("modules:" + "".join(entries))


class TwentyAuthGuardTest(unittest.TestCase):
    def test_working_shape_passes(self):
        self.assertEqual(check_spoke("acme", doc(PLANKA, GOOD_TWENTY), True), [])

    def test_pr786_bug_fails(self):
        errs = check_spoke("acme", doc(PLANKA_WITH_AUTH, BARE_TWENTY), True)
        self.assertTrue(
            any("module 'planka' carries Twenty sign-in settings" in e for e in errs),
            errs,
        )
        self.assertTrue(
            any("auth.microsoft.enabled is not set" in e for e in errs), errs
        )

    def test_twenty_env_under_other_module_fails(self):
        bad = (
            PLANKA
            + "      extraEnv:\n        - name: AUTH_MICROSOFT_APIS_CALLBACK_URL\n          value: x\n"
        )
        errs = check_spoke("acme", doc(bad, GOOD_TWENTY), True)
        self.assertTrue(any("module 'planka'" in e for e in errs), errs)

    def test_auth_outside_twenty_key_fails(self):
        bad = BARE_TWENTY + "      auth:\n        microsoft:\n          enabled: true\n"
        errs = check_spoke("acme", doc(bad), False)
        self.assertTrue(
            any("twenty entry has sign-in settings at values.auth" in e for e in errs),
            errs,
        )

    def test_microsoft_spoke_without_block_fails(self):
        errs = check_spoke("acme", doc(BARE_TWENTY), True)
        self.assertTrue(any("is not set" in e for e in errs), errs)

    def test_explicit_opt_out_passes(self):
        opt_out = (
            BARE_TWENTY
            + "      twenty:\n        auth:\n          microsoft:\n            enabled: false\n"
        )
        self.assertEqual(check_spoke("acme", doc(opt_out), True), [])

    def test_disabled_twenty_on_microsoft_spoke_passes(self):
        self.assertEqual(
            check_spoke(
                "acme",
                doc(BARE_TWENTY.replace("enabled: true", "enabled: false")),
                True,
            ),
            [],
        )

    def test_non_microsoft_spoke_without_block_passes(self):
        self.assertEqual(check_spoke("acme", doc(BARE_TWENTY), False), [])

    def test_google_twenty_passes(self):
        google = (
            BARE_TWENTY
            + "      twenty:\n        auth:\n          google:\n            enabled: true\n"
        )
        self.assertEqual(check_spoke("acme", doc(google), False), [])

    def test_missing_apis_callback_fails(self):
        no_env = GOOD_TWENTY.replace("        extraEnv:\n", "        extraEnvX:\n")
        errs = check_spoke("acme", doc(no_env), True)
        self.assertTrue(
            any("lacks AUTH_MICROSOFT_APIS_CALLBACK_URL" in e for e in errs), errs
        )

    def test_apis_callback_for_another_spoke_fails(self):
        wrong = GOOD_TWENTY.replace(
            f"https://{HOST}/auth/microsoft-apis",
            "https://other-crm.axle.example.com/auth/microsoft-apis",
        )
        errs = check_spoke("acme", doc(wrong), True)
        self.assertTrue(any("expected 'https://acme-crm" in e for e in errs), errs)

    def test_wrong_explicit_callback_fails(self):
        wrong = GOOD_TWENTY.replace(
            "            enabled: true\n",
            "            enabled: true\n            callbackUrl: https://x/auth/microsoft/redirect\n",
            1,
        )
        errs = check_spoke("acme", doc(wrong), True)
        self.assertTrue(any("callbackUrl" in e for e in errs), errs)

    def test_microsoft_slugs(self):
        hub = yaml.safe_load("""
keycloak:
  realmBootstrap:
    tenantRealms:
      - slug: a
        identityProviders:
          - {alias: microsoft, providerId: microsoft, enabled: true}
      - slug: b
        identityProviders:
          - {alias: google, providerId: google}
      - slug: c
        identityProviders:
          - {alias: microsoft, providerId: microsoft, enabled: false}
      - slug: d
        clients: []
""")
        self.assertEqual(microsoft_slugs(hub), {"a"})

    def test_repository_tree_passes(self):
        root = Path(__file__).resolve().parents[2]
        self.assertEqual(check_tree(root), [])


if __name__ == "__main__":
    unittest.main()
