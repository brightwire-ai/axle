"""tools/customer/github-apps.py: contract loading, exact paginated repo checks, --content-repo, --only, and --check drift mode."""

import contextlib
import importlib.util
import io
import json
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOL = HERE.parent / "github-apps.py"
CONTRACT_FILE = HERE.parents[2] / "schemas" / "github-deployment-apps.v1.json"


def load():
    spec = importlib.util.spec_from_file_location("github_apps", TOOL)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class Args:
    repository = "acme/fleet"
    name_prefix = "Acme Axle"
    port = 8791
    public_url = "http://127.0.0.1:8791"
    inputs = ""
    content_repo = []
    only = None
    json = False


class ContractAndScopeTest(unittest.TestCase):
    def setUp(self):
        self.mod = load()

    def test_loads_canonical_contract_with_actions_write_and_fleet_only_argocd(self):
        contract = json.loads(CONTRACT_FILE.read_text(encoding="utf-8"))
        self.assertEqual(
            self.mod.APPS["argocd"]["permissions"],
            contract["apps"]["argocd"]["requiredPermissions"],
        )
        self.assertEqual(
            self.mod.APPS["argocd"]["permissions"],
            {"contents": "read", "metadata": "read"},
        )
        self.assertEqual(
            self.mod.APPS["control-api"]["permissions"],
            contract["apps"]["control-api"]["requiredPermissions"],
        )
        self.assertEqual(
            self.mod.APPS["control-api"]["permissions"]["actions"], "write"
        )
        self.assertEqual(self.mod.APPS["control-api"]["permissions"]["issues"], "read")

    def test_content_repo_same_org_only_and_excluded_from_argocd(self):
        extra = self.mod.normalize_content_repos(
            "acme/fleet", ["acme/content", "Acme/Content", "acme/docs"]
        )
        self.assertEqual(extra, ["acme/content", "acme/docs"])
        self.assertEqual(
            self.mod.expected_repos_for("argocd", "acme/fleet", extra),
            ["acme/fleet"],
        )
        self.assertEqual(
            self.mod.expected_repos_for("control-api", "acme/fleet", extra),
            ["acme/fleet", "acme/content", "acme/docs"],
        )
        with self.assertRaises(ValueError):
            self.mod.normalize_content_repos("acme/fleet", ["other/content"])
        with self.assertRaises(ValueError):
            self.mod.normalize_content_repos("acme/fleet", ["bad-repo"])

    def test_only_restricts_selected_kinds(self):
        self.assertEqual(self.mod.selected_kinds(None), ["argocd", "control-api"])
        self.assertEqual(self.mod.selected_kinds("control-api"), ["control-api"])
        self.assertEqual(self.mod.selected_kinds("argocd"), ["argocd"])
        with self.assertRaises(ValueError):
            self.mod.selected_kinds("unknown")

    def test_contract_scope_and_schema_version_are_authoritative(self):
        import tempfile

        custom_contract = {
            "schemaVersion": "1",
            "apps": {
                "argocd": {
                    "scope": "fleet-and-content",
                    "repositorySelection": "selected",
                }
            },
        }
        self.assertEqual(
            self.mod.expected_repos_for(
                "argocd", "acme/fleet", ["acme/content"], contract=custom_contract
            ),
            ["acme/fleet", "acme/content"],
        )
        with tempfile.NamedTemporaryFile("w", suffix=".json") as tf:
            json.dump({"schemaVersion": "99", "apps": {}}, tf)
            tf.flush()
            with self.assertRaises(RuntimeError) as caught:
                self.mod.load_contract(Path(tf.name))
            self.assertIn("unsupported", str(caught.exception))

    def test_secret_names_derived_from_contract_prefix_and_json_requires_check(self):
        self.assertEqual(
            self.mod.APPS["argocd"]["secrets"]["id"], ("admin--GITHUB-APP-ID", None)
        )
        self.assertEqual(
            self.mod.APPS["control-api"]["secrets"]["id"],
            (
                "platform--control-api--GITHUB-APP-ID",
                "platform--control-api--GITHUB_APP_ID",
            ),
        )
        self.assertEqual(
            self.mod.APPS["control-api"]["secrets"]["webhook"],
            (
                "platform--control-api--GITHUB-WEBHOOK-SECRET",
                "platform--control-api--GITHUB_WEBHOOK_SECRET",
            ),
        )
        custom = self.mod._build_app_secrets(
            "control-api", {"secretPrefix": "platform--custom-api--GITHUB-APP"}
        )
        self.assertEqual(
            custom["pem"],
            (
                "platform--custom-api--GITHUB-APP-PRIVATE-KEY",
                "platform--custom-api--GITHUB_APP_PRIVATE_KEY",
            ),
        )
        import sys

        old_argv = sys.argv
        try:
            sys.argv = [
                "github-apps.py",
                "acme/fleet",
                "--inputs",
                "/no/such.json",
                "--json",
            ]
            err = io.StringIO()
            with contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as cm:
                self.mod.main()
            self.assertEqual(cm.exception.code, 2)
            self.assertIn("--json requires --check", err.getvalue())
        finally:
            sys.argv = old_argv


class PaginationTest(unittest.TestCase):
    def setUp(self):
        self.mod = load()

    def test_paginates_past_first_page_and_detects_extra_repo_on_page_2(self):
        page1 = [{"full_name": f"acme/repo-{i:03d}"} for i in range(100)]
        page2 = [{"full_name": "acme/repo-100"}]

        def http(method, url, token=None, body=None, bearer=True):
            import urllib.parse

            page_num = int(
                urllib.parse.parse_qs(urllib.parse.urlparse(url).query)["page"][0]
            )
            if page_num == 1:
                return 200, {"total_count": 101, "repositories": page1}
            if page_num == 2:
                return 200, {"total_count": 101, "repositories": page2}
            raise AssertionError(url)

        self.mod.http = http
        repos, total = self.mod.list_installation_repos("tok")
        self.assertEqual(total, 101)
        self.assertEqual(len(repos), 101)
        self.assertIn("acme/repo-100", repos)

    def test_truncated_pagination_fails_closed(self):
        full_page = [{"full_name": f"acme/repo-{i:03d}"} for i in range(100)]

        def http(method, url, token=None, body=None, bearer=True):
            return 200, {"total_count": 500, "repositories": full_page}

        self.mod.http = http
        with self.assertRaises(RuntimeError) as caught:
            self.mod.list_installation_repos("tok", max_pages=2)
        self.assertIn("truncated", str(caught.exception))

    def test_empty_whitespace_or_malformed_repo_name_fails_closed(self):
        for bad_name in ("", "   ", "noslash", "acme/..", "../fleet"):

            def http(method, url, token=None, body=None, bearer=True, _n=bad_name):
                return 200, {"repositories": [{"full_name": _n}]}

            self.mod.http = http
            with self.assertRaises(RuntimeError) as caught:
                self.mod.list_installation_repos("tok")
            self.assertIn("invalid repo name", str(caught.exception))

    def test_invalid_total_count_fails_closed(self):
        for bad_total in ("1", -1, True):

            def http(method, url, token=None, body=None, bearer=True, _t=bad_total):
                return 200, {"total_count": _t, "repositories": []}

            self.mod.http = http
            with self.assertRaises(RuntimeError) as caught:
                self.mod.list_installation_repos("tok")
            self.assertIn("invalid total_count", str(caught.exception))


class CheckDriftModeTest(unittest.TestCase):
    FAKE_PEM = "-----BEGIN PRIVATE KEY-----\nSECRET_PEM_MATERIAL_XYZ\n-----END PRIVATE KEY-----\n"
    FAKE_TOKEN = "ghs_superSecretInstallToken1234567890"

    def setUp(self):
        self.mod = load()
        self.mod.app_jwt = lambda app_id, _pem: f"jwt-{app_id}"

    def _stub_vault(self, values):
        def run(cmd, **_kwargs):
            name = cmd[cmd.index("--name") + 1]

            class Result:
                pass

            res = Result()
            if name in values:
                res.returncode = 0
                res.stdout = values[name]
                res.stderr = ""
            else:
                res.returncode = 3
                res.stdout = ""
                res.stderr = "SecretNotFound"
            return res

        self.mod.subprocess.run = run

    def _vault_defaults(self):
        return {
            "admin--GITHUB-APP-ID": "101\n",
            "admin--GITHUB-APP-INSTALL-ID": "201\n",
            "admin--GITHUB-APP-PRIVATE-KEY": self.FAKE_PEM,
            "platform--control-api--GITHUB-APP-ID": "102\n",
            "platform--control-api--GITHUB-APP-INSTALL-ID": "202\n",
            "platform--control-api--GITHUB-APP-PRIVATE-KEY": self.FAKE_PEM,
        }

    def _stub_github(
        self, *, install_map, repo_pages_map, slug_map=None, app_id_override=None
    ):
        slug_map = slug_map or {"/app": "acme-app"}
        self.revoked_tokens = []

        def http(method, url, token=None, body=None, bearer=True):
            if method == "DELETE" and url.endswith("/installation/token"):
                self.revoked_tokens.append(token)
                return 204, None
            if url.endswith("/app"):
                if app_id_override is not None:
                    aid = app_id_override.get("id")
                else:
                    aid = int(token.removeprefix("jwt-"))
                body = {"slug": slug_map.get("slug", "acme-control-api")}
                if aid is not None:
                    body["id"] = aid
                return 200, body
            for iid, inst in install_map.items():
                if url.endswith(f"/app/installations/{iid}"):
                    return 200, inst
                if url.endswith(f"/app/installations/{iid}/access_tokens"):
                    return 201, {"token": f"{self.FAKE_TOKEN}_{iid}"}
            if "/installation/repositories" in url:
                import urllib.parse

                iid = token.rsplit("_", 1)[1]
                pages = repo_pages_map[iid]
                page_num = int(
                    urllib.parse.parse_qs(urllib.parse.urlparse(url).query)["page"][0]
                )
                return 200, pages[page_num - 1]
            raise AssertionError(url)

        self.mod.http = http

    def _compliant_perms(self, kind, issues_level="read"):
        if kind == "argocd":
            return {"contents": "read", "metadata": "read"}
        return {
            "contents": "write",
            "pull_requests": "write",
            "metadata": "read",
            "checks": "read",
            "statuses": "read",
            "issues": issues_level,
            "actions": "write",
        }

    def test_check_compliant_two_apps_passes_and_allows_issues_write(self):
        self._stub_vault(self._vault_defaults())
        self._stub_github(
            install_map={
                "201": {
                    "account": {"login": "acme"},
                    "repository_selection": "selected",
                    "suspended_at": None,
                    "permissions": self._compliant_perms("argocd"),
                },
                "202": {
                    "account": {"login": "acme"},
                    "repository_selection": "selected",
                    "suspended_at": None,
                    "permissions": self._compliant_perms(
                        "control-api", issues_level="write"
                    ),
                },
            },
            repo_pages_map={
                "201": [
                    {"total_count": 1, "repositories": [{"full_name": "acme/fleet"}]}
                ],
                "202": [
                    {
                        "total_count": 2,
                        "repositories": [
                            {"full_name": "acme/fleet"},
                            {"full_name": "acme/content"},
                        ],
                    }
                ],
            },
        )
        args = Args()
        args.content_repo = ["acme/content"]
        args.json = True
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = self.mod.run_check(
                args, {"admin": "kv-admin", "platform": "kv-platform"}
            )
        self.assertEqual(rc, 0)
        payload = json.loads(out.getvalue())
        self.assertTrue(payload["ok"])
        self.assertNotIn("SECRET_PEM_MATERIAL_XYZ", out.getvalue())
        self.assertNotIn(self.FAKE_TOKEN, out.getvalue())

    def test_check_detects_missing_actions_write_and_forbidden_permission(self):
        self._stub_vault(self._vault_defaults())
        perms = self._compliant_perms("control-api")
        del perms["actions"]
        perms["administration"] = "write"
        self._stub_github(
            install_map={
                "202": {
                    "account": {"login": "acme"},
                    "repository_selection": "selected",
                    "suspended_at": None,
                    "permissions": perms,
                }
            },
            repo_pages_map={
                "202": [
                    {"total_count": 1, "repositories": [{"full_name": "acme/fleet"}]}
                ]
            },
        )
        args = Args()
        args.only = "control-api"
        args.json = True
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = self.mod.run_check(
                args, {"admin": "kv-admin", "platform": "kv-platform"}
            )
        self.assertEqual(rc, 1)
        app = json.loads(out.getvalue())["apps"][0]
        self.assertFalse(app["ok"])
        self.assertEqual(app["missing_permissions"], {"actions": "write"})
        self.assertEqual(app["forbidden_permissions"], {"administration": "write"})
        self.assertIn(
            "https://github.com/organizations/acme/settings/apps/acme-control-api/permissions",
            app["fix_urls"]["permissions_settings"],
        )
        self.assertIn(
            "https://github.com/organizations/acme/settings/installations/202",
            app["fix_urls"]["installation_settings"],
        )

    def test_check_detects_all_selection_suspended_and_page_2_extra_repo(self):
        self._stub_vault(self._vault_defaults())
        page1 = [{"full_name": "acme/fleet"}] + [
            {"full_name": f"acme/r-{i:03d}"} for i in range(99)
        ]
        page2 = [{"full_name": "acme/sneaky-extra"}]
        self._stub_github(
            install_map={
                "202": {
                    "account": {"login": "acme"},
                    "repository_selection": "all",
                    "suspended_at": "2026-01-01T00:00:00Z",
                    "permissions": self._compliant_perms("control-api"),
                }
            },
            repo_pages_map={
                "202": [
                    {"total_count": 101, "repositories": page1},
                    {"total_count": 101, "repositories": page2},
                ]
            },
        )
        args = Args()
        args.only = "control-api"
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = self.mod.run_check(
                args, {"admin": "kv-admin", "platform": "kv-platform"}
            )
        self.assertEqual(rc, 1)
        text = out.getvalue()
        self.assertIn("[DRIFT] control-api", text)
        self.assertIn("suspended", text)
        self.assertIn("acme/sneaky-extra", text)
        self.assertNotIn("SECRET_PEM_MATERIAL_XYZ", text)
        self.assertNotIn(self.FAKE_TOKEN, text)

    def test_check_aborts_before_token_mint_on_wrong_org(self):
        self._stub_vault(self._vault_defaults())
        called_urls = []

        def http(method, url, token=None, body=None, bearer=True):
            called_urls.append((method, url))
            if url.endswith("/app"):
                return 200, {"id": 102, "slug": "acme-control-api"}
            if url.endswith("/app/installations/202"):
                return 200, {
                    "account": {"login": "other-org"},
                    "repository_selection": "selected",
                    "suspended_at": None,
                    "permissions": self._compliant_perms("control-api"),
                }
            raise AssertionError(f"must not call {method} {url} on org mismatch")

        self.mod.http = http
        args = Args()
        args.only = "control-api"
        args.json = True
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = self.mod.run_check(
                args, {"admin": "kv-admin", "platform": "kv-platform"}
            )
        self.assertEqual(rc, 1)
        app = json.loads(out.getvalue())["apps"][0]
        self.assertFalse(app["ok"])
        self.assertEqual(app["actual_repos"], [])
        self.assertNotIn("installation_settings", app["fix_urls"])
        self.assertTrue(any("other-org" in e for e in app["errors"]))
        self.assertFalse(any("access_tokens" in u for _, u in called_urls))
        self.assertFalse(any("installation/repositories" in u for _, u in called_urls))

    def test_check_missing_secret_and_never_leaks_pem_on_jwt_error(self):
        vault = self._vault_defaults()
        del vault["admin--GITHUB-APP-PRIVATE-KEY"]
        self._stub_vault(vault)

        def boom(*_a, **_k):
            raise RuntimeError(f"failed with {self.FAKE_PEM} and {self.FAKE_TOKEN}")

        self.mod.app_jwt = boom
        args = Args()
        args.json = True
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = self.mod.run_check(
                args, {"admin": "kv-admin", "platform": "kv-platform"}
            )
        self.assertEqual(rc, 1)
        raw = out.getvalue()
        self.assertIn("admin--GITHUB-APP-PRIVATE-KEY", raw)
        self.assertNotIn("SECRET_PEM_MATERIAL_XYZ", raw)
        self.assertNotIn(self.FAKE_TOKEN, raw)
        self.assertIn("[redacted", raw)

    def test_check_only_argocd_does_not_require_platform_vault_secrets(self):
        vault = {
            "admin--GITHUB-APP-ID": "101",
            "admin--GITHUB-APP-INSTALL-ID": "201",
            "admin--GITHUB-APP-PRIVATE-KEY": self.FAKE_PEM,
        }
        self._stub_vault(vault)
        self._stub_github(
            install_map={
                "201": {
                    "account": {"login": "acme"},
                    "repository_selection": "selected",
                    "suspended_at": None,
                    "permissions": self._compliant_perms("argocd"),
                }
            },
            repo_pages_map={
                "201": [
                    {"total_count": 1, "repositories": [{"full_name": "acme/fleet"}]}
                ]
            },
        )
        args = Args()
        args.only = "argocd"
        args.content_repo = ["acme/content"]
        with contextlib.redirect_stdout(io.StringIO()):
            rc = self.mod.run_check(
                args, {"admin": "kv-admin", "platform": "kv-platform"}
            )
        self.assertEqual(rc, 0)
        self.assertEqual(self.revoked_tokens, [f"{self.FAKE_TOKEN}_201"])

    def test_check_fails_when_get_app_id_mismatches_or_is_missing(self):
        self._stub_vault(self._vault_defaults())
        for override, expected_substr in (
            ({"id": 999}, "expected '102'"),
            ({"id": None}, "expected '102'"),
            ({"id": "102"}, "expected '102'"),
            ({"id": True}, "expected '102'"),
        ):
            self._stub_github(
                install_map={},
                repo_pages_map={},
                app_id_override=override,
            )
            args = Args()
            args.only = "control-api"
            args.json = True
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = self.mod.run_check(
                    args, {"admin": "kv-admin", "platform": "kv-platform"}
                )
            self.assertEqual(rc, 1)
            app = json.loads(out.getvalue())["apps"][0]
            self.assertFalse(app["ok"])
            self.assertTrue(any(expected_substr in e for e in app["errors"]))

    def test_check_mints_and_revokes_installation_token_even_on_error(self):
        self._stub_vault(self._vault_defaults())
        self.revoked_tokens = []

        def http(method, url, token=None, body=None, bearer=True):
            if method == "DELETE" and url.endswith("/installation/token"):
                self.revoked_tokens.append(token)
                return 204, None
            if url.endswith("/app"):
                return 200, {"id": 102, "slug": "acme-control-api"}
            if url.endswith("/app/installations/202"):
                return 200, {
                    "account": {"login": "acme"},
                    "repository_selection": "selected",
                    "suspended_at": None,
                    "permissions": self._compliant_perms("control-api"),
                }
            if url.endswith("/app/installations/202/access_tokens"):
                return 201, {"token": f"{self.FAKE_TOKEN}_202"}
            if "/installation/repositories" in url:
                return 500, {"message": "boom"}
            raise AssertionError(url)

        self.mod.http = http
        args = Args()
        args.only = "control-api"
        with contextlib.redirect_stdout(io.StringIO()):
            rc = self.mod.run_check(
                args, {"admin": "kv-admin", "platform": "kv-platform"}
            )
        self.assertEqual(rc, 1)
        self.assertEqual(self.revoked_tokens, [f"{self.FAKE_TOKEN}_202"])

    def test_check_fails_when_token_revocation_fails_or_raises(self):
        self._stub_vault(self._vault_defaults())
        for revoke_mode in ("http_500", "raise"):

            def http(method, url, token=None, body=None, bearer=True, _m=revoke_mode):
                if method == "DELETE" and url.endswith("/installation/token"):
                    if _m == "raise":
                        raise RuntimeError(f"revoke failed for {token}")
                    return 500, {"message": "server error"}
                if url.endswith("/app"):
                    return 200, {"id": 102, "slug": "acme-control-api"}
                if url.endswith("/app/installations/202"):
                    return 200, {
                        "account": {"login": "acme"},
                        "repository_selection": "selected",
                        "suspended_at": None,
                        "permissions": self._compliant_perms("control-api"),
                    }
                if url.endswith("/app/installations/202/access_tokens"):
                    return 201, {"token": f"{self.FAKE_TOKEN}_202"}
                if "/installation/repositories" in url:
                    return 200, {
                        "total_count": 1,
                        "repositories": [{"full_name": "acme/fleet"}],
                    }
                raise AssertionError(url)

            self.mod.http = http
            args = Args()
            args.only = "control-api"
            args.json = True
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = self.mod.run_check(
                    args, {"admin": "kv-admin", "platform": "kv-platform"}
                )
            self.assertEqual(rc, 1)
            raw = out.getvalue()
            self.assertNotIn(self.FAKE_TOKEN, raw)
            app = json.loads(raw)["apps"][0]
            self.assertFalse(app["ok"])
            self.assertTrue(any("revoke" in e for e in app["errors"]))

    def test_check_rejects_malformed_permission_values_and_non_object_payload(self):
        self._stub_vault(self._vault_defaults())
        for perms, check_fn in (
            (
                {**self._compliant_perms("control-api"), "administration": None},
                lambda a: "administration" in a["forbidden_permissions"],
            ),
            (
                {**self._compliant_perms("control-api"), "unknown_flag": 123},
                lambda a: "unknown_flag" in a["excess_permissions"],
            ),
            (
                ["not-a-dict"],
                lambda a: any("not an object" in e for e in a["errors"]),
            ),
        ):
            self._stub_github(
                install_map={
                    "202": {
                        "account": {"login": "acme"},
                        "repository_selection": "selected",
                        "suspended_at": None,
                        "permissions": perms,
                    }
                },
                repo_pages_map={
                    "202": [
                        {
                            "total_count": 1,
                            "repositories": [{"full_name": "acme/fleet"}],
                        }
                    ]
                },
            )
            args = Args()
            args.only = "control-api"
            args.json = True
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = self.mod.run_check(
                    args, {"admin": "kv-admin", "platform": "kv-platform"}
                )
            self.assertEqual(rc, 1)
            app = json.loads(out.getvalue())["apps"][0]
            self.assertFalse(app["ok"])
            self.assertTrue(check_fn(app), msg=f"unexpected app result: {app}")

    def test_check_handles_malformed_account_payload_cleanly(self):
        self._stub_vault(self._vault_defaults())
        for bad_account in ("not-a-dict", {"login": 123}, {"login": None}, None):
            self._stub_github(
                install_map={
                    "202": {
                        "account": bad_account,
                        "repository_selection": "selected",
                        "suspended_at": None,
                        "permissions": self._compliant_perms("control-api"),
                    }
                },
                repo_pages_map={
                    "202": [
                        {
                            "total_count": 1,
                            "repositories": [{"full_name": "acme/fleet"}],
                        }
                    ]
                },
            )
            args = Args()
            args.only = "control-api"
            args.json = True
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = self.mod.run_check(
                    args, {"admin": "kv-admin", "platform": "kv-platform"}
                )
            self.assertEqual(rc, 1)
            app = json.loads(out.getvalue())["apps"][0]
            self.assertFalse(app["ok"])
            self.assertTrue(any("expected 'acme'" in e for e in app["errors"]))

    def test_redirect_handler_refuses_3xx(self):
        import urllib.error
        import urllib.request

        handler = self.mod._NoRedirectHandler()
        req = urllib.request.Request("https://api.github.com/app")
        with self.assertRaises(urllib.error.HTTPError) as caught:
            handler.redirect_request(
                req, None, 302, "Found", {}, "https://evil.example/steal"
            )
        self.assertEqual(caught.exception.code, 302)
        caught.exception.close()

    def test_check_handles_transport_and_non_json_errors_with_valid_json_output(self):
        import urllib.error

        self._stub_vault(self._vault_defaults())
        for err_factory in (
            lambda: urllib.error.URLError(f"boom {self.FAKE_TOKEN}"),
            lambda: TimeoutError(f"timed out {self.FAKE_PEM}"),
            lambda: RuntimeError(f"invalid JSON response {self.FAKE_TOKEN}"),
        ):

            def http(method, url, token=None, body=None, bearer=True, _ef=err_factory):
                raise _ef()

            self.mod.http = http
            args = Args()
            args.only = "control-api"
            args.json = True
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = self.mod.run_check(
                    args, {"admin": "kv-admin", "platform": "kv-platform"}
                )
            self.assertEqual(rc, 1)
            raw = out.getvalue()
            self.assertNotIn(self.FAKE_TOKEN, raw)
            self.assertNotIn("SECRET_PEM_MATERIAL_XYZ", raw)
            payload = json.loads(raw)
            self.assertFalse(payload["ok"])
            self.assertTrue(payload["apps"][0]["errors"])

    def test_http_turns_non_json_200_and_urlerror_into_redacted_runtime_error(self):
        import urllib.error

        class FakeResp:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *_a):
                return False

            def read(self):
                return f"not-json {self.FAKE_TOKEN}".encode()

        FakeResp.FAKE_TOKEN = self.FAKE_TOKEN
        orig_open = self.mod._OPENER.open
        try:
            self.mod._OPENER.open = lambda *_a, **_k: FakeResp()
            with self.assertRaises(RuntimeError) as caught:
                self.mod.http("GET", "https://api.github.com/app", self.FAKE_TOKEN)
            self.assertIn("invalid JSON response", str(caught.exception))
            self.assertNotIn(self.FAKE_TOKEN, str(caught.exception))

            def raise_url(*_a, **_k):
                raise urllib.error.URLError(f"conn reset {self.FAKE_TOKEN}")

            self.mod._OPENER.open = raise_url
            with self.assertRaises(RuntimeError) as caught:
                self.mod.http("GET", "https://api.github.com/app", self.FAKE_TOKEN)
            self.assertIn("request failed", str(caught.exception))
            self.assertNotIn(self.FAKE_TOKEN, str(caught.exception))
        finally:
            self.mod._OPENER.open = orig_open


class GithubAppsSelectionTest(unittest.TestCase):
    def setUp(self):
        self.mod = load()
        self.mod.app_jwt = lambda *_a, **_k: "jwt"
        self.flow = self.mod.Flow(
            Args(), {"admin": "kv-admin", "platform": "kv-platform"}, (42, 7)
        )
        self.flow.apps["argocd"] = {
            "id": 1,
            "slug": "acme-axle-argo-cd",
            "pem": "/no/such.pem",
        }

    def script(self, selection, names, total=None, permissions=None, suspended_at=None):
        if permissions is None:
            permissions = {"contents": "read", "metadata": "read"}

        def http(method, url, token=None, body=None, bearer=True):
            if method == "DELETE" and url.endswith("/installation/token"):
                return 204, None
            if url.endswith("/app/installations"):
                return 200, [
                    {
                        "id": 9,
                        "repository_selection": selection,
                        "suspended_at": suspended_at,
                        "permissions": permissions,
                        "account": {"login": "acme"},
                    }
                ]
            if url.endswith("/access_tokens"):
                return 201, {"token": "installation-token"}
            if "/installation/repositories" in url:
                return 200, {
                    "total_count": len(names) if total is None else total,
                    "repositories": [{"full_name": n} for n in names],
                }
            raise AssertionError(url)

        self.mod.http = http

    def test_all_repositories_is_refused_and_names_the_configure_page(self):
        self.script("all", ["acme/fleet", "acme/other"])
        with self.assertRaises(RuntimeError) as caught:
            self.flow.find_installation("argocd")
        self.assertIn(
            "https://github.com/organizations/acme/settings/installations/9",
            str(caught.exception),
        )
        self.assertEqual(
            self.flow.configure["argocd"],
            "https://github.com/organizations/acme/settings/installations/9",
        )
        self.assertIn("Configure: only acme/fleet", self.mod.page(self.flow))

    def test_selected_with_an_extra_repository_is_refused(self):
        self.script("selected", ["acme/fleet", "acme/content"])
        with self.assertRaises(RuntimeError):
            self.flow.find_installation("argocd")

    def test_selected_on_only_the_fleet_repository_returns_the_installation(self):
        self.script("selected", ["Acme/Fleet"])
        self.assertEqual(self.flow.find_installation("argocd"), 9)
        self.assertNotIn("argocd", self.flow.configure)

    def test_selected_with_missing_or_excess_permissions_is_refused(self):
        self.script(
            "selected",
            ["acme/fleet"],
            permissions={
                "contents": "read",
                "metadata": "read",
                "administration": "write",
            },
        )
        with self.assertRaises(RuntimeError) as caught:
            self.flow.find_installation("argocd")
        self.assertIn("forbidden administration: write", str(caught.exception))
        self.assertIn(
            "https://github.com/organizations/acme/settings/apps/acme-axle-argo-cd/permissions",
            str(caught.exception),
        )

        self.flow.apps["control-api"] = {
            "id": 2,
            "slug": "acme-axle-control-api",
            "pem": "/no/such.pem",
        }
        self.script(
            "selected",
            ["acme/fleet"],
            permissions={
                "contents": "write",
                "pull_requests": "write",
                "metadata": "read",
                "checks": "read",
                "statuses": "read",
                "issues": "read",
            },
        )
        with self.assertRaises(RuntimeError) as caught:
            self.flow.find_installation("control-api")
        self.assertIn("missing actions: write", str(caught.exception))

    def test_suspended_installation_is_refused(self):
        self.script("selected", ["acme/fleet"], suspended_at="2026-01-01T00:00:00Z")
        with self.assertRaises(RuntimeError) as caught:
            self.flow.find_installation("argocd")
        self.assertIn("suspended", str(caught.exception))

    def test_install_url_preselects_the_repository(self):
        url = self.flow.install_url("acme-axle-argo-cd")
        self.assertIn("target_id=42", url)
        self.assertIn("repository_ids[]=7", url)
        self.assertNotIn("suggested_target_id", url)

    def test_install_url_includes_content_repos_for_control_api_only(self):
        args = Args()
        args.content_repo = ["acme/content", "acme/docs"]
        flow = self.mod.Flow(
            args,
            {"admin": "kv-admin", "platform": "kv-platform"},
            (42, 7),
            extra_repo_ids={"acme/content": 8, "acme/docs": 9},
        )
        try:
            argocd_url = flow.install_url("acme-axle-argo-cd", kind="argocd")
            self.assertIn("repository_ids[]=7", argocd_url)
            self.assertNotIn("repository_ids[]=8", argocd_url)
            self.assertNotIn("repository_ids[]=9", argocd_url)

            control_url = flow.install_url("acme-axle-control-api", kind="control-api")
            self.assertIn("repository_ids[]=7", control_url)
            self.assertIn("repository_ids[]=8", control_url)
            self.assertIn("repository_ids[]=9", control_url)
        finally:
            flow.cleanup()


class ManifestWebhookTest(unittest.TestCase):
    def setUp(self):
        self.mod = load()
        args = Args()
        args.webhook_url = "https://hooks.example.test"
        self.flow = self.mod.Flow(
            args, {"admin": "kv-admin", "platform": "kv-platform"}, (42, 7)
        )

    def tearDown(self):
        self.flow.cleanup()

    def test_control_api_manifest_sets_the_hook_and_minimal_issue_permission(self):
        manifest = self.flow.manifest("control-api")
        self.assertEqual(
            manifest["hook_attributes"],
            {"url": "https://hooks.example.test/api/github/webhooks", "active": True},
        )
        self.assertEqual(
            manifest["default_events"], ["issues", "issue_comment", "pull_request"]
        )
        self.assertEqual(manifest["default_permissions"]["issues"], "read")
        self.assertEqual(manifest["default_permissions"]["pull_requests"], "write")
        self.assertNotIn("webhook_secret", manifest)

    def test_without_a_url_the_control_api_hook_stays_inactive(self):
        self.flow.webhook_url = ""
        manifest = self.flow.manifest("control-api")
        self.assertFalse(manifest["hook_attributes"]["active"])
        self.assertEqual(
            manifest["default_events"], ["issues", "issue_comment", "pull_request"]
        )

    def test_argocd_manifest_does_not_subscribe(self):
        manifest = self.flow.manifest("argocd")
        self.assertEqual(manifest["default_events"], [])
        self.assertFalse(manifest["hook_attributes"]["active"])
        self.assertNotIn("issues", manifest["default_permissions"])

    def test_webhook_url_rejects_a_user_or_a_query_and_preserves_reconciled_paths(self):
        with self.assertRaises(ValueError):
            self.mod.normalize_webhook_url("https://user:pw@hooks.example.test/hook")
        with self.assertRaises(ValueError):
            self.mod.normalize_webhook_url(
                "https://hooks.example.test/hook?token=secret"
            )
        self.assertEqual(
            self.mod.normalize_webhook_url(
                "https://hooks.example.test/api/github/webhooks"
            ),
            "https://hooks.example.test/api/github/webhooks",
        )
        self.assertEqual(
            self.mod.normalize_webhook_url(
                "https://hooks.example.test/api/hooks/github"
            ),
            "https://hooks.example.test/api/hooks/github",
        )

    def test_conversion_secret_is_stored_once_and_not_logged(self):
        secret = "whsec-" + ("a" * 24)
        client_secret = "cs-" + ("b" * 24)
        client_id = "Iv1.example-client"
        pem = "-----BEGIN PRIVATE KEY-----\nMII\n-----END PRIVATE KEY-----\n"

        def http(method, url, token=None, body=None, bearer=True):
            return 201, {
                "id": 9,
                "slug": "example-control-api",
                "pem": pem,
                "webhook_secret": secret,
                "client_id": client_id,
                "client_secret": client_secret,
            }

        self.mod.http = http
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.flow.convert("control-api", "one-time-code")
        logged = err.getvalue()
        self.assertNotIn(secret, logged)
        self.assertNotIn(client_secret, logged)
        self.assertNotIn(client_id, logged)
        self.assertNotIn("PRIVATE KEY", logged)
        self.assertNotIn(secret, self.flow.status["control-api"])
        app = self.flow.apps["control-api"]
        self.assertEqual(app["webhook_secret"], secret)
        self.assertEqual(app["client_id"], client_id)

        existing = set()
        seen = []

        def run(cmd, **_kwargs):
            seen.append(list(cmd))

            class Result:
                stderr = ""

            result = Result()
            if "show" in cmd:
                name = cmd[cmd.index("--name") + 1]
                result.returncode = 0 if name in existing else 3
                result.stdout = (
                    f"/subscriptions/example/{name}" if name in existing else ""
                )
                return result
            result.returncode = 0
            result.stdout = ""
            return result

        self.mod.subprocess.run = run
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.flow.store("control-api", 11)
        logged = err.getvalue()
        flat = " ".join(" ".join(cmd) for cmd in seen)
        self.assertNotIn(secret, flat)
        self.assertNotIn(client_secret, flat)
        self.assertNotIn(secret, logged)
        self.assertNotIn(client_secret, logged)
        self.assertTrue(any("secret" in cmd and "set" in cmd for cmd in seen))
        written = [
            path.read_text()
            for path in Path(self.flow.work).iterdir()
            if path.is_file()
        ]
        self.assertIn(secret, written)
        self.assertNotIn(client_secret, "".join(written))
        existing.update(
            cmd[cmd.index("--name") + 1]
            for cmd in seen
            if "set" in cmd and "--name" in cmd
        )
        seen.clear()
        with self.assertRaises(RuntimeError) as caught:
            self.flow.store("control-api", 11)
        self.assertIn("--overwrite", str(caught.exception))
        self.assertFalse(any("set" in cmd for cmd in seen))
        self.flow.cleanup()

    def test_store_refuses_partial_update_when_app_secrets_exist_and_writes_full_set_with_overwrite(
        self,
    ):
        secret = "whsec-" + ("c" * 24)
        client_id = "Iv1.new-app-client"
        pem = "-----BEGIN PRIVATE KEY-----\nNEW\n-----END PRIVATE KEY-----\n"

        def http(method, url, token=None, body=None, bearer=True):
            return 201, {
                "id": 42,
                "slug": "example-control-api-v2",
                "pem": pem,
                "webhook_secret": secret,
                "client_id": client_id,
                "client_secret": "cs-unused",
            }

        self.mod.http = http
        with contextlib.redirect_stderr(io.StringIO()):
            self.flow.convert("control-api", "one-time-code-2")

        # Simulate an older App already in Key Vault (APP_ID, INSTALL_ID, PRIVATE_KEY present;
        # CLIENT_ID and WEBHOOK_SECRET absent).
        existing = {
            "platform--control-api--GITHUB-APP-ID",
            "platform--control-api--GITHUB-APP-INSTALL-ID",
            "platform--control-api--GITHUB-APP-PRIVATE-KEY",
        }
        seen = []

        def run(cmd, **_kwargs):
            seen.append(list(cmd))

            class Result:
                stderr = ""

            result = Result()
            if "show" in cmd:
                name = cmd[cmd.index("--name") + 1]
                result.returncode = 0 if name in existing else 3
                result.stdout = (
                    f"/subscriptions/example/{name}" if name in existing else ""
                )
                return result
            result.returncode = 0
            result.stdout = ""
            return result

        self.mod.subprocess.run = run
        # Without --overwrite: must abort BEFORE writing WEBHOOK_SECRET or CLIENT_ID.
        with self.assertRaises(RuntimeError) as caught:
            self.flow.store("control-api", 99)
        self.assertIn("refusing partial update", str(caught.exception))
        self.assertFalse(any("set" in cmd for cmd in seen))

        # With --overwrite: writes ALL 5 secrets coherently (none skipped).
        seen.clear()
        self.flow.a.overwrite = True
        with contextlib.redirect_stderr(io.StringIO()):
            self.flow.store("control-api", 99)
        written_names = {
            cmd[cmd.index("--name") + 1]
            for cmd in seen
            if "set" in cmd and "--name" in cmd
        }
        self.assertEqual(
            written_names,
            {
                "platform--control-api--GITHUB-APP-ID",
                "platform--control-api--GITHUB-APP-INSTALL-ID",
                "platform--control-api--GITHUB-APP-PRIVATE-KEY",
                "platform--control-api--GITHUB-APP-CLIENT-ID",
                "platform--control-api--GITHUB-WEBHOOK-SECRET",
            },
        )
        self.assertNotIn("No webhook", self.mod.__doc__)


class GithubAppsHostHeaderTest(unittest.TestCase):
    def setUp(self):
        import threading
        from http.server import ThreadingHTTPServer

        self.mod = load()
        self.flow = self.mod.Flow(
            Args(), {"admin": "kv-admin", "platform": "kv-platform"}, (42, 7)
        )
        handler = self.mod.make_setup_handler(self.flow)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.flow.cleanup)
        self.port = self.server.server_address[1]
        self.flow.a.public_url = f"http://127.0.0.1:{self.port}"

    def _get(self, host):
        import http.client

        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.putrequest("GET", "/", skip_host=True)
            if host is not None:
                conn.putheader("Host", host)
            conn.endheaders()
            response = conn.getresponse()
            body = response.read()
            return response.status, body
        finally:
            conn.close()

    def test_loopback_host_is_accepted(self):
        status, body = self._get(f"127.0.0.1:{self.port}")
        self.assertEqual(status, 200, body)
        self.assertIn(b"GitHub Apps", body)

    def test_unexpected_host_is_rejected(self):
        status, body = self._get("evil.example")
        self.assertEqual(status, 400, body)
        self.assertNotIn(b"Create the", body)

    def test_missing_host_is_rejected(self):
        status, _body = self._get(None)
        self.assertEqual(status, 400)


if __name__ == "__main__":
    unittest.main()
