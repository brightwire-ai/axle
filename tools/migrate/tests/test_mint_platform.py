"""mint-platform-secrets.sh --provider azure against the stub az (plan unit A16): idempotent, never prints a value,
Ed25519 pairs that match, and every platform secret a rendered chart asks for is classified."""

import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from migrate_stubs import Harness  # noqa: E402

PLATFORM, ADMIN = "kv-ax1-platform", "kv-ax1-admin"
TERRAFORM = [
    "platform--keycloak--DB-PASSWORD",
    "platform--keycloak--ADMIN-PASSWORD",
    "platform--llm-proxy--DB-PASSWORD",
    "platform--control-api--DB-PASSWORD",
    "platform--hub-boards--PLANKA-DB-PASSWORD",
    "platform--postgres--ADMIN-PASSWORD",
    "platform--keycloak--MICROSOFT-IDP-CLIENT-ID",
    "platform--keycloak--MICROSOFT-IDP-CLIENT-SECRET",
]
RENDER = """apiVersion: external-secrets.io/v1
kind: ExternalSecret
spec:
  data:
    - secretKey: password
      remoteRef:
        key: "platform--keycloak--DB-PASSWORD"
    - secretKey: x
      remoteRef:
        key: "platform--keycloak--example-tenant--MICROSOFT-IDP-CLIENT-ID"
    - secretKey: y
      remoteRef:
        key: platform--mail--SMTP-PASSWORD
"""
CAPI_GITHUB_RENDER = """---
apiVersion: external-secrets.io/v1
kind: ExternalSecret
spec:
  data:
    - secretKey: GITHUB_APP_ID
      remoteRef:
        key: platform--control-api--GITHUB-APP-ID
    - secretKey: GITHUB_APP_INSTALL_ID
      remoteRef:
        key: platform--control-api--GITHUB-APP-INSTALL-ID
    - secretKey: GITHUB_APP_PRIVATE_KEY
      remoteRef:
        key: platform--control-api--GITHUB-APP-PRIVATE-KEY
"""


class MintPlatformTest(unittest.TestCase):
    def setUp(self):
        self.h = Harness(self)
        for n in TERRAFORM:
            self.h.kv_put(PLATFORM, n, "terraform-value")

    def mint(self, *args):
        return self.h.run("mint-platform-secrets.sh", "--provider", "azure", *args)

    def test_mints_every_random_secret_once_and_prints_no_value(self):
        r = self.mint("--report", str(self.h.tmp / "report.md"))
        self.assertEqual(r.returncode, 0, r.stderr)
        for n in (
            "platform--llm-proxy--MASTER-KEY",
            "platform--llm-proxy--SALT-KEY",
            "platform--control-api--HUB-TOKEN",
            "platform--governed-gateway--SIGNING-KEY",
            "platform--governed-gateway--TENANT-TOKENS",
            "platform--hub-agents--GATEWAY-AUTH-TOKEN",
            "platform--hub-boards--PLANKA-SECRET-KEY",
        ):
            self.assertIsNotNone(self.h.kv(PLATFORM, n), n)
        master = self.h.kv(PLATFORM, "platform--llm-proxy--MASTER-KEY")
        self.assertTrue(master.startswith("sk-"))
        self.assertEqual(
            self.h.kv(PLATFORM, "platform--governed-gateway--TENANT-TOKENS"), "{}"
        )
        out = r.stdout + r.stderr + self.h.calls()
        self.assertNotIn(master, out)
        self.assertNotIn("terraform-value", out)
        self.assertIn("axle-name=platform--llm-proxy--MASTER_KEY", self.h.calls())
        report = (self.h.tmp / "report.md").read_text()
        self.assertIn(
            "| `admin--GITHUB_APP_ID` | customer | MISSING (customer:", report
        )
        self.assertIn("| `platform--hub-agents--LLM_PROXY_KEY` | pending |", report)
        # Second run: everything present, nothing rewritten.
        before = {
            p.name: p.read_text() for p in (self.h.tmp / "kv" / PLATFORM).iterdir()
        }
        r = self.mint()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("0 created", r.stderr)
        self.assertEqual(
            before,
            {p.name: p.read_text() for p in (self.h.tmp / "kv" / PLATFORM).iterdir()},
        )

    def test_tenant_jwt_public_key_matches_its_private_half(self):
        self.assertEqual(self.mint().returncode, 0)
        priv = (
            self.h.tmp
            / "kv"
            / PLATFORM
            / "platform--control-api--TENANT-JWT-SIGNING-KEY"
        )
        pub = self.h.kv(PLATFORM, "platform--control-api--TENANT-JWT-PUBLIC-KEY")
        derived = subprocess.run(
            ["openssl", "pkey", "-in", str(priv), "-pubout"],
            capture_output=True,
            text=True,
        ).stdout
        self.assertEqual(pub.strip(), derived.strip())
        self.assertIn("BEGIN PRIVATE KEY", priv.read_text())

    def derived(self, logical_kv_name):
        priv = self.h.tmp / "kv" / PLATFORM / logical_kv_name
        return subprocess.run(
            ["openssl", "pkey", "-in", str(priv), "-pubout"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout

    def test_governed_gateway_public_key_matches_its_signing_key(self):
        # #1210: every MCP server verifies the gateway's tenant-header signature with this public half
        # (governedGateway.signing.publicKeyFromStore). Rendered by the hub chart, so --render classifies it too.
        render = self.h.tmp / "render.yaml"
        render.write_text(
            "apiVersion: external-secrets.io/v1\nkind: ExternalSecret\nspec:\n  data:\n"
            '    - secretKey: public.pem\n      remoteRef:\n        key: "platform--governed-gateway--PUBLIC-KEY"\n'
        )
        r = self.mint("--render", str(render))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("UNCLASSIFIED", r.stderr)
        pub = self.h.kv(PLATFORM, "platform--governed-gateway--PUBLIC-KEY")
        self.assertIn("BEGIN PUBLIC KEY", pub)
        self.assertEqual(
            pub.strip(), self.derived("platform--governed-gateway--SIGNING-KEY").strip()
        )

    def test_public_half_is_derived_for_a_signing_key_minted_without_one(self):
        # EC and the other Azure hubs: the install minted platform--governed-gateway--SIGNING-KEY before the pair existed. The next
        # secrets step derives the public half from that key and leaves the key alone.
        key = self.h.tmp / "existing.pem"
        subprocess.run(
            ["openssl", "genpkey", "-algorithm", "ed25519", "-out", str(key)],
            check=True,
            capture_output=True,
        )
        self.h.kv_put(
            PLATFORM, "platform--governed-gateway--SIGNING-KEY", key.read_text()
        )
        r = self.mint()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("present = platform--governed-gateway--SIGNING_KEY", r.stderr)
        self.assertIn("created = platform--governed-gateway--PUBLIC_KEY", r.stderr)
        self.assertEqual(
            self.h.kv(PLATFORM, "platform--governed-gateway--SIGNING-KEY"),
            key.read_text(),
        )
        self.assertEqual(
            self.h.kv(PLATFORM, "platform--governed-gateway--PUBLIC-KEY").strip(),
            self.derived("platform--governed-gateway--SIGNING-KEY").strip(),
        )
        self.assertNotIn("PRIVATE KEY", r.stdout + r.stderr)

    def test_a_new_signing_key_replaces_a_stale_public_half(self):
        # A public half without its private key matches nothing: the new key's half replaces it.
        self.h.kv_put(PLATFORM, "platform--governed-gateway--PUBLIC-KEY", "stale")
        r = self.mint()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("replacing platform--governed-gateway--PUBLIC_KEY", r.stderr)
        self.assertEqual(
            self.h.kv(PLATFORM, "platform--governed-gateway--PUBLIC-KEY").strip(),
            self.derived("platform--governed-gateway--SIGNING-KEY").strip(),
        )

    def test_missing_terraform_secret_fails(self):
        (self.h.tmp / "kv" / PLATFORM / "platform--keycloak--DB-PASSWORD").unlink()
        r = self.mint()
        self.assertEqual(r.returncode, 3)
        self.assertIn(
            "MISSING (Terraform modules/postgres) = platform--keycloak--DB_PASSWORD",
            r.stderr,
        )

    def test_foundry_key_fallback_is_terraforms(self):
        # Plan unit A10: a Foundry deployment with auth = key; Terraform modules/foundry writes the key.
        render = self.h.tmp / "render.yaml"
        render.write_text(
            RENDER
            + """    - secretKey: FOUNDRY_API_KEY
      remoteRef:
        key: platform--llm-proxy--FOUNDRY-API-KEY
"""
        )
        r = self.mint("--render", str(render))
        self.assertEqual(r.returncode, 3)
        self.assertIn(
            "MISSING (Terraform modules/foundry (a deployment with auth = key)) = platform--llm-proxy--FOUNDRY_API_KEY",
            r.stderr,
        )
        self.h.kv_put(
            PLATFORM, "platform--llm-proxy--FOUNDRY-API-KEY", "terraform-value"
        )
        self.assertIn(
            "present = platform--llm-proxy--FOUNDRY_API_KEY",
            self.mint("--render", str(render)).stderr,
        )

    def test_hub_boards_database_password_is_terraforms(self):
        # Plan unit A1b: Terraform modules/postgres creates planka_hub and its password; no longer pending.
        (
            self.h.tmp / "kv" / PLATFORM / "platform--hub-boards--PLANKA-DB-PASSWORD"
        ).unlink()
        r = self.mint("--report", str(self.h.tmp / "report.md"))
        self.assertEqual(r.returncode, 3)
        self.assertIn(
            "MISSING (Terraform modules/postgres) = platform--hub-boards--PLANKA_DB_PASSWORD",
            r.stderr,
        )
        self.assertNotIn(
            "PLANKA_DB_PASSWORD` | pending", (self.h.tmp / "report.md").read_text()
        )

    def test_rendered_names_are_classified_and_customer_can_be_required(self):
        render = self.h.tmp / "render.yaml"
        render.write_text(RENDER)
        self.h.kv_put(
            PLATFORM,
            "platform--keycloak--example-tenant--MICROSOFT-IDP-CLIENT-ID",
            "tf",
        )
        r = self.mint("--render", str(render))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(
            "MISSING (customer: customer-supplied) = platform--mail--SMTP_PASSWORD",
            r.stderr,
        )
        self.assertEqual(
            self.mint("--render", str(render), "--require-customer").returncode, 3
        )
        render.write_text(
            RENDER.replace(
                "platform--mail--SMTP-PASSWORD", "platform--new-thing--TOKEN"
            )
        )
        r = self.mint("--render", str(render))
        self.assertEqual(r.returncode, 4)
        self.assertIn("= platform--new-thing--TOKEN", r.stderr)
        self.assertIn("UNCLASSIFIED", r.stderr)
        self.assertNotIn("<redacted", r.stderr)

    def test_control_api_litellm_keys_are_pending(self):
        # U17: controlApi.llmProxy / controlApi.spend render these; install hub-keys.sh mints them once llm-proxy runs.
        render = self.h.tmp / "render.yaml"
        render.write_text(
            "apiVersion: external-secrets.io/v1\nkind: ExternalSecret\nspec:\n  data:\n"
            "    - secretKey: LITELLM_ADMIN_KEY\n      remoteRef:\n        key: platform--control-api--LITELLM-ADMIN-KEY\n"
            "    - secretKey: LITELLM_SPEND_KEY\n      remoteRef:\n        key: platform--control-api--LITELLM-SPEND-KEY\n"
        )
        r = self.mint("--render", str(render))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("UNCLASSIFIED", r.stderr)
        self.assertIn("platform--control-api--LITELLM_ADMIN_KEY", r.stderr)
        self.assertIn("platform--control-api--LITELLM_SPEND_KEY", r.stderr)

    def test_hub_seat_control_api_tokens_are_pending(self):
        # An earlier change: a hub-customer hub syncs one Control API token per seat; install hub-keys.sh mints them.
        render = self.h.tmp / "render.yaml"
        render.write_text(
            "apiVersion: external-secrets.io/v1\nkind: ExternalSecret\nspec:\n  data:\n"
            + "".join(
                f"    - secretKey: CONTROL_API_TOKEN_{s}\n      remoteRef:\n        key: platform--hub-agents--CONTROL-API-TOKEN-{s}\n"
                for s in ("MAIN", "ENGINEERING", "REVIEWER")
            )
        )
        r = self.mint("--render", str(render))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("UNCLASSIFIED", r.stderr)
        for s in ("MAIN", "ENGINEERING", "REVIEWER"):
            self.assertIn(f"platform--hub-agents--CONTROL_API_TOKEN_{s}", r.stderr)

    def test_control_api_github_app_is_required_when_rendered(self):
        render = self.h.tmp / "render.yaml"
        render.write_text(RENDER + CAPI_GITHUB_RENDER)
        self.h.kv_put(
            PLATFORM,
            "platform--keycloak--example-tenant--MICROSOFT-IDP-CLIENT-ID",
            "tf",
        )
        r = self.mint(
            "--render", str(render), "--report", str(self.h.tmp / "report.md")
        )
        self.assertEqual(r.returncode, 5, r.stderr)
        self.assertIn("MISSING (customer, required:", r.stderr)
        self.assertIn("= platform--control-api--GITHUB_APP_PRIVATE_KEY", r.stderr)
        self.assertIn(
            "| `platform--control-api--GITHUB_APP_ID` | required |",
            (self.h.tmp / "report.md").read_text(),
        )
        for k in ("ID", "INSTALL-ID", "PRIVATE-KEY"):
            self.h.kv_put(PLATFORM, f"platform--control-api--GITHUB-APP-{k}", "x")
        r = self.mint("--render", str(render))
        self.assertEqual(r.returncode, 0, r.stderr)
        # Not rendered (controlApi.fleet off): not required.
        render.write_text(RENDER)
        self.assertNotIn(
            "GITHUB_APP",
            self.mint("--render", str(render)).stderr.replace("admin--GITHUB_APP", ""),
        )

    def test_dry_run_writes_nothing(self):
        r = self.mint("--dry-run")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIsNone(self.h.kv(PLATFORM, "platform--llm-proxy--MASTER-KEY"))
        self.assertIn("would create", r.stderr)

    def test_gcp_is_refused(self):
        r = self.h.run("mint-platform-secrets.sh", "--provider", "gcp")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("--provider azure is required", r.stderr)


if __name__ == "__main__":
    unittest.main()
