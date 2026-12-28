import copy
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import google_documents as gd


class GoogleDocumentsTests(unittest.TestCase):
    def setUp(self):
        self.config = {
            "version": 1,
            "spoke": "example",
            "provider": "google",
            "providerTenantId": "C012345",
            "domains": ["example.test"],
            "capabilities": ["documents.read"],
            "roots": [{"kind": "shared-drive", "id": "approved"}],
            "employees": None,
        }
        self.reader = "reader@example-project.iam.gserviceaccount.com"
        self.permissions = []
        self.writes = []
        self.manage = True
        self.paginated = False

    def api(self, token, path, method="GET", body=None):
        self.assertEqual(token, "admin")
        self.assertIn("useDomainAdminAccess=true", path)
        if path.startswith("/drives/"):
            return {
                "id": path.split("/")[2].split("?")[0],
                "capabilities": {"canManageMembers": self.manage},
            }
        self.assertIn("supportsAllDrives=true", path)
        if method == "POST":
            self.assertIn("sendNotificationEmail=false", path)
            self.writes.append(copy.deepcopy(body))
            result = {"id": "permission", **body}
            self.permissions.append(result)
            return result
        return {
            "permissions": self.permissions,
            **({"nextPageToken": "more"} if self.paginated else {}),
        }

    def run_enroll(self):
        with patch.object(gd, "drive", side_effect=self.api):
            return gd.enroll(self.config, "admin", self.reader)

    def test_reader_without_delegation_and_idempotent_rerun(self):
        result = self.run_enroll()
        self.assertFalse(result["ready"])
        self.assertEqual(result["delegation"], "none")
        self.assertEqual(
            result["scopes"], ["https://www.googleapis.com/auth/drive.readonly"]
        )
        self.assertEqual(result, self.run_enroll())
        self.assertEqual(
            self.writes,
            [{"type": "user", "role": "reader", "emailAddress": self.reader}],
        )

    def test_refuse_elevated_existing_binding(self):
        self.permissions = [
            {
                "id": "unexpected",
                "emailAddress": self.reader,
                "type": "user",
                "role": "writer",
            }
        ]
        with self.assertRaisesRegex(ValueError, "unexpected existing binding"):
            self.run_enroll()
        self.assertEqual(self.writes, [])

    def test_incomplete_inventory_or_non_admin_root_cannot_mutate(self):
        self.paginated = True
        with self.assertRaisesRegex(ValueError, "paginated"):
            self.run_enroll()
        self.paginated = False
        self.manage = False
        with self.assertRaisesRegex(ValueError, "administrable"):
            self.run_enroll()
        self.assertEqual(self.writes, [])

    def test_preflight_all_roots_before_any_membership_write(self):
        self.config["roots"].append({"kind": "shared-drive", "id": "z-forbidden"})

        def api(token, path, method="GET", body=None):
            if path.startswith("/drives/z-forbidden"):
                raise RuntimeError("Drive GET failed HTTP 404")
            return self.api(token, path, method, body)

        with patch.object(gd, "drive", side_effect=api):
            with self.assertRaises(RuntimeError):
                gd.enroll(self.config, "admin", self.reader)
        self.assertEqual(self.writes, [])

    def test_invalid_manifest_or_identity_cannot_call_provider(self):
        for config, reader in [
            (self.config, "employee@example.test"),
            ({**self.config, "capabilities": ["mail.send"]}, self.reader),
        ]:
            with patch.object(gd, "drive") as api:
                with self.assertRaises(ValueError):
                    gd.enroll(config, "admin", reader)
                api.assert_not_called()


if __name__ == "__main__":
    unittest.main()
