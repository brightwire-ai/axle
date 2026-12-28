import copy
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import microsoft_documents as ms


class DocumentEnrollmentTests(unittest.TestCase):
    def setUp(self):
        self.config = {
            "version": 1,
            "spoke": "example",
            "provider": "microsoft",
            "providerTenantId": "00000000-0000-4000-8000-000000000001",
            "domains": ["example.test"],
            "capabilities": ["documents.read"],
            "roots": [
                {
                    "kind": "sharepoint-site",
                    "id": "example.sharepoint.com:/sites/Approved",
                }
            ],
            "employees": None,
        }
        self.app = None
        self.sp = None
        self.grants = []
        self.trusts = []
        self.permissions = []
        self.writes = []

    def api(self, token, path, method="GET", body=None):
        if method == "POST":
            self.writes.append((path, copy.deepcopy(body)))
            if path == "/applications":
                self.app = {**body, "id": "app-object", "appId": "client-id"}
                return self.app
            if path == "/servicePrincipals":
                self.sp = {"id": "sp-object", **body}
                return self.sp
            if path.endswith("/appRoleAssignments"):
                self.grants.append(body)
                return body
            if path.endswith("/federatedIdentityCredentials"):
                self.trusts.append(body)
                return body
            if path.endswith("/permissions"):
                permission = {**body, "id": "permission-id"}
                self.permissions.append(permission)
                return permission
            self.fail(path)
        if path.startswith("/applications?"):
            return {"value": [self.app] if self.app else []}
        if path.startswith("/servicePrincipals?"):
            if ms.GRAPH_APP in path:
                return {
                    "value": [
                        {
                            "id": "graph-sp",
                            "appRoles": [
                                {
                                    "id": "sites-selected",
                                    "value": "Sites.Selected",
                                    "allowedMemberTypes": ["Application"],
                                }
                            ],
                        }
                    ]
                }
            return {"value": [self.sp] if self.sp else []}
        if path.endswith("/appRoleAssignments"):
            return {"value": self.grants}
        if path.endswith("/oauth2PermissionGrants"):
            return {"value": []}
        if path.endswith("/federatedIdentityCredentials"):
            return {"value": self.trusts}
        if path.endswith("/permissions"):
            self.assertEqual(token, "sites-admin")
            return {"value": self.permissions}
        if path.startswith("/sites/"):
            self.assertEqual(token, "sites-admin")
            return {"id": "approved-site"}
        self.fail(path)

    def run_enroll(self):
        with patch.object(ms, "graph", side_effect=self.api):
            return ms.enroll(
                self.config, "admin", "sites-admin", "123456789012345678901"
            )

    def test_new_reader_and_idempotent_rerun(self):
        result = self.run_enroll()
        self.assertFalse(result["ready"])
        self.assertEqual(result["nativeRoles"], ["Sites.Selected"])
        self.assertEqual(result["sites"][0]["roles"], ["read"])
        self.assertEqual(self.trusts[0]["issuer"], "https://accounts.google.com")
        self.assertEqual(self.trusts[0]["audiences"], ["api://AzureADTokenExchange"])
        count = len(self.writes)
        self.assertEqual(self.run_enroll(), result)
        self.assertEqual(len(self.writes), count)

    def test_never_adopt_unowned_or_changed_manifest_app(self):
        self.run_enroll()
        count = len(self.writes)
        self.app["tags"] = [ms.TAG]
        with self.assertRaisesRegex(ValueError, "unowned"):
            self.run_enroll()
        self.assertEqual(len(self.writes), count)

    def test_reject_additive_grants_and_stored_credentials(self):
        self.run_enroll()
        count = len(self.writes)
        self.grants.append({"resourceId": "graph-sp", "appRoleId": "mail-send"})
        with self.assertRaisesRegex(ValueError, "additive"):
            self.run_enroll()
        self.app["passwordCredentials"] = [{"keyId": "legacy-secret-id"}]
        with self.assertRaisesRegex(ValueError, "stored credentials"):
            self.run_enroll()
        self.assertEqual(len(self.writes), count)

    def test_reject_wrong_federation_and_site_write_grants(self):
        self.run_enroll()
        count = len(self.writes)
        self.trusts[0]["subject"] = "another-workload"
        with self.assertRaisesRegex(ValueError, "federation trust"):
            self.run_enroll()
        self.trusts[0]["subject"] = "123456789012345678901"
        self.permissions[0]["roles"] = ["write"]
        with self.assertRaisesRegex(ValueError, "site permission"):
            self.run_enroll()
        self.assertEqual(len(self.writes), count)

    def test_invalid_manifest_has_no_provider_calls(self):
        self.config["capabilities"].append("mail.send")
        with patch.object(ms, "graph") as api:
            with self.assertRaises(ValueError):
                ms.enroll(self.config, "admin", "sites-admin", "123456789012345678901")
            api.assert_not_called()


if __name__ == "__main__":
    unittest.main()
