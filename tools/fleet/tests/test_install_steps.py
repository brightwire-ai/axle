"""fleet-template/tools/install/*.sh against stub az, kubectl, helm, kubelogin, argocd, curl and gh (plan unit A16).

A fleet is generated from tests/fixtures; each step runs in it with the stubs first on PATH. The checks: the right
calls with the installation's ids, idempotence (a second run changes nothing), and no secret value in any argv, log
line or output.
"""

import base64
import datetime
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[2]
FIX = ROOT / "tests" / "fixtures"
GNU = [
    "/opt/homebrew/opt/coreutils/libexec/gnubin",
    "/opt/homebrew/opt/gnu-sed/libexec/gnubin",
    "/opt/homebrew/opt/grep/libexec/gnubin",
]
SECRET = "s3cr3t-value-never-printed"


class Seat:
    def __init__(self, test):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        test.addCleanup(shutil.rmtree, self.tmp, True)
        self.fleet = self.tmp / "fleet"
        r = subprocess.run(
            [
                sys.executable,
                str(ROOT / "tools/fleet/new-fleet.py"),
                str(self.fleet),
                "--inputs",
                str(FIX / "fleet-inputs.example.json"),
                "--answers",
                str(FIX / "fleet-install.example.yaml"),
                "--release",
                "v0.0.0-example",
                "--pins",
                str(FIX / "fleet-pins.example.yaml"),
            ],
            capture_output=True,
            text=True,
        )
        assert r.returncode == 0, r.stderr
        self.stub = self.tmp / "stub"
        (self.stub / "bin").mkdir(parents=True)
        for tool in ("az", "kubectl", "helm", "kubelogin", "argocd", "curl", "gh"):
            (self.stub / "bin" / tool).symlink_to(HERE / "install_stubs.py")
        (self.stub / "calls.log").write_text("")
        self.run_dir = self.tmp / "run"
        self.summary = self.tmp / "summary.md"
        self.env = {
            **os.environ,
            "PATH": ":".join(
                [str(self.stub / "bin")]
                + [g for g in GNU if os.path.isdir(g)]
                + os.environ["PATH"].split(":")
            ),
            "STUB_DIR": str(self.stub),
            "RUN": str(self.run_dir),
            "FLEET": str(self.fleet),
            "GITHUB_STEP_SUMMARY": str(self.summary),
            "KUBECONFIG": str(self.tmp / "kubeconfig"),
        }
        self.env.pop("GITHUB_ACTIONS", None)
        # CI job reruns inherit attempt=2+, while fixture reports default to attempt 1.
        self.env["GITHUB_RUN_ATTEMPT"] = "1"

    def kv(self, vault, name, value=None):
        p = self.stub / "kv" / vault / name
        if value is not None:
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(value)
        return p.read_text() if p.exists() else None

    def k8s(self):
        p = self.stub / "k8s.json"
        return (
            json.loads(p.read_text())
            if p.exists()
            else {"configmaps": {}, "secrets": {}, "applied": [], "restarts": []}
        )

    def set_k8s(self, **kw):
        s = self.k8s()
        for k, v in kw.items():
            s[k].update(v) if isinstance(v, dict) else s[k].extend(v)
        (self.stub / "k8s.json").write_text(json.dumps(s))

    def step(self, name, *args, **env):
        return subprocess.run(
            ["bash", str(self.fleet / "tools/install" / name), *args],
            env={**self.env, **env},
            capture_output=True,
            text=True,
            timeout=120,
        )

    def calls(self):
        return (self.stub / "calls.log").read_text()

    def clear(self):
        (self.stub / "calls.log").write_text("")

    def assert_no_secret(self, test, *outputs):
        for o in outputs + (self.calls(),):
            test.assertNotIn(SECRET, o)


class StepOrderTest(unittest.TestCase):
    def test_all_sh_runs_the_install_workflow_steps_in_order(self):
        import re

        wf = (ROOT / "fleet-template/.github/workflows/install.yml").read_text()
        workflow = [
            m.group(1).strip()
            for m in re.finditer(r"bash tools/install/([a-z-]+\.sh(?: [a-z]+)?)", wf)
        ]
        # access.sh opens the vault firewalls for a GitHub-hosted runner; all.sh runs where they already allow it.
        workflow = [
            w
            for w in workflow
            if w
            not in (
                "conformance.sh",
                "commit-report.sh",
                "testbed-report.sh",
                "testbed-revert.sh",
                "access.sh open",
                "access.sh close",
            )
        ]
        all_sh = (ROOT / "fleet-template/tools/install/all.sh").read_text()
        steps = re.search(r"STEPS=\((.*?)\)", all_sh, re.S).group(1)
        listed = [x.strip('"') for x in re.findall(r'"[^"]+"|\S+', steps)]
        self.assertEqual(listed, workflow)


class FakeProxy:
    """A LiteLLM stand-in for models.sh: answers chat, embeddings and rerank; `broken` maps a model to (status, body)."""

    def __init__(self, test, broken=None, dims=1536):
        import http.server
        import threading

        self.seen, self.auth, broken = [], set(), broken or {}
        outer = self

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                outer.seen.append((self.path, body))
                outer.auth.add(self.headers.get("authorization"))
                model = body["model"]
                if model in broken:
                    status, out = broken[model]
                elif self.path == "/v1/embeddings":
                    status, out = (
                        200,
                        {
                            "data": [
                                {
                                    "embedding": [0.1]
                                    * body.get(
                                        "dimensions", 3072 if dims == 1536 else dims
                                    )
                                }
                            ]
                        },
                    )
                elif self.path == "/v1/rerank":
                    status, out = (
                        200,
                        {
                            "results": [
                                {"index": 0, "relevance_score": 0.9},
                                {"index": 1, "relevance_score": 0.1},
                            ]
                        },
                    )
                else:
                    status, out = (
                        200,
                        {
                            "model": model,
                            "choices": [
                                {
                                    "message": {"content": "pong"},
                                    "finish_reason": "stop",
                                }
                            ],
                        },
                    )
                raw = json.dumps(out).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        test.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"


class ModelProbeTest(unittest.TestCase):
    """models.sh / llm_probe.py: the model probe gate (plan unit A10)."""

    def setUp(self):
        self.s = Seat(self)
        self.s.kv("kv-ax1-platform", "platform--llm-proxy--MASTER-KEY", SECRET)

    def test_every_catalog_entry_answers(self):
        p = FakeProxy(self)
        r = self.s.step("models.sh", LLM_PROXY_URL=p.url, LLM_PROBE_RETRY_SECONDS="0")
        self.assertEqual(r.returncode, 0, r.stderr)
        catalog = yamlio_load(self.s.fleet / "llm/models.yaml")
        names = [m["model_name"] for m in catalog["proxy_config"]["model_list"]]
        called = {b["model"] for _, b in p.seen}
        self.assertEqual(
            called, set(names) - {"gpt-4o-transcribe", "transcribe"}
        )  # audio is listed, not called
        emb = [b for path, b in p.seen if path == "/v1/embeddings"]
        self.assertTrue(emb and all(b.get("dimensions") == 1536 for b in emb), emb)
        self.assertEqual(p.auth, {f"Bearer {SECRET}"})
        summary = self.s.summary.read_text()
        self.assertIn("### Model probe", summary)
        self.assertIn("| auto | chat |", summary)
        self.assertIn(
            "| transcribe | audio_transcription | gpt-4o-transcribe | skip |", summary
        )
        self.assertFalse(
            (self.s.run_dir / "probe-mk").exists(), "the master key file is removed"
        )
        self.s.assert_no_secret(self, r.stdout, r.stderr, summary)

    def test_missing_deployment_and_zero_quota_stop_the_install(self):
        p = FakeProxy(
            self,
            broken={
                "planner": (
                    404,
                    {
                        "error": {
                            "message": "AzureException NotFoundError - DeploymentNotFound: The API deployment for this resource does not exist."
                        }
                    },
                ),
                "leaf": (
                    429,
                    {
                        "error": {
                            "message": "AzureException RateLimitError - insufficient quota for gpt-5.6-luna"
                        }
                    },
                ),
                "embed": (
                    403,
                    {
                        "error": {
                            "message": "PermissionDenied: principal lacks Cognitive Services OpenAI User"
                        }
                    },
                ),
            },
        )
        r = self.s.step("models.sh", LLM_PROXY_URL=p.url, LLM_PROBE_RETRY_SECONDS="0")
        self.assertNotEqual(r.returncode, 0)
        summary = self.s.summary.read_text()
        self.assertIn(
            "| planner | chat | gpt-6-sol | FAIL | deployment missing in Foundry",
            summary,
        )
        self.assertIn(
            "| leaf | chat | gpt-5.6-luna | FAIL | quota zero or exhausted", summary
        )
        self.assertIn(
            "| embed | embedding | text-embedding-3-large | FAIL | not authorised: llm-proxy workload identity",
            summary,
        )
        self.assertEqual(
            sum(1 for _, b in p.seen if b["model"] == "leaf"), 3, "429 is retried"
        )
        self.assertEqual(
            sum(1 for _, b in p.seen if b["model"] == "planner"),
            1,
            "404 is not retried",
        )
        self.assertIn("the model probe failed", r.stderr)
        self.s.assert_no_secret(self, r.stdout, r.stderr, summary)

    def test_wrong_embedding_dimensions_fail(self):
        p = FakeProxy(
            self,
            broken={
                "text-embedding-3-large": (200, {"data": [{"embedding": [0.1] * 3072}]})
            },
        )
        r = self.s.step("models.sh", LLM_PROXY_URL=p.url, LLM_PROBE_RETRY_SECONDS="0")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("3072 dimensions, rag-api needs 1536", self.s.summary.read_text())

    def test_empty_catalog_passes(self):
        (self.s.fleet / "llm/models.yaml").write_text(
            "proxy_config:\n  model_list: []\n"
        )
        r = self.s.step(
            "models.sh", LLM_PROXY_URL="http://127.0.0.1:9", LLM_PROBE_RETRY_SECONDS="0"
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("the catalog is empty", self.s.summary.read_text())

    def test_master_key_is_required(self):
        (
            self.s.stub / "kv" / "kv-ax1-platform" / "platform--llm-proxy--MASTER-KEY"
        ).unlink()
        r = self.s.step("models.sh", LLM_PROXY_URL="http://127.0.0.1:9")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("platform--llm-proxy--MASTER-KEY is missing", r.stderr)


def yamlio_load(path):
    sys.path.insert(0, str(ROOT / "tools/fleet"))
    from fleetlib import yamlio

    return yamlio.load_file(str(path))


class InstallStepsTest(unittest.TestCase):
    def setUp(self):
        self.s = Seat(self)

    def test_credentials_uses_the_installation_ids_and_requires_cluster_admin(self):
        r = self.s.step("credentials.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        c = self.s.calls()
        self.assertIn(
            "az aks get-credentials --resource-group rg-ax1-platform --name aks-ax1", c
        )
        self.assertIn("kubelogin convert-kubeconfig -l azurecli", c)
        r = self.s.step("credentials.sh", STUB_CAN_I="no")
        self.assertEqual(r.returncode, 1)
        self.assertIn("not a cluster admin", r.stderr)

    def test_access_opens_every_vault_for_the_runner_and_closes_only_what_it_opened(
        self,
    ):
        fw = self.s.stub / "fw"
        fw.mkdir()
        (fw / "kv-ax1-admin").write_text(
            "198.51.100.7/32\n"
        )  # already allowed (operator_ip_ranges): left alone
        r = self.s.step("access.sh", "open", ACCESS_SLEEP="0")
        self.assertEqual(r.returncode, 0, r.stderr)
        opened = sorted(
            p.name for p in fw.iterdir() if "198.51.100.7/32" in p.read_text()
        )
        self.assertIn("kv-ax1-platform", opened)
        self.assertIn("kv-ax1-admin", opened)
        self.assertTrue(
            any(v.startswith("kv-ax1-t-") for v in opened), opened
        )  # the tenant vaults
        self.assertNotIn("network-rule add --name kv-ax1-admin", self.s.calls())
        r = self.s.step("access.sh", "close")
        self.assertEqual(r.returncode, 0, r.stderr)
        still = sorted(
            p.name for p in fw.iterdir() if "198.51.100.7/32" in p.read_text()
        )
        self.assertEqual(still, ["kv-ax1-admin"])
        r = self.s.step("access.sh", "close")  # nothing left to remove
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_access_adds_the_runner_to_the_aks_allowlist_for_the_run(self):
        ranges = "203.0.113.10/32\t20.1.2.3/32"
        r = self.s.step("access.sh", "open", ACCESS_SLEEP="0", STUB_AKS_RANGES=ranges)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            (self.s.stub / "aks-ranges").read_text(),
            "203.0.113.10/32\t20.1.2.3/32\t198.51.100.7/32",
        )
        self.assertIn(
            "az aks update --resource-group rg-ax1-platform --name aks-ax1",
            self.s.calls(),
        )
        r = self.s.step("access.sh", "close")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            (self.s.stub / "aks-ranges").read_text().split(),
            ["203.0.113.10/32", "20.1.2.3/32"],
        )

    def test_access_leaves_an_aks_allowlist_that_covers_the_runner(self):
        r = self.s.step(
            "access.sh", "open", ACCESS_SLEEP="0", STUB_AKS_RANGES="198.51.100.0/24"
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("aks update", self.s.calls())
        r = self.s.step("access.sh", "close")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("aks update", self.s.calls())

    def test_access_can_refuse_to_touch_the_aks_allowlist(self):
        r = self.s.step(
            "access.sh",
            "open",
            ACCESS_SLEEP="0",
            ACCESS_AKS="0",
            STUB_AKS_RANGES="203.0.113.10/32",
        )
        self.assertEqual(r.returncode, 1)
        self.assertIn("ACCESS_AKS=0", r.stderr)
        self.assertNotIn("network-rule add", self.s.calls())

    def test_access_stops_when_a_vault_still_refuses_the_runner(self):
        r = self.s.step(
            "access.sh",
            "open",
            ACCESS_SLEEP="0",
            ACCESS_TRIES="2",
            STUB_KV_FORBIDDEN="1",
        )
        self.assertEqual(r.returncode, 1)
        self.assertIn("still refuses this runner", r.stderr)

    def test_access_opens_a_deny_registry_for_the_run_and_closes_it(self):
        # A Premium registry with operator_ip_ranges denies GitHub-hosted runners (EC, C1).
        fw = self.s.stub / "fw"
        fw.mkdir()
        (fw / "acrax1example").write_text(
            "203.0.113.10\n"
        )  # operator_ip_ranges: left alone
        r = self.s.step("access.sh", "open", ACCESS_SLEEP="0", STUB_ACR_DEFAULT="Deny")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            (fw / "acrax1example").read_text().split(), ["203.0.113.10", "198.51.100.7"]
        )
        self.assertIn(
            "az acr network-rule add --name acrax1example --ip-address 198.51.100.7",
            self.s.calls(),
        )
        r = self.s.step("access.sh", "close")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((fw / "acrax1example").read_text().split(), ["203.0.113.10"])

    def test_access_leaves_an_open_registry_alone(self):
        r = self.s.step("access.sh", "open", ACCESS_SLEEP="0")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("acr network-rule", self.s.calls())
        self.assertIn("accepts every address", r.stderr)

    def test_access_registry_scope_touches_only_the_registry(self):
        # adopt-release runs as release-importer: no vault or AKS rights.
        r = self.s.step(
            "access.sh",
            "open",
            "registry",
            ACCESS_SLEEP="0",
            STUB_ACR_DEFAULT="Deny",
            STUB_AKS_RANGES="203.0.113.10/32",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        c = self.s.calls()
        self.assertIn("acr network-rule add --name acrax1example", c)
        self.assertNotIn("keyvault", c)
        self.assertNotIn("aks", c)
        r = self.s.step("access.sh", "close")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(
            "acr network-rule remove --name acrax1example --ip-address 198.51.100.7",
            self.s.calls(),
        )

    def test_access_stops_when_the_registry_still_refuses_the_runner(self):
        r = self.s.step(
            "access.sh",
            "open",
            "registry",
            ACCESS_SLEEP="0",
            ACCESS_TRIES="2",
            STUB_ACR_DEFAULT="Deny",
            STUB_ACR_FORBIDDEN="1",
        )
        self.assertEqual(r.returncode, 1)
        self.assertIn("registry acrax1example still refuses this runner", r.stderr)

    def test_kv_to_file_copies_the_value_byte_for_byte(self):
        # az -o tsv appends a newline; it reached Argo CD's githubAppID (U17).
        self.s.kv("kv-ax1-admin", "admin--GITHUB-APP-ID", "5484882")
        out = self.s.tmp / "id.txt"
        r = subprocess.run(
            [
                "bash",
                "-c",
                f'. "{self.s.fleet}/tools/install/lib.sh"; kv_to_file kv-ax1-admin admin--GITHUB-APP-ID "{out}"',
            ],
            env=self.s.env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(out.read_bytes(), b"5484882")

    def test_import_checks_the_fleet_against_the_imported_pins(self):
        fake = self.s.tmp / "import-release.sh"
        fake.write_text(
            f'#!/usr/bin/env bash\necho "import $*" >> "$STUB_DIR/calls.log"\npins=$4\ncp {FIX / "fleet-pins.example.yaml"} "$pins"\n'
        )
        r = self.s.step("import.sh", IMPORT_RELEASE=str(fake))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(
            "import v0.0.0-example acrax1example.azurecr.io --pins", self.s.calls()
        )
        # Only the fleet's own tenants' packs (EC import 2026-10-28 copied another customer's tenant pack).
        self.assertIn("/release.pins.yaml --tenants example-tenant", self.s.calls())
        moved = (
            (FIX / "fleet-pins.example.yaml")
            .read_text()
            .replace(
                'planka: "0.0.0-dev.20261023120000"',
                'planka: "0.0.0-dev.20261101000000"',
            )
        )
        (self.s.tmp / "moved.yaml").write_text(moved)
        fake.write_text(f'#!/usr/bin/env bash\ncp {self.s.tmp / "moved.yaml"} "$4"\n')
        r = self.s.step("import.sh", IMPORT_RELEASE=str(fake))
        self.assertEqual(r.returncode, 1)
        self.assertIn("run the adopt-release workflow first", r.stderr)

    def test_import_retries_a_refused_registry_login(self):
        # EC C1: the registry rule for this runner reached the login frontend a few seconds after the probe.
        fake = self.s.tmp / "import-release.sh"
        fake.write_text(
            f'#!/usr/bin/env bash\ncp {FIX / "fleet-pins.example.yaml"} "$4"\n'
        )
        r = self.s.step(
            "import.sh",
            IMPORT_RELEASE=str(fake),
            STUB_ACR_LOGIN_FAIL="2",
            ACR_LOGIN_SLEEP="0",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.s.calls().count("az acr login --name acrax1example"), 3)

    def test_import_shows_why_the_registry_login_failed(self):
        fake = self.s.tmp / "import-release.sh"
        fake.write_text("#!/usr/bin/env bash\nexit 0\n")
        r = self.s.step(
            "import.sh",
            IMPORT_RELEASE=str(fake),
            STUB_ACR_LOGIN_FAIL="9",
            ACR_LOGIN_TRIES="2",
            ACR_LOGIN_SLEEP="0",
        )
        self.assertEqual(r.returncode, 1)
        self.assertIn("is not allowed access", r.stderr)
        self.assertIn("failed after 2 tries", r.stderr)

    def test_secrets_renders_the_charts_and_reports_the_table(self):
        mint = self.s.tmp / "mint.sh"
        mint.write_text(
            '#!/usr/bin/env bash\necho "mint $*" >> "$STUB_DIR/calls.log"\nwhile [ $# -gt 0 ]; do [ "$1" = --report ] && echo "| x | random | created |" > "$2"; shift; done\n'
        )
        r = self.s.step("secrets.sh", MINT=str(mint))
        self.assertEqual(r.returncode, 0, r.stderr)
        c = self.s.calls()
        self.assertIn(
            "helm pull oci://acrax1example.azurecr.io/axle/charts/axle-hub --version 0.0.0-dev.20261023120000",
            c,
        )
        self.assertIn(
            "helm registry login acrax1example.azurecr.io --username 00000000-0000-0000-0000-000000000000 --password-stdin",
            c,
        )
        self.assertEqual(c.count("--render"), 3)
        self.assertIn("### Platform secrets", self.s.summary.read_text())
        mint.write_text("#!/usr/bin/env bash\nexit 3\n")
        r = self.s.step("secrets.sh", MINT=str(mint))
        self.assertEqual(r.returncode, 1)
        self.assertIn("Terraform-owned platform secrets are missing", r.stderr)
        mint.write_text("#!/usr/bin/env bash\nexit 5\n")
        r = self.s.step("secrets.sh", MINT=str(mint))
        self.assertEqual(r.returncode, 1)
        self.assertIn("the Control API's GitHub App is missing", r.stderr)

    def test_argocd_installs_once_per_version_and_values(self):
        r = self.s.step("argocd.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(
            "helm upgrade --install argocd argo/argo-cd --version 10.20.14 --namespace argocd",
            self.s.calls(),
        )
        self.assertIn("bootstrap/values/argocd-overrides.yaml", self.s.calls())
        self.s.clear()
        r = self.s.step("argocd.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("helm upgrade", self.s.calls())
        self.assertIn("already installed", r.stderr)

    def test_repo_secrets_from_the_admin_vault_never_print_values(self):
        for k in ("ID", "INSTALL-ID", "PRIVATE-KEY"):
            self.s.kv("kv-ax1-admin", f"admin--GITHUB-APP-{k}", SECRET)
        r = self.s.step("repo-secrets.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        secrets = self.s.k8s()["secrets"]
        fleet = secrets["argocd/repo-fleet"]
        self.assertEqual(
            base64.b64decode(fleet["url"]).decode(),
            "https://github.com/example-org/example-fleet.git",
        )
        self.assertEqual(
            base64.b64decode(fleet["githubAppPrivateKey"]).decode().strip(), SECRET
        )
        self.assertEqual(
            base64.b64decode(secrets["argocd/repo-axle-charts"]["url"]).decode(),
            "acrax1example.azurecr.io/axle/charts",
        )
        self.s.assert_no_secret(self, r.stdout, r.stderr)
        self.assertEqual(list(self.s.run_dir.glob("gh-*")), [])
        self.s.clear()
        r = self.s.step("repo-secrets.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn(
            "acr login", self.s.calls()
        )  # the refresher owns repo-axle-charts once it exists

    def test_repo_secrets_need_the_github_app(self):
        r = self.s.step("repo-secrets.sh")
        self.assertEqual(r.returncode, 1)
        self.assertIn("admin--GITHUB-APP-ID", r.stderr)

    def test_root_applies_the_rendered_root_application(self):
        r = self.s.step("root.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("--show-only templates/application-root.yaml", self.s.calls())
        self.assertIn(
            "kubectl apply --server-side --field-manager=axle-install", self.s.calls()
        )
        self.assertIn("Application/root", self.s.k8s()["applied"])

    def test_wait_phases(self):
        argocd = str(self.s.stub / "bin" / "argocd")
        r = self.s.step("wait.sh", "platform", ARGOCD=argocd)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(
            "argocd app wait axle-argocd-bootstrap axle-platform external-secrets --core --sync --health",
            self.s.calls(),
        )
        r = self.s.step(
            "wait.sh",
            "all",
            ARGOCD=argocd,
            STUB_APPS="root axle-platform hub keycloak spoke-example-tenant",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(
            "argocd app wait root axle-platform hub keycloak spoke-example-tenant",
            self.s.calls(),
        )
        # A transient Degraded on a new cluster is waited through (U17 destroy proof), not a failure.
        r = self.s.step(
            "wait.sh",
            "platform",
            ARGOCD=argocd,
            STUB_ARGOCD_DEGRADED_ONCE="1",
            WAIT_RETRY_SECONDS="0",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(
            "turned Degraded while syncing (application 'axle-platform')", r.stderr
        )
        r = self.s.step("wait.sh", "core", ARGOCD=argocd, STUB_ARGOCD_FAIL="1")
        self.assertEqual(r.returncode, 1)
        self.assertIn("phase core", r.stderr)
        # A hub whose last sync failed is synced again so its realm bootstrap hook runs (U17).
        self.s.clear()
        r = self.s.step("wait.sh", "core", ARGOCD=argocd, STUB_OP_PHASE="Failed")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(
            "kubectl -n argocd patch applications.argoproj.io/hub", self.s.calls()
        )
        self.s.clear()
        r = self.s.step("wait.sh", "core", ARGOCD=argocd)
        self.assertNotIn("patch applications.argoproj.io/hub", self.s.calls())

        # Operations Argo CD never finishes or retries by itself (U17): a sync stuck on a superseded revision for more
        # than STALE_OP_SECONDS is terminated, a failed OutOfSync Application is synced once, a fresh one is left alone.
        def app(name, phase, started, running, target, status="OutOfSync"):
            return {
                "metadata": {"name": name},
                "status": {
                    "sync": {"status": status, "revisions": target},
                    "operationState": {
                        "phase": phase,
                        "startedAt": started,
                        "operation": {"sync": {"revisions": running}},
                    },
                },
            }

        old, new = (
            "2026-10-26T23:40:20Z",
            datetime.datetime.now(datetime.UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        )
        apps = {
            "items": [
                app(
                    "spoke-example-tenant-planka",
                    "Running",
                    old,
                    ["0.1", "aaa"],
                    ["0.2", "bbb"],
                ),
                app("hub-boards", "Running", new, ["0.1", "aaa"], ["0.2", "bbb"]),
                app(
                    "spoke-example-tenant-site",
                    "Failed",
                    old,
                    ["0.2", "bbb"],
                    ["0.2", "bbb"],
                ),
                app(
                    "hub",
                    "Succeeded",
                    old,
                    ["0.2", "bbb"],
                    ["0.2", "bbb"],
                    status="Synced",
                ),
                app(
                    "spoke-example-tenant-docs",
                    "Failed",
                    old,
                    ["0.2", "bbb"],
                    ["0.2", "bbb"],
                    status="Synced",
                ),
            ]
        }
        self.s.clear()
        r = self.s.step(
            "wait.sh",
            "all",
            ARGOCD=argocd,
            STUB_APPS_JSON=json.dumps(apps),
            STUB_APPS="spoke-example-tenant-planka hub-boards spoke-example-tenant-site hub spoke-example-tenant-docs",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        calls = self.s.calls()
        self.assertIn(
            'patch applications.argoproj.io/spoke-example-tenant-planka --type merge -p {"status":{"operationState":{"phase":"Terminating"}}}',
            calls,
        )
        self.assertIn(
            'patch applications.argoproj.io/spoke-example-tenant-site --type merge -p {"operation"',
            calls,
        )
        self.assertIn(
            'patch applications.argoproj.io/spoke-example-tenant-docs --type merge -p {"operation"',
            calls,
        )  # failed hook
        self.assertNotIn("applications.argoproj.io/hub-boards --type merge", calls)
        self.assertNotIn("applications.argoproj.io/hub --type merge", calls)
        # An Application the root never created: name it and the root's error, do not report a sync timeout (U17).
        r = self.s.step(
            "wait.sh",
            "platform",
            ARGOCD=argocd,
            WAIT_TIMEOUT="0",
            STUB_MISSING_APPS="axle-platform",
            STUB_ROOT_CONDITION="ComparisonError: Failed to load target state",
        )
        self.assertEqual(r.returncode, 1)
        self.assertIn("Application axle-platform was never created", r.stderr)
        self.assertIn(
            "root Application: ComparisonError: Failed to load target state", r.stderr
        )

    def test_platform_sql_runs_once(self):
        r = self.s.step("platform-sql.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(
            "kubectl -n platform wait --for=condition=complete job/sql-prepare-platform",
            self.s.calls(),
        )
        job = (self.s.run_dir / "sql-prepare-platform.yaml").read_text()
        self.assertIn("psql-ax1.postgres.database.azure.com", job)
        self.assertIn("placeholderCAbundle", job)
        self.assertIn("planka_hub", job)  # plan unit A1b: the hub boards' role
        self.s.clear()
        r = self.s.step("platform-sql.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("kubectl apply", self.s.calls())
        self.s.clear()
        self.assertEqual(self.s.step("platform-sql.sh", FORCE="1").returncode, 0)
        self.assertIn("kubectl apply", self.s.calls())

    def test_platform_sql_reruns_when_the_job_changes(self):
        # A release that adds a platform database (planka_hub, plan unit A1b) changes the rendered Job, which keys the
        # state, so an installation prepared by the older release runs the step again.
        self.assertEqual(self.s.step("platform-sql.sh").returncode, 0)
        self.s.clear()
        gen = self.s.run_dir.parent / "gen-sql-next.py"
        gen.write_text(
            "import runpy, sys\n"
            f"sys.argv[0] = {str(ROOT / 'tools/migrate/gen-sql-prepare.py')!r}\n"
            "out = sys.argv[sys.argv.index('--out') + 1]\n"
            "try:\n    runpy.run_path(sys.argv[0], run_name='__main__')\n"
            "finally:\n    open(out, 'a').write('# next release\\n')\n"
        )
        r = self.s.step("platform-sql.sh", GEN_SQL=str(gen))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("kubectl apply", self.s.calls())

    def test_platform_sql_fails_when_the_job_fails(self):
        r = self.s.step("platform-sql.sh", STUB_WAIT_FAIL="job/sql-prepare-platform")
        self.assertEqual(r.returncode, 1)
        self.assertEqual(
            self.s.k8s()["configmaps"]
            .get("argocd/axle-install-state", {})
            .get("platform-sql"),
            None,
        )

    def test_coredns_restarts_once_per_change(self):
        self.s.set_k8s(
            configmaps={
                "kube-system/coredns-custom": {
                    "axle-split-horizon.override": "rewrite stop name exact auth.x y\n"
                }
            }
        )
        for _ in range(2):
            r = self.s.step("coredns.sh")
            self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.s.k8s()["restarts"], ["kube-system/coredns"])
        self.s.set_k8s(
            configmaps={
                "kube-system/coredns-custom": {
                    "axle-split-horizon.override": "changed\n"
                }
            }
        )
        self.assertEqual(self.s.step("coredns.sh").returncode, 0)
        self.assertEqual(
            self.s.k8s()["restarts"], ["kube-system/coredns", "kube-system/coredns"]
        )
        r = self.s.step(
            "coredns.sh", STUB_LOGS="[ERROR] plugin/errors: 2 auth. A: error"
        )
        self.assertEqual(r.returncode, 0)  # unchanged content: no restart, no log check

    def test_argocd_oidc_copies_only_a_different_secret(self):
        b64 = base64.b64encode(SECRET.encode()).decode()
        self.s.set_k8s(
            secrets={
                "platform/keycloak-client-argocd": {"clientSecret": b64},
                "argocd/argocd-secret": {},
            }
        )
        r = self.s.step("argocd-oidc.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            self.s.k8s()["secrets"]["argocd/argocd-secret"][
                "oidc.keycloak.clientSecret"
            ],
            b64,
        )
        self.assertIn("argocd/argocd-server", self.s.k8s()["restarts"])
        self.s.assert_no_secret(self, r.stdout, r.stderr)
        self.assertNotIn(b64, self.s.calls())
        r = self.s.step("argocd-oidc.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.s.k8s()["restarts"].count("argocd/argocd-server"), 1)

    def test_hub_keys_mint_what_is_missing_once(self):
        v = "kv-ax1-platform"
        self.s.kv(v, "platform--llm-proxy--MASTER-KEY", SECRET)
        self.s.kv(v, "platform--control-api--HUB-TOKEN", SECRET)
        self.s.kv(v, "platform--hub-agents--MCP-TOKEN", "mcp-token")
        self.s.kv(v, "platform--governed-gateway--TENANT-TOKENS", "{}")
        self.s.set_k8s(
            secrets={
                "platform/keycloak-client-pulse": {
                    "clientSecret": base64.b64encode(b"pulse-secret").decode()
                }
            }
        )
        r = self.s.step("hub-keys.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            self.s.kv(v, "platform--hub-agents--LLM-PROXY-KEY"), "sk-hub-agents-virtual"
        )
        self.assertEqual(
            self.s.kv(v, "platform--hub-agents--CONTROL-API-TOKEN"), "axt_hub_token"
        )
        self.assertEqual(
            self.s.kv(v, "platform--hub-agents--PULSE-OIDC-CLIENT-SECRET"),
            "pulse-secret",
        )
        # #1194: one hub-agent token per hub-customer seat, with the seat's Control API role.
        self.assertEqual(
            self.s.kv(v, "platform--hub-agents--CONTROL-API-TOKEN-PULSE"),
            "axh_pulse_token",
        )
        pulse_req = json.loads((self.s.stub / "capi-token-pulse.json").read_text())
        self.assertEqual(pulse_req["persona"], "pulse")
        self.assertEqual(pulse_req["role"], "reliability")
        self.assertIn("fleet:read", pulse_req["scopes"])
        self.assertNotIn("requests:create", pulse_req["scopes"])
        self.assertNotIn("rollout restart deploy/pulse", self.s.calls())
        for seat, role in (
            ("main", "admin"),
            ("engineering", "reliability"),
            ("reviewer", "governance"),
        ):
            self.assertEqual(
                self.s.kv(v, f"platform--hub-agents--CONTROL-API-TOKEN-{seat.upper()}"),
                f"axh_{seat}_token",
            )
            req = json.loads((self.s.stub / f"capi-token-{seat}.json").read_text())
            self.assertEqual(
                (
                    req["kind"],
                    req["persona"],
                    req["role"],
                    req["return"],
                    req["storeInSecretManager"],
                ),
                ("hub-agent", seat, role, True, False),
            )
        self.assertNotIn(
            "rollout restart", self.s.calls()
        )  # a first install has no gateway-tokens to re-read
        # U17: the Control API's LiteLLM keys are minted before wait.sh core (litellm-keys.sh), never here.
        self.assertIsNone(self.s.kv(v, "platform--control-api--LITELLM-ADMIN-KEY"))
        import hashlib

        self.assertEqual(
            json.loads(self.s.kv(v, "platform--governed-gateway--TENANT-TOKENS")),
            {"hub": {"sha256": hashlib.sha256(b"mcp-token").hexdigest()}},
        )
        self.s.assert_no_secret(self, r.stdout, r.stderr)
        self.s.clear()
        r = self.s.step("hub-keys.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn(
            "/key/generate", self.s.calls()
        )  # stored keys are only checked (/key/info, audit, scopes)
        self.assertNotIn("/api/tokens", self.s.calls())
        self.assertIn("/api/scopes", self.s.calls())
        self.assertNotIn("secret set", self.s.calls())
        # U17 destroy proof: stored key and token unknown to the re-created services are minted again.
        self.s.clear()
        r = self.s.step("hub-keys.sh", STUB_STALE_KEYS="1", RESYNC_SECONDS="0")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("/key/generate", self.s.calls())
        self.assertIn("/api/tenants/hub/tokens", self.s.calls())
        self.assertIn("-n hub rollout restart deployment", self.s.calls())
        self.assertIn("/api/tokens", self.s.calls())  # the seat tokens too

    def test_hub_keys_copies_the_planka_tenant_key_without_printing_it(self):
        v = self._hub_keys_vault()
        self.s.kv(v, "int--planka--hub--MAIN-API-KEY", "planka-main-key-value")
        r = self.s.step("hub-keys.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            self.s.kv(v, "int--planka--hub--API-KEY"), "planka-main-key-value"
        )
        self.assertNotIn("planka-main-key-value", r.stdout)
        self.assertNotIn("planka-main-key-value", r.stderr)
        self.assertIn("copied from the main persona key", r.stderr)
        self.s.clear()
        r = self.s.step("hub-keys.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("secret set", self.s.calls())
        self.assertIn("not reachable", r.stderr)

    def _hub_keys_vault(self):
        v = "kv-ax1-platform"
        self.s.kv(v, "platform--llm-proxy--MASTER-KEY", SECRET)
        self.s.kv(v, "platform--control-api--HUB-TOKEN", SECRET)
        self.s.kv(v, "platform--hub-agents--MCP-TOKEN", "mcp-token")
        self.s.kv(v, "platform--governed-gateway--TENANT-TOKENS", "{}")
        return v

    def test_hub_keys_seat_tokens_new_to_a_running_hub_restart_it(self):
        # A hub that moves to hub-customer by a re-render already runs: new seat tokens need a re-sync and a restart.
        v = self._hub_keys_vault()
        self.s.kv(
            v, "platform--hub-agents--CONTROL-API-TOKEN-MAIN", "axh_main_existing"
        )
        self.s.kv(v, "platform--hub-agents--MEMPALACE-HUB-TOKEN", "tok")
        self.s.set_k8s(
            secrets={
                "hub/gateway-tokens": {
                    "CONTROL_API_TOKEN": "eA==",
                    "MEMPALACE_HUB_TOKEN": "dG9r",
                }
            }
        )
        r = self.s.step("hub-keys.sh", RESYNC_SECONDS="0")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            self.s.kv(v, "platform--hub-agents--CONTROL-API-TOKEN-MAIN"),
            "axh_main_existing",
        )  # live: kept
        self.assertFalse((self.s.stub / "capi-token-main.json").exists())
        self.assertEqual(
            self.s.kv(v, "platform--hub-agents--CONTROL-API-TOKEN-ENGINEERING"),
            "axh_engineering_token",
        )
        self.assertEqual(
            self.s.kv(v, "platform--hub-agents--CONTROL-API-TOKEN-REVIEWER"),
            "axh_reviewer_token",
        )
        self.assertIn("-n hub rollout restart deployment", self.s.calls())
        self.s.assert_no_secret(self, r.stdout, r.stderr)

    def test_hub_keys_mint_no_seat_tokens_without_hub_seats(self):
        # The `hub` pack (a release without hub-customer), or a fleet rendered before hubSeats: no seat tokens.
        meta = self.s.fleet / ".axle-fleet.yaml"
        meta.write_text(
            re.sub(r"\n    hubSeats:\n(      - .*\n)+", "\n", meta.read_text())
        )
        self.assertNotIn("hubSeats", meta.read_text())
        v = self._hub_keys_vault()
        r = self.s.step("hub-keys.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        # No seat tokens. The hub Pulse read token is still minted (#1188).
        self.assertIsNone(self.s.kv(v, "platform--hub-agents--CONTROL-API-TOKEN-MAIN"))
        self.assertEqual(
            self.s.kv(v, "platform--hub-agents--CONTROL-API-TOKEN-PULSE"),
            "axh_pulse_token",
        )

    def test_hub_keys_mints_http_mempalace_bearer_idempotently(self):
        if str(ROOT / "tools/fleet") not in sys.path:
            sys.path.insert(0, str(ROOT / "tools/fleet"))
        from fleetlib import yamlio

        v = self._hub_keys_vault()
        agents_p = self.s.fleet / "hub/agents-values.yaml"
        agents = yamlio.load_file(str(agents_p)) if agents_p.exists() else {}
        agents.setdefault("gateway", {}).setdefault("memory", {})["mempalace"] = {
            "enabled": True,
            "transport": "http",
        }
        agents_p.parent.mkdir(parents=True, exist_ok=True)
        agents_p.write_text(yamlio.dumps(agents))

        # First install (no hub/gateway-tokens yet): mints 32-byte URL-safe base64 bearer, does not print or restart.
        r = self.s.step("hub-keys.sh", MEMPALACE_SYNC_SLEEP="0")
        self.assertEqual(r.returncode, 0, r.stderr)
        tok = self.s.kv(v, "platform--hub-agents--MEMPALACE-HUB-TOKEN")
        self.assertIsNotNone(tok)
        self.assertEqual(len(base64.urlsafe_b64decode(tok.encode())), 32)
        self.assertNotIn(tok, r.stdout + r.stderr)
        self.assertNotIn("rollout restart", self.s.calls())

        # Re-run: keeps the existing bearer untouched and never calls secret set.
        self.s.clear()
        r2 = self.s.step("hub-keys.sh", MEMPALACE_SYNC_SLEEP="0")
        self.assertEqual(r2.returncode, 0, r2.stderr)
        self.assertEqual(self.s.kv(v, "platform--hub-agents--MEMPALACE-HUB-TOKEN"), tok)
        self.assertNotIn("secret set", self.s.calls())

        # Running hub (hub/gateway-tokens exists without MEMPALACE_HUB_TOKEN): fails clearly if ESO never syncs it.
        self.s.clear()
        self.s.set_k8s(secrets={"hub/gateway-tokens": {"CONTROL_API_TOKEN": "eA=="}})
        r_missing = self.s.step("hub-keys.sh", MEMPALACE_SYNC_SLEEP="0")
        self.assertEqual(r_missing.returncode, 1)
        self.assertIn("MEMPALACE_HUB_TOKEN", r_missing.stderr)

        # Running hub when hub/gateway-tokens holds a stale bearer on a fresh mint: fails closed without restarting.
        stale = "stale-old-bearer"
        stale_b64 = base64.b64encode(stale.encode()).decode()
        (self.s.stub / "kv" / v / "platform--hub-agents--MEMPALACE-HUB-TOKEN").unlink()
        self.s.clear()
        self.s.set_k8s(
            secrets={
                "hub/gateway-tokens": {
                    "CONTROL_API_TOKEN": "eA==",
                    "MEMPALACE_HUB_TOKEN": stale_b64,
                }
            }
        )
        r_stale = self.s.step(
            "hub-keys.sh", RESYNC_SECONDS="0", MEMPALACE_SYNC_SLEEP="0"
        )
        self.assertEqual(r_stale.returncode, 1)
        self.assertIn("did not match", r_stale.stderr)
        self.assertNotIn("rollout restart", self.s.calls())
        minted_tok = self.s.kv(v, "platform--hub-agents--MEMPALACE-HUB-TOKEN")
        self.assertIsNotNone(minted_tok)
        self.assertNotEqual(minted_tok, tok)
        self.assertNotIn(minted_tok, r_stale.stdout + r_stale.stderr)
        self.assertNotIn(stale, r_stale.stdout + r_stale.stderr)
        self.s.assert_no_secret(self, r_stale.stdout, r_stale.stderr)

        # Running hub when hub/gateway-tokens starts stale and ESO syncs the Vault bearer on poll 2:
        # waits past poll 1, succeeds on poll 2, and prints neither token.
        self.s.clear()
        self.s.set_k8s(
            secrets={
                "hub/gateway-tokens": {
                    "CONTROL_API_TOKEN": "eA==",
                    "MEMPALACE_HUB_TOKEN": stale_b64,
                }
            }
        )
        minted_b64 = base64.b64encode(minted_tok.encode()).decode()
        sleep_shim = self.s.stub / "bin" / "sleep"
        sleep_count = self.s.tmp / "hub-mp-sleep-count"
        sleep_shim.write_text(
            f"""#!/usr/bin/env python3
import json, pathlib
cnt_p = pathlib.Path({str(sleep_count)!r})
n = int(cnt_p.read_text()) + 1 if cnt_p.exists() else 1
cnt_p.write_text(str(n))
if n >= 2:
    k8s_p = pathlib.Path({str(self.s.stub / "k8s.json")!r})
    d = json.loads(k8s_p.read_text())
    d.setdefault('secrets', {{}}).setdefault('hub/gateway-tokens', {{}})['MEMPALACE_HUB_TOKEN'] = {minted_b64!r}
    k8s_p.write_text(json.dumps(d))
"""
        )
        sleep_shim.chmod(0o755)
        r_sync = self.s.step(
            "hub-keys.sh", RESYNC_SECONDS="20", MEMPALACE_SYNC_SLEEP="1"
        )
        sleep_shim.unlink()
        self.assertEqual(r_sync.returncode, 0, r_sync.stderr)
        self.assertEqual(
            self.s.kv(v, "platform--hub-agents--MEMPALACE-HUB-TOKEN"), minted_tok
        )
        self.assertGreaterEqual(int(sleep_count.read_text()), 2)
        self.assertIn("force-sync=", self.s.calls())
        self.assertNotIn(minted_tok, r_sync.stdout + r_sync.stderr)
        self.assertNotIn(stale, r_sync.stdout + r_sync.stderr)
        self.s.assert_no_secret(self, r_sync.stdout, r_sync.stderr)

    def test_hub_keys_skips_mempalace_bearer_on_stdio(self):
        if str(ROOT / "tools/fleet") not in sys.path:
            sys.path.insert(0, str(ROOT / "tools/fleet"))
        from fleetlib import yamlio

        v = self._hub_keys_vault()
        agents_p = self.s.fleet / "hub/agents-values.yaml"
        agents = yamlio.load_file(str(agents_p)) if agents_p.exists() else {}
        agents.setdefault("gateway", {}).setdefault("memory", {})["mempalace"] = {
            "enabled": True,
            "transport": "stdio",
        }
        agents_p.parent.mkdir(parents=True, exist_ok=True)
        agents_p.write_text(yamlio.dumps(agents))
        r_stdio = self.s.step("hub-keys.sh", MEMPALACE_SYNC_SLEEP="0")
        self.assertEqual(r_stdio.returncode, 0, r_stdio.stderr)
        self.assertIsNone(self.s.kv(v, "platform--hub-agents--MEMPALACE-HUB-TOKEN"))

    def test_hub_keys_mempalace_lock_fails_closed_when_held(self):
        if str(ROOT / "tools/fleet") not in sys.path:
            sys.path.insert(0, str(ROOT / "tools/fleet"))
        from fleetlib import yamlio

        v = self._hub_keys_vault()
        agents_p = self.s.fleet / "hub/agents-values.yaml"
        agents = yamlio.load_file(str(agents_p)) if agents_p.exists() else {}
        agents.setdefault("gateway", {}).setdefault("memory", {})["mempalace"] = {
            "enabled": True,
            "transport": "http",
        }
        agents_p.parent.mkdir(parents=True, exist_ok=True)
        agents_p.write_text(yamlio.dumps(agents))
        self.s.set_k8s(
            configmaps={
                "argocd/axle-hub-mempalace-mint-lock": {
                    "key": "MEMPALACE_HUB_TOKEN",
                    "owner": "other-holder",
                    "expiresAt": "9999999999",
                }
            }
        )
        r = self.s.step(
            "hub-keys.sh",
            MEMPALACE_LOCK_TRIES="2",
            MEMPALACE_LOCK_SLEEP="0",
            MEMPALACE_SYNC_SLEEP="0",
        )
        self.assertEqual(r.returncode, 1)
        self.assertIn("axle-hub-mempalace-mint-lock", r.stderr)
        self.assertIsNone(self.s.kv(v, "platform--hub-agents--MEMPALACE-HUB-TOKEN"))
        k8s_after = json.loads((self.s.stub / "k8s.json").read_text())
        self.assertEqual(
            k8s_after["configmaps"]["argocd/axle-hub-mempalace-mint-lock"]["owner"],
            "other-holder",
        )

    def test_hub_keys_mempalace_lock_preserves_concurrent_winner(self):
        if str(ROOT / "tools/fleet") not in sys.path:
            sys.path.insert(0, str(ROOT / "tools/fleet"))
        from fleetlib import yamlio

        v = self._hub_keys_vault()
        agents_p = self.s.fleet / "hub/agents-values.yaml"
        agents = yamlio.load_file(str(agents_p)) if agents_p.exists() else {}
        agents.setdefault("gateway", {}).setdefault("memory", {})["mempalace"] = {
            "enabled": True,
            "transport": "http",
        }
        agents_p.parent.mkdir(parents=True, exist_ok=True)
        agents_p.write_text(yamlio.dumps(agents))
        self.s.set_k8s(
            configmaps={
                "argocd/axle-hub-mempalace-mint-lock": {
                    "key": "MEMPALACE_HUB_TOKEN",
                    "owner": "other-holder",
                    "expiresAt": "9999999999",
                }
            }
        )
        winner = "concurrent-winner-bearer-token-value"
        sleep_shim = self.s.stub / "bin" / "sleep"
        sleep_shim.write_text(
            f"""#!/usr/bin/env python3
import json, pathlib
k8s_p = pathlib.Path({str(self.s.stub / "k8s.json")!r})
d = json.loads(k8s_p.read_text())
cm_key = 'argocd/axle-hub-mempalace-mint-lock'
d.setdefault('configmaps', {{}})[cm_key] = {{'key': 'MEMPALACE_HUB_TOKEN', 'owner': '', 'expiresAt': '0'}}
rvs = d.setdefault('configmap_rvs', {{}})
rvs[cm_key] = str(int(str(rvs.get(cm_key, '1'))) + 1)
k8s_p.write_text(json.dumps(d))
kv_p = pathlib.Path({str(self.s.stub / "kv" / v / "platform--hub-agents--MEMPALACE-HUB-TOKEN")!r})
kv_p.parent.mkdir(parents=True, exist_ok=True)
kv_p.write_text({winner!r})
"""
        )
        sleep_shim.chmod(0o755)
        r = self.s.step(
            "hub-keys.sh",
            MEMPALACE_LOCK_TRIES="3",
            MEMPALACE_LOCK_SLEEP="1",
            MEMPALACE_SYNC_SLEEP="0",
        )
        sleep_shim.unlink()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            self.s.kv(v, "platform--hub-agents--MEMPALACE-HUB-TOKEN"), winner
        )
        self.assertIn("created concurrently", r.stderr)
        k8s_after = json.loads((self.s.stub / "k8s.json").read_text())
        cm = k8s_after["configmaps"]["argocd/axle-hub-mempalace-mint-lock"]
        self.assertEqual((cm["owner"], cm["expiresAt"]), ("", "0"))

    def test_hub_keys_mempalace_stale_lock_reclaims_via_cas(self):
        if str(ROOT / "tools/fleet") not in sys.path:
            sys.path.insert(0, str(ROOT / "tools/fleet"))
        from fleetlib import yamlio

        v = self._hub_keys_vault()
        agents_p = self.s.fleet / "hub/agents-values.yaml"
        agents = yamlio.load_file(str(agents_p)) if agents_p.exists() else {}
        agents.setdefault("gateway", {}).setdefault("memory", {})["mempalace"] = {
            "enabled": True,
            "transport": "http",
        }
        agents_p.parent.mkdir(parents=True, exist_ok=True)
        agents_p.write_text(yamlio.dumps(agents))

        # Case 1: expired lock (e.g. crashed holder) is reclaimed via resourceVersion CAS and released.
        self.s.set_k8s(
            configmaps={
                "argocd/axle-hub-mempalace-mint-lock": {
                    "key": "MEMPALACE_HUB_TOKEN",
                    "owner": "crashed-holder",
                    "expiresAt": "1",
                }
            }
        )
        r = self.s.step("hub-keys.sh", MEMPALACE_SYNC_SLEEP="0")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("reclaimed", r.stderr)
        self.assertIn("kubectl -n argocd replace -f", self.s.calls())
        tok = self.s.kv(v, "platform--hub-agents--MEMPALACE-HUB-TOKEN")
        self.assertIsNotNone(tok)
        self.assertEqual(len(base64.urlsafe_b64decode(tok.encode())), 32)
        self.assertNotIn(tok, r.stdout + r.stderr)
        k8s_after = json.loads((self.s.stub / "k8s.json").read_text())
        cm = k8s_after["configmaps"]["argocd/axle-hub-mempalace-mint-lock"]
        self.assertEqual((cm["owner"], cm["expiresAt"]), ("", "0"))

        # Case 2: deterministic URL-safe bearer containing both '-' and '_' matches
        # standard RFC 4648 base64 as stored in Kubernetes Secret.data.<key>.
        urlsafe_tok = "url-safe_bearer-with_both-chars_0123456789ab"
        k8s_b64 = base64.b64encode(urlsafe_tok.encode()).decode()
        self.s.kv(v, "platform--hub-agents--MEMPALACE-HUB-TOKEN", urlsafe_tok)
        self.s.clear()
        self.s.set_k8s(
            secrets={
                "hub/gateway-tokens": {
                    "CONTROL_API_TOKEN": "eA==",
                    "MEMPALACE_HUB_TOKEN": k8s_b64,
                }
            }
        )
        r2 = self.s.step("hub-keys.sh", MEMPALACE_SYNC_SLEEP="0")
        self.assertEqual(r2.returncode, 0, r2.stderr)
        self.assertIn("verified in hub/gateway-tokens", r2.stderr)
        self.assertNotIn(urlsafe_tok, r2.stdout + r2.stderr)
        self.assertNotIn(k8s_b64, r2.stdout + r2.stderr)

    def test_litellm_keys_mint_the_control_api_keys_before_the_core_wait(self):
        # U17: the hub's ExternalSecrets read these keys, so they exist before wait.sh core; then the Control API restarts.
        v = "kv-ax1-platform"
        self.s.kv(v, "platform--llm-proxy--MASTER-KEY", SECRET)
        r = self.s.step("litellm-keys.sh", SECRET_WAIT_TRIES="1")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            self.s.kv(v, "platform--control-api--LITELLM-ADMIN-KEY"),
            "sk-control-api-admin",
        )
        self.assertEqual(
            self.s.kv(v, "platform--control-api--LITELLM-SPEND-KEY"),
            "sk-control-api-admin",
        )  # the admin key
        admin = json.loads(
            (self.s.stub / "llm-user-new-control-api-admin.json").read_text()
        )
        self.assertEqual(
            (admin["user_id"], admin["user_role"]), ("axle-control-api", "proxy_admin")
        )
        self.assertNotIn("/key/generate", self.s.calls())
        calls = self.s.calls()
        self.assertIn("rollout status deploy/llm-proxy", calls)
        self.assertLess(
            calls.index("rollout status deploy/llm-proxy"), calls.index("/user/new")
        )
        self.s.assert_no_secret(self, r.stdout, r.stderr)
        self.s.clear()
        r = self.s.step("litellm-keys.sh", SECRET_WAIT_TRIES="1")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn(
            "/user/new", self.s.calls()
        )  # only the /key/info check of the stored keys
        self.assertNotIn("rollout restart", self.s.calls())
        # U17 destroy proof: the vault keeps the key, a re-created LiteLLM does not know it: mint again.
        self.s.clear()
        r = self.s.step("litellm-keys.sh", SECRET_WAIT_TRIES="1", STUB_STALE_KEYS="1")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("unknown to LiteLLM", r.stderr)
        self.assertIn("/user/new", self.s.calls())
        self.assertIn("rollout restart deploy/control-api", self.s.calls())

    def test_litellm_keys_wait_for_argo_to_create_llm_proxy(self):
        # EC C1: on a fresh cluster the step starts before Argo creates llm-proxy (wave 3); rollout status alone fails at once.
        self.s.kv("kv-ax1-platform", "platform--llm-proxy--MASTER-KEY", SECRET)
        r = self.s.step(
            "litellm-keys.sh",
            SECRET_WAIT_TRIES="1",
            STUB_DEPLOY_MISSING="2",
            LLM_POLL="0",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        calls = self.s.calls()
        self.assertEqual(calls.count("get deploy/llm-proxy"), 3)
        self.assertLess(
            calls.rindex("get deploy/llm-proxy"),
            calls.index("rollout status deploy/llm-proxy"),
        )

    def test_litellm_keys_stop_when_llm_proxy_never_appears(self):
        self.s.kv("kv-ax1-platform", "platform--llm-proxy--MASTER-KEY", SECRET)
        r = self.s.step(
            "litellm-keys.sh", STUB_DEPLOY_MISSING="1000", LLM_WAIT="0", LLM_POLL="0"
        )
        self.assertEqual(r.returncode, 1)
        self.assertIn("was not created within 0s", r.stderr)
        self.assertNotIn("/user/new", self.s.calls())

    TV = "kv-ax1-t-dc6d2bbc"  # example-tenant's vault in the fixture outputs

    def tenant_ready(self):
        v = "kv-ax1-platform"
        self.s.kv(v, "platform--llm-proxy--MASTER-KEY", SECRET)
        self.s.kv(v, "platform--control-api--HUB-TOKEN", SECRET)
        self.s.kv(v, "platform--governed-gateway--TENANT-TOKENS", "{}")
        # Terraform modules/postgres generated the role passwords of the fixture tenant's planka and rag-api.
        self.s.kv(self.TV, "tenant--PLANKA-DB-PASSWORD", SECRET)
        self.s.kv(self.TV, "tenant--RAG-DB-PASSWORD", SECRET + "-rag")

    def test_tenants_copy_the_pulse_client_secret_whenever_the_realm_bootstrap_wrote_it(
        self,
    ):
        # The realm bootstrap can finish after the tenant was provisioned (U17): the copy runs on every run.
        self.tenant_ready()
        r = self.s.step("tenants.sh")
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        self.assertIsNone(self.s.kv(self.TV, "tenant--PULSE-OIDC-CLIENT-SECRET"))
        self.assertIn("keycloak-client-pulse not written yet", r.stderr)
        self.s.set_k8s(
            secrets={
                "platform/tenant--example-tenant--keycloak-client-pulse": {
                    "clientSecret": base64.b64encode(b"pulse-client-secret").decode()
                }
            }
        )
        r = self.s.step("tenants.sh")  # already provisioned, still copies
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        self.assertIn("already provisioned", r.stderr)
        self.assertEqual(
            self.s.kv(self.TV, "tenant--PULSE-OIDC-CLIENT-SECRET"),
            "pulse-client-secret",
        )
        self.s.clear()
        r = self.s.step("tenants.sh")  # equal value: nothing written
        self.assertNotIn("tenant--PULSE-OIDC-CLIENT-SECRET --file", self.s.calls())

    def test_tenants_mint_secrets_and_create_the_roles_once(self):
        self.tenant_ready()
        r = self.s.step("tenants.sh")
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        names = {p.name for p in (self.s.stub / "kv" / self.TV).iterdir()}
        for n in (
            "tenant--GATEWAY-AUTH-TOKEN",
            "tenant--MCP-TOKEN",
            "tenant--PULSE-AUTH-SECRET",
            "tenant--ADMIN-TEMP-PASSWORD",
            "tenant--PLANKA-ADMIN-PASSWORD",
            "tenant--PLANKA-SECRET-KEY",
            "tenant--RAG-API-TOKEN",
            "tenant--LLM-PROXY-KEY",
            "tenant--CONTROL-API-TOKEN",
        ):
            self.assertIn(n, names)
        self.assertEqual(
            self.s.kv(self.TV, "tenant--LLM-PROXY-KEY"), "sk-hub-agents-virtual"
        )
        self.assertIn(
            "example-tenant",
            json.loads(
                self.s.kv(
                    "kv-ax1-platform", "platform--governed-gateway--TENANT-TOKENS"
                )
            ),
        )
        c = self.s.calls()
        self.assertIn("/api/tenants/example-tenant/tokens", c)
        self.assertNotIn(
            "psql", c.replace("psql-ax1", "")
        )  # --skip-databases: no database client on the runner
        # The roles Job, with the tenant vault passwords in a short-lived Secret, never in the Job or an argv.
        job = (self.s.run_dir / "sql-prepare-example-tenant.yaml").read_text()
        self.assertIn(
            "name: sql-prepare-example-tenant-roles, key: PLANKA_DB_PASSWORD", job
        )
        self.assertIn(
            "name: sql-prepare-example-tenant-roles, key: RAG_DB_PASSWORD", job
        )
        self.assertIn("psql-ax1.postgres.database.azure.com", job)
        self.assertNotIn(SECRET, job)
        self.assertIn(
            "kubectl -n platform wait --for=condition=complete job/sql-prepare-example-tenant",
            c,
        )
        k = self.s.k8s()
        self.assertIn("Secret/platform/sql-prepare-example-tenant-roles", k["applied"])
        self.assertIn("Secret/platform/sql-prepare-example-tenant-roles", k["deleted"])
        self.assertNotIn("platform/sql-prepare-example-tenant-roles", k["secrets"])
        # The role passwords are the vault values byte for byte (az -o tsv adds a newline; the spoke reads none).
        roles = k["applied_secrets"]["platform/sql-prepare-example-tenant-roles"]
        self.assertEqual(base64.b64decode(roles["PLANKA_DB_PASSWORD"]).decode(), SECRET)
        self.assertEqual(
            base64.b64decode(roles["RAG_DB_PASSWORD"]).decode(), SECRET + "-rag"
        )
        self.assertIn(
            "kubectl -n spoke-example-tenant annotate externalsecrets --all", c
        )
        self.assertTrue(
            k["configmaps"]["argocd/axle-install-state"]["tenant-example-tenant"]
        )
        self.s.assert_no_secret(self, r.stdout, r.stderr)
        for f in self.s.run_dir.rglob("*"):
            if f.is_file():
                self.assertNotIn(SECRET, f.read_text(errors="replace"), f)
        # A re-run changes nothing.
        self.s.clear()
        r = self.s.step("tenants.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("already provisioned", r.stderr)
        for x in ("curl", "secret set", "kubectl apply", "port-forward"):
            self.assertNotIn(x, self.s.calls())
        # FORCE=1 runs it again (password rotation); existing secrets are kept.
        self.s.clear()
        r = self.s.step("tenants.sh", FORCE="1")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("kubectl apply", self.s.calls())
        self.assertEqual(
            self.s.kv(self.TV, "tenant--LLM-PROXY-KEY"), "sk-hub-agents-virtual"
        )
        self.assertNotIn(
            "rollout restart", self.s.calls()
        )  # live keys kept: nothing to restart
        # U17 destroy proof: the stored LiteLLM key and Control API token are unknown to re-created services: they are
        # minted again (new versions) and the spoke's Deployments restart to read them.
        self.s.clear()
        r = self.s.step(
            "tenants.sh", FORCE="1", STUB_STALE_KEYS="1", RESYNC_SECONDS="0"
        )
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        self.assertIn("stale   tenant--example-tenant--LLM_PROXY_KEY", r.stderr)
        self.assertIn("stale   tenant--example-tenant--CONTROL_API_TOKEN", r.stderr)
        self.assertIn("/api/tenants/example-tenant/tokens", self.s.calls())
        self.assertIn(
            "kubectl -n spoke-example-tenant rollout restart deployment", self.s.calls()
        )
        self.s.assert_no_secret(self, r.stdout, r.stderr)

    def test_tenants_stop_without_the_terraform_passwords(self):
        self.tenant_ready()
        (self.s.stub / "kv" / self.TV / "tenant--RAG-DB-PASSWORD").unlink()
        r = self.s.step("tenants.sh")
        self.assertEqual(r.returncode, 1)
        self.assertIn(
            "no tenant--example-tenant--RAG_DB_PASSWORD (terraform apply with example-tenant in tenant_slugs and rag-api",
            r.stderr,
        )
        self.assertEqual(
            self.s.k8s()["configmaps"]
            .get("argocd/axle-install-state", {})
            .get("tenant-example-tenant"),
            None,
        )

    def test_tenants_stop_when_the_control_api_stores_no_token(self):
        self.tenant_ready()
        r = self.s.step("tenants.sh", STUB_NO_TENANT_TOKEN="1")
        self.assertEqual(r.returncode, 1)
        self.assertIn("stored no tenant--example-tenant--CONTROL_API_TOKEN", r.stderr)

    def test_tenants_job_failure_leaves_no_state_and_no_password_secret(self):
        self.tenant_ready()
        r = self.s.step("tenants.sh", STUB_WAIT_FAIL="job/sql-prepare-example-tenant")
        self.assertEqual(r.returncode, 1)
        self.assertIn("did not complete", r.stderr)
        k = self.s.k8s()
        self.assertNotIn("platform/sql-prepare-example-tenant-roles", k["secrets"])
        self.assertEqual(
            k["configmaps"]
            .get("argocd/axle-install-state", {})
            .get("tenant-example-tenant"),
            None,
        )

    def test_tenants_provisions_http_mempalace_bearer_and_validates_planka_coverage(
        self,
    ):
        if str(ROOT / "tools/fleet") not in sys.path:
            sys.path.insert(0, str(ROOT / "tools/fleet"))
        from fleetlib import yamlio

        self.tenant_ready()
        val_p = self.s.fleet / "spokes/example-tenant/values.yaml"
        v = yamlio.load_file(str(val_p))
        v.setdefault("gateway", {}).setdefault("memory", {})["mempalace"] = {
            "enabled": True,
            "transport": "http",
        }
        val_p.write_text(yamlio.dumps(v))
        # Also simulate an existing partially provisioned spoke with ExternalSecret / gateway-tokens already synced vs missing.
        self.s.set_k8s(
            secrets={"spoke-example-tenant/gateway-tokens": {"MCP_TOKEN": "eA=="}}
        )
        r_missing_sync = self.s.step("tenants.sh", MEMPALACE_SYNC_SLEEP="0")
        self.assertEqual(r_missing_sync.returncode, 1)
        self.assertIn("MEMPALACE_HUB_TOKEN", r_missing_sync.stderr)
        # Simulate ESO syncing MEMPALACE_HUB_TOKEN after 5 poll sleeps (>3x1s, within RESYNC_SECONDS=20).
        sleep_shim = self.s.stub / "bin" / "sleep"
        sleep_count = self.s.tmp / "sleep-count"
        sleep_shim.write_text(
            f"""#!/usr/bin/env python3
import json, pathlib
cnt_p = pathlib.Path({str(sleep_count)!r})
n = int(cnt_p.read_text()) + 1 if cnt_p.exists() else 1
cnt_p.write_text(str(n))
if n >= 5:
    k8s_p = pathlib.Path({str(self.s.stub / "k8s.json")!r})
    d = json.loads(k8s_p.read_text())
    d.setdefault('secrets', {{}}).setdefault('spoke-example-tenant/gateway-tokens', {{}})['MEMPALACE_HUB_TOKEN'] = 'dG9r'
    k8s_p.write_text(json.dumps(d))
"""
        )
        sleep_shim.chmod(0o755)
        self.s.set_k8s(
            secrets={"spoke-example-tenant/gateway-tokens": {"MCP_TOKEN": "eA=="}}
        )
        r = self.s.step("tenants.sh", RESYNC_SECONDS="20", MEMPALACE_SYNC_SLEEP="2")
        sleep_shim.unlink()
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        self.assertEqual(int(sleep_count.read_text()), 5)
        tok = self.s.kv(self.TV, "tenant--MEMPALACE-HUB-TOKEN")
        self.assertIsNotNone(tok)
        self.assertEqual(len(base64.urlsafe_b64decode(tok.encode())), 32)
        self.assertNotIn(tok, r.stdout + r.stderr)

        # Uncovered Planka identity in spoke modules.yaml causes tenants.sh to fail before provisioning.
        mod_p = self.s.fleet / "spokes/example-tenant/modules.yaml"
        mods = yamlio.load_file(str(mod_p))
        for m in mods["modules"]:
            if m["name"] == "planka":
                m.setdefault("values", {})["identities"] = {
                    "enabled": True,
                    "personas": ["main", "engineering"],
                }
        mod_p.write_text(yamlio.dumps(mods))
        r_cov = self.s.step("tenants.sh", MEMPALACE_SYNC_SLEEP="0")
        self.assertEqual(r_cov.returncode, 1)
        self.assertIn("engineering", r_cov.stderr)

    def fake_suite(self, report=None):
        """A run.py that writes report.md (with the first note, as A15 renders it), report.json and the env it saw."""
        fake = self.s.tmp / "run.py"
        doc = (
            report
            if report is not None
            else json.loads((FIX / "conformance-report.example.json").read_text())
        )
        (self.s.tmp / "report.json").write_text(json.dumps(doc))
        first = (
            (doc.get("notes") or [""])[0] if isinstance(doc.get("notes"), list) else ""
        )
        fake.write_text(
            "import os, shutil, sys\nargs = sys.argv[1:]\nd = args[args.index('--report') + 1]\nos.makedirs(d, exist_ok=True)\n"
            f"shutil.copy({str(self.s.tmp / 'report.json')!r}, os.path.join(d, 'report.json'))\n"
            "env = ' '.join(k for k in sorted(os.environ) if k == 'AXLE_OPERATOR_TOKEN' or k.startswith('AXLE_CONFORMANCE_LOGIN_'))\n"
            "open(os.path.join(d, 'report.md'), 'w').write('# conformance\\n| check | result |\\n' + ' '.join(args) + '\\n\\n'"
            f" + {('> ' + first)!r} + '\\nenv: [' + env + ']\\n')\n"
            "sys.exit(0)\n"
        )
        return str(fake)

    def test_conformance_writes_the_summary_and_the_report(self):
        fake = self.fake_suite()
        r = self.s.step(
            "conformance.sh",
            "argo-health",
            "release-pins",
            CONFORMANCE=fake,
            GITHUB_RUN_ID="42",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        summary = self.s.summary.read_text()
        self.assertIn("--check argo-health --check release-pins", summary)
        self.assertIn("--azure-prefix ax1", summary)
        reports = list((self.s.fleet / "docs/install").glob("*-42-1.md"))
        self.assertEqual(len(reports), 1)
        self.assertEqual(
            self.s.step("conformance.sh", "bad;name", CONFORMANCE=fake).returncode, 1
        )

    def test_conformance_notes_appear_once_under_the_table(self):
        fake = self.fake_suite()
        r = self.s.step("conformance.sh", CONFORMANCE=fake, GITHUB_RUN_ID="7")
        self.assertEqual(r.returncode, 0, r.stderr)
        notes = json.loads((FIX / "conformance-report.example.json").read_text())[
            "notes"
        ]
        for text in (
            self.s.summary.read_text(),
            next((self.s.fleet / "docs/install").glob("*-7-1.md")).read_text(),
        ):
            self.assertEqual(
                text.count(notes[0]), 1, text
            )  # report.md already carries it
            self.assertEqual(text.count(notes[1]), 1, text)  # added from report.json
            self.assertLess(text.index("| check | result |"), text.index("**Notes**"))
            self.assertIn("> " + notes[1], text.split("**Notes**", 1)[1])

    def test_conformance_report_attempt_is_explicit_on_a_ci_rerun(self):
        with mock.patch.dict(os.environ, {"GITHUB_RUN_ATTEMPT": "2"}):
            self.s = Seat(self)
        self.assertEqual(self.s.env["GITHUB_RUN_ATTEMPT"], "1")
        r = self.s.step(
            "conformance.sh",
            CONFORMANCE=self.fake_suite(),
            GITHUB_RUN_ID="7",
            GITHUB_RUN_ATTEMPT="2",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(len(list((self.s.fleet / "docs/install").glob("*-7-2.md"))), 1)

    def test_conformance_runs_without_a_persons_credential(self):
        fake = self.fake_suite()
        r = self.s.step(
            "conformance.sh",
            CONFORMANCE=fake,
            AXLE_OPERATOR_TOKEN="person-token",
            AXLE_CONFORMANCE_LOGIN_PASSWORD="pw",
            AXLE_CONFORMANCE_LOGIN_USERNAME="admin",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("env: []", self.s.summary.read_text())

    def test_conformance_refuses_a_report_without_notes(self):
        doc = json.loads((FIX / "conformance-report.example.json").read_text())
        doc["notes"] = "not a list"
        r = self.s.step("conformance.sh", CONFORMANCE=self.fake_suite(doc))
        self.assertEqual(r.returncode, 1)
        self.assertIn("notes must be a list of strings", r.stderr)

    def test_no_install_step_or_workflow_wires_a_persons_credential(self):
        hits = []
        files = list((ROOT / "fleet-template/tools/install").glob("*.sh")) + list(
            (ROOT / "fleet-template/.github/workflows").glob("*.yml")
        )
        files.append(ROOT / ".github/workflows/install-test.yml")
        for p in files:
            if not p.exists():
                continue
            for n, line in enumerate(p.read_text().splitlines(), 1):
                if (
                    (
                        "AXLE_OPERATOR_TOKEN" in line
                        or "AXLE_CONFORMANCE_LOGIN_" in line
                        or "--login" in line
                    )
                    and "env -u" not in line
                    and not line.lstrip().startswith("#")
                    and "-u AXLE_CONFORMANCE_LOGIN_" not in line
                ):
                    hits.append(f"{p.relative_to(ROOT)}:{n}: {line.strip()}")
        self.assertEqual(hits, [])

    def test_workflow_and_job_env_use_only_contexts_github_allows(self):
        # GitHub rejects the whole file (a failed run with no jobs, on every push) when workflow- or job-level env reads
        # runner, job, steps or env; those are for steps only (A16d review: install-test, install and adopt-release).
        sys.path.insert(0, str(ROOT / "tools/fleet"))
        from fleetlib import yamlio

        hits = []
        files = list((ROOT / "fleet-template/.github/workflows").glob("*.yml")) + list(
            (ROOT / ".github/workflows").glob("*.yml")
        )
        for p in files:
            doc = yamlio.load_file(str(p)) or {}
            envs = [("env", doc.get("env") or {})] + [
                (f"jobs.{j}.env", (jd or {}).get("env") or {})
                for j, jd in (doc.get("jobs") or {}).items()
            ]
            for where, env in envs:
                for k, v in env.items():
                    if re.search(r"\$\{\{[^}]*\b(runner|job|steps|env)\.", str(v)):
                        hits.append(f"{p.relative_to(ROOT)}: {where}.{k} = {v}")
        self.assertEqual(hits, [])

    def test_conformance_missing_from_the_release_is_an_error(self):
        # the seat vendors this repo as tools/axle, which carries the suite since A15: name a release without it
        r = self.s.step(
            "conformance.sh",
            CONFORMANCE=str(self.s.tmp / "release-without-conformance" / "run.py"),
        )
        self.assertEqual(r.returncode, 1)
        self.assertIn("not in this release (plan unit A15)", r.stderr)

    def test_adopt_opens_a_pins_pr_that_passes_the_guard(self):
        origin = self.s.tmp / "origin.git"
        subprocess.run(["git", "init", "-q", "--bare", str(origin)], check=True)
        g = ["git", "-C", str(self.s.fleet)]
        subprocess.run(g + ["init", "-q", "-b", "main"], check=True)
        subprocess.run(g + ["add", "-A"], check=True)
        subprocess.run(
            g
            + [
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@example.test",
                "commit",
                "-qm",
                "init",
            ],
            check=True,
        )
        subprocess.run(g + ["remote", "add", "origin", str(origin)], check=True)
        subprocess.run(g + ["push", "-q", "origin", "main"], check=True)
        moved = (
            (FIX / "fleet-pins.example.yaml")
            .read_text()
            .replace("0.0.0-dev.20261023120000", "0.0.0-dev.20261101000000")
        )
        (self.s.tmp / "moved.yaml").write_text(moved)
        fake = self.s.tmp / "import-release.sh"
        fake.write_text(
            f'#!/usr/bin/env bash\necho "import $*" >> "$STUB_DIR/calls.log"\ncp {self.s.tmp / "moved.yaml"} "$4"\n'
        )
        r = self.s.step("adopt.sh", "v0.0.1-example", IMPORT_RELEASE=str(fake))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(
            "import v0.0.1-example acrax1example.azurecr.io --pins", self.s.calls()
        )
        self.assertIn("/release.pins.yaml --tenants example-tenant", self.s.calls())
        self.assertIn(
            "gh pr create --base main --head release/v0.0.1-example", self.s.calls()
        )
        self.assertIn(
            "gh workflow run ci.yml --ref release/v0.0.1-example", self.s.calls()
        )  # a GITHUB_TOKEN PR runs no CI
        show = subprocess.run(
            ["git", "-C", str(origin), "show", "release/v0.0.1-example:versions.yaml"],
            capture_output=True,
            text=True,
        )
        self.assertIn("axle-hub: 0.0.0-dev.20261101000000", show.stdout)
        self.assertIn("release: v0.0.1-example", show.stdout)
        # The same release again: nothing to adopt.
        subprocess.run(g + ["checkout", "-q", "main"], check=True)
        fake.write_text(
            f'#!/usr/bin/env bash\ncp {FIX / "fleet-pins.example.yaml"} "$4"\n'
        )
        r = self.s.step("adopt.sh", "v0.0.0-example", IMPORT_RELEASE=str(fake))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("nothing to adopt", r.stderr)

    def _init_fleet_git(self):
        origin = self.s.tmp / "origin.git"
        subprocess.run(["git", "init", "-q", "--bare", str(origin)], check=True)
        g = ["git", "-C", str(self.s.fleet)]
        subprocess.run(g + ["init", "-q", "-b", "main"], check=True)
        subprocess.run(g + ["add", "-A"], check=True)
        subprocess.run(
            g
            + [
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@example.test",
                "commit",
                "-qm",
                "init",
            ],
            check=True,
        )
        subprocess.run(g + ["remote", "add", "origin", str(origin)], check=True)
        subprocess.run(g + ["push", "-q", "origin", "main"], check=True)
        return origin

    def test_adopt_main_noop_when_resolved_version_already_pinned(self):
        self._init_fleet_git()
        pins_text = (
            (FIX / "fleet-pins.example.yaml")
            .read_text()
            .replace(
                "# Test fixture (plan unit A16): placeholder digests, no real release.",
                "# Manifest dist.example.test/axle/releases@sha256:"
                + "a" * 64
                + " (v0.0.0-example, commit "
                + "0" * 40
                + ").",
            )
        )
        (self.s.tmp / "same.yaml").write_text(pins_text)
        fake = self.s.tmp / "import-release.sh"
        fake.write_text(f'#!/usr/bin/env bash\ncp {self.s.tmp / "same.yaml"} "$4"\n')
        r = self.s.step(
            "adopt.sh",
            "main",
            IMPORT_RELEASE=str(fake),
            AXLE_TESTBED="true",
            GITHUB_EVENT_NAME="schedule",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("nothing to adopt", r.stderr)
        self.assertNotIn("gh pr create", self.s.calls())
        summary = self.s.summary.read_text()
        self.assertIn("v0.0.0-example", summary)

    def test_adopt_testbed_waits_for_checks_and_merges_when_passing(self):
        self._init_fleet_git()
        moved = (
            (FIX / "fleet-pins.example.yaml")
            .read_text()
            .replace(
                "# Test fixture (plan unit A16): placeholder digests, no real release.",
                "# Manifest dist.example.test/axle/releases@sha256:"
                + "a" * 64
                + " (0.0.0-dev.20261101000000, commit "
                + "0" * 40
                + ").",
            )
            .replace("0.0.0-dev.20261023120000", "0.0.0-dev.20261101000000")
        )
        (self.s.tmp / "moved.yaml").write_text(moved)
        fake = self.s.tmp / "import-release.sh"
        fake.write_text(f'#!/usr/bin/env bash\ncp {self.s.tmp / "moved.yaml"} "$4"\n')
        r = self.s.step(
            "adopt.sh",
            "main",
            IMPORT_RELEASE=str(fake),
            AXLE_TESTBED="true",
            GITHUB_EVENT_NAME="schedule",
            GITHUB_REPOSITORY="example-org/example-fleet",
            ADOPT_CHECKS_POLL="0",
            ADOPT_CHECKS_TIMEOUT="5",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        calls = self.s.calls()
        self.assertIn(
            "gh pr create --base main --head release/0.0.0-dev.20261101000000", calls
        )
        self.assertIn(
            "gh workflow run ci.yml --ref release/0.0.0-dev.20261101000000", calls
        )
        self.assertIn("gh pr merge", calls)
        summary = self.s.summary.read_text()
        self.assertIn("v0.0.0-example", summary)
        self.assertIn("0.0.0-dev.20261101000000", summary)
        self.assertIn("https://github.com/example-org/example-fleet/pull/1", summary)

    def test_adopt_testbed_leaves_pr_open_and_fails_when_checks_fail(self):
        self._init_fleet_git()
        moved = (
            (FIX / "fleet-pins.example.yaml")
            .read_text()
            .replace("0.0.0-dev.20261023120000", "0.0.0-dev.20261101000000")
        )
        (self.s.tmp / "moved.yaml").write_text(moved)
        fake = self.s.tmp / "import-release.sh"
        fake.write_text(f'#!/usr/bin/env bash\ncp {self.s.tmp / "moved.yaml"} "$4"\n')
        r = self.s.step(
            "adopt.sh",
            "0.0.0-dev.20261101000000",
            IMPORT_RELEASE=str(fake),
            AXLE_TESTBED="true",
            GITHUB_REPOSITORY="example-org/example-fleet",
            STUB_CHECKS_CONCLUSION="failure",
            ADOPT_CHECKS_POLL="0",
            ADOPT_CHECKS_TIMEOUT="5",
        )
        self.assertNotEqual(r.returncode, 0)
        calls = self.s.calls()
        self.assertIn("gh pr create", calls)
        self.assertNotIn("gh pr merge", calls)

    def test_adopt_without_testbed_never_merges_and_scheduled_never_downgrades(self):
        origin = self._init_fleet_git()
        moved = (
            (FIX / "fleet-pins.example.yaml")
            .read_text()
            .replace(
                "# Test fixture (plan unit A16): placeholder digests, no real release.",
                "# Manifest dist.example.test/axle/releases@sha256:"
                + "a" * 64
                + " (0.0.0-dev.20261101000000, commit "
                + "0" * 40
                + ").",
            )
            .replace("0.0.0-dev.20261023120000", "0.0.0-dev.20261101000000")
            .replace(
                'hub-customer:\n    version: "0.1.0"',
                'hub-customer:\n    version: "0.0.9"',
                1,
            )
        )
        (self.s.tmp / "moved.yaml").write_text(moved)
        fake = self.s.tmp / "import-release.sh"
        fake.write_text(f'#!/usr/bin/env bash\ncp {self.s.tmp / "moved.yaml"} "$4"\n')
        body_log = self.s.tmp / "pr-body.txt"
        r = self.s.step(
            "adopt.sh",
            "main",
            IMPORT_RELEASE=str(fake),
            AXLE_TESTBED="true",
            GITHUB_EVENT_NAME="schedule",
            GITHUB_REPOSITORY="example-org/example-fleet",
            ADOPT_ALLOW_DOWNGRADE="1",
            ADOPT_CHECKS_POLL="0",
            ADOPT_CHECKS_TIMEOUT="5",
            STUB_PR_BODY_LOG=str(body_log),
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        show = subprocess.run(
            [
                "git",
                "-C",
                str(origin),
                "show",
                "release/0.0.0-dev.20261101000000:hub/agents-values.yaml",
            ],
            capture_output=True,
            text=True,
        )
        self.assertIn("version: 0.1.0", show.stdout)
        body = body_log.read_text()
        self.assertIn("hub-customer", body)
        self.assertIn("0.1.0", body)
        self.assertIn("0.0.9", body)
        # Without AXLE_TESTBED=true, never merges.
        self.s.clear()
        subprocess.run(
            ["git", "-C", str(self.s.fleet), "checkout", "-q", "main"], check=True
        )
        moved2 = moved.replace(
            "0.0.0-dev.20261101000000", "0.0.0-dev.20261102000000"
        ).replace('version: "0.0.9"', 'version: "0.1.0"')
        (self.s.tmp / "moved2.yaml").write_text(moved2)
        fake.write_text(f'#!/usr/bin/env bash\ncp {self.s.tmp / "moved2.yaml"} "$4"\n')
        r = self.s.step(
            "adopt.sh",
            "0.0.0-dev.20261102000000",
            IMPORT_RELEASE=str(fake),
            AXLE_TESTBED="false",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("gh pr merge", self.s.calls())

    def test_adopt_reports_drift_from_an_older_template(self):
        # Blocks from an older template; the generator of the release being adopted is this checkout.
        if str(HERE) not in sys.path:
            sys.path.insert(0, str(HERE))
        from test_block_drift import SECRET, SK, age_older_blocks

        age_older_blocks(self.s.fleet)
        origin = self._init_fleet_git()
        moved = (
            (FIX / "fleet-pins.example.yaml")
            .read_text()
            .replace("0.0.0-dev.20261023120000", "0.0.0-dev.20261101000000")
        )
        (self.s.tmp / "moved.yaml").write_text(moved)
        fake = self.s.tmp / "import-release.sh"
        fake.write_text(
            f'#!/usr/bin/env bash\necho "import $*" >> "$STUB_DIR/calls.log"\ncp {self.s.tmp / "moved.yaml"} "$4"\n'
        )
        r = self.s.step(
            "adopt.sh",
            "v0.0.1-example",
            IMPORT_RELEASE=str(fake),
            ADOPT_GENERATOR=str(ROOT),
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        blob = r.stdout + r.stderr + self.s.calls() + self.s.summary.read_text()
        for secret in (SECRET, SK, "MIIBnotarealcertificate"):
            self.assertNotIn(secret, blob)
        self.assertIn("[redacted]", self.s.calls())
        self.assertIn("`hub/values.yaml` block `install`", self.s.calls())
        self.assertIn("`hub/pulse-values.yaml` block `install`", self.s.calls())
        self.assertIn(
            "`spokes/example-tenant/pulse-values.yaml` block `install`", self.s.calls()
        )
        self.assertIn("platform--governed-gateway--PUBLIC_KEY", self.s.calls())
        self.assertIn("#### Not applied", self.s.calls())
        self.assertIn("#### Applied", self.s.calls())
        self.assertIn(
            "gh pr create --base main --head release/v0.0.1-example", self.s.calls()
        )
        pulse = subprocess.run(
            [
                "git",
                "-C",
                str(origin),
                "show",
                "release/v0.0.1-example:hub/pulse-values.yaml",
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn("profile: hub", pulse.stdout)
        spoke = subprocess.run(
            [
                "git",
                "-C",
                str(origin),
                "show",
                "release/v0.0.1-example:spokes/example-tenant/pulse-values.yaml",
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn("docsBucket:", spoke.stdout)
        self.assertIn("serviceUrls:", spoke.stdout)
        hub = subprocess.run(
            [
                "git",
                "-C",
                str(origin),
                "show",
                "release/v0.0.1-example:hub/values.yaml",
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn("publicKeyFromStore: false", hub.stdout)
        report = subprocess.run(
            [
                "git",
                "-C",
                str(origin),
                "show",
                "release/v0.0.1-example:.axle-replay/block-drift.md",
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        for secret in (SECRET, SK, "MIIBnotarealcertificate"):
            self.assertNotIn(secret, report.stdout)

    def test_untrusted_fleet_template_does_not_rewrite_blocks(self):
        # A registry template runs only when the verified manifest names its digest, or its
        # own signature verifies. A missing entry and a digest mismatch rewrite nothing.
        if str(HERE) not in sys.path:
            sys.path.insert(0, str(HERE))
        from test_block_drift import age_older_blocks

        def adopt(manifest, oras_digest):
            rendered = subprocess.run(
                [
                    sys.executable,
                    str(ROOT / "tools/fleet/new-fleet.py"),
                    str(self.s.fleet),
                    "--inputs",
                    str(FIX / "fleet-inputs.example.json"),
                    "--answers",
                    str(FIX / "fleet-install.example.yaml"),
                    "--release",
                    "v0.0.0-example",
                    "--pins",
                    str(FIX / "fleet-pins.example.yaml"),
                ],
                capture_output=True,
                text=True,
            )
            self.assertEqual(rendered.returncode, 0, rendered.stderr)
            age_older_blocks(self.s.fleet)
            git_dir = self.s.fleet / ".git"
            if git_dir.exists():
                shutil.rmtree(git_dir)
            origin = self.s.tmp / "origin.git"
            if origin.exists():
                shutil.rmtree(origin)
            subprocess.run(["git", "init", "-q", "--bare", str(origin)], check=True)
            g = ["git", "-C", str(self.s.fleet)]
            subprocess.run(g + ["init", "-q", "-b", "main"], check=True)
            subprocess.run(g + ["add", "-A"], check=True)
            subprocess.run(
                g
                + [
                    "-c",
                    "user.name=t",
                    "-c",
                    "user.email=t@example.test",
                    "commit",
                    "-qm",
                    "init",
                ],
                check=True,
            )
            subprocess.run(g + ["remote", "add", "origin", str(origin)], check=True)
            subprocess.run(g + ["push", "-q", "origin", "main"], check=True)
            moved = (
                (FIX / "fleet-pins.example.yaml")
                .read_text()
                .replace("0.0.0-dev.20261023120000", "0.0.0-dev.20261101000000")
            )
            (self.s.tmp / "moved.yaml").write_text(moved)
            (self.s.tmp / "manifest.json").write_text(json.dumps(manifest))
            fake = self.s.tmp / "import-release.sh"
            fake.write_text(
                "#!/usr/bin/env bash\n"
                'echo "import $*" >> "$STUB_DIR/calls.log"\n'
                f'cp {self.s.tmp / "moved.yaml"} "$4"\n'
                f'cp {self.s.tmp / "manifest.json"} "$RUN/release.manifest.json"\n'
            )
            oras = self.s.stub / "bin" / "oras"
            oras.write_text(
                "#!/bin/bash\n"
                'echo "oras $*" >> "$STUB_DIR/calls.log"\n'
                'if [ "$1" = manifest ]; then\n'
                '  printf \'%s\\n\' "{\\"digest\\":\\"$ORAS_DIGEST\\"}"\n'
                "fi\n"
                "exit 0\n"
            )
            oras.chmod(0o755)
            cosign = self.s.stub / "bin" / "cosign"
            cosign.write_text(
                '#!/bin/bash\necho "cosign $*" >> "$STUB_DIR/calls.log"\nexit 1\n'
            )
            cosign.chmod(0o755)
            self.s.clear()
            return self.s.step(
                "adopt.sh",
                "v0.0.1-example",
                IMPORT_RELEASE=str(fake),
                AXLE_DIST_REGISTRY="example.registry/axle",
                ORAS_DIGEST=oras_digest,
            )

        def profile(origin):
            show = subprocess.run(
                [
                    "git",
                    "-C",
                    str(origin),
                    "show",
                    "release/v0.0.1-example:hub/pulse-values.yaml",
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            return show.stdout

        origin = self.s.tmp / "origin.git"
        missing = adopt({"schemaVersion": 1}, "")
        self.assertEqual(missing.returncode, 0, missing.stderr)
        self.assertIn("generator not available", missing.stderr)
        self.assertNotIn("oras pull", self.s.calls())
        self.assertIn("profile: spoke", profile(origin))

        mismatch = adopt(
            {
                "fleetTemplate": {
                    "name": "axle-fleet-template",
                    "repository": "example.registry/axle/charts/axle-fleet-template",
                    "digest": "sha256:" + "a" * 64,
                    "commit": "1" * 40,
                    "version": "v0.0.1-example",
                }
            },
            "sha256:" + "b" * 64,
        )
        self.assertEqual(mismatch.returncode, 0, mismatch.stderr)
        self.assertIn("digest mismatch", mismatch.stderr)
        self.assertIn("oras pull", self.s.calls())
        self.assertIn("profile: spoke", profile(origin))
        self.assertNotIn("using axle-fleet-template", mismatch.stderr)

    def test_install_yml_gates_verify_only_and_testbed_push(self):
        sys.path.insert(0, str(ROOT / "tools/fleet"))
        from fleetlib import yamlio

        wf_text = (ROOT / "fleet-template/.github/workflows/install.yml").read_text()
        doc = yamlio.load_file(
            str(ROOT / "fleet-template/.github/workflows/install.yml")
        )
        on_cfg = doc.get("on") or doc.get(True) or {}
        self.assertIn("push", on_cfg)
        self.assertIn("verify_only", on_cfg["workflow_dispatch"]["inputs"])
        job_if = str(doc["jobs"]["install"].get("if") or "")
        self.assertIn("vars.AXLE_TESTBED == 'true'", job_if)
        self.assertIn("chore(release): adopt Axle release ", job_if)
        self.assertIn("testbed-report.sh", wf_text)
        self.assertIn("testbed-revert.sh", wf_text)
        # Keep install mutation steps gated away from verify_only and push runs.
        for step in doc["jobs"]["install"]["steps"]:
            run_cmd = str(step.get("run") or "")
            if "import.sh" in run_cmd or "tenants.sh" in run_cmd:
                cond = str(step.get("if") or "")
                self.assertIn("github.event_name == 'workflow_dispatch'", cond)
                self.assertIn("!inputs.verify_only", cond)

    def test_testbed_report_formats_redacted_hub_agent_report_and_posts(self):
        conf_dir = self.s.run_dir / "conformance"
        conf_dir.mkdir(parents=True, exist_ok=True)
        (conf_dir / "report.json").write_text(
            json.dumps(
                {
                    "schema": "conformance-report.v1",
                    "summary": {"ok": True},
                    "checks": [
                        {
                            "name": "platform-health",
                            "status": "PASS",
                            "detail": f"https://secret-host.internal/token={SECRET}",
                        }
                    ],
                    "notes": [],
                }
            )
        )
        r = self.s.step(
            "testbed-report.sh",
            WAIT_OUTCOME="success",
            CONFORMANCE_OUTCOME="success",
            AXLE_TESTBED_REPORT_REPO="example-org/axle",
            AXLE_TESTBED_REPORT_ISSUE="1708",
            GH_TOKEN="tok-test",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        report = (self.s.run_dir / "testbed-report.md").read_text()
        self.assertIn("[hub-agent]", report)
        self.assertIn("## Report", report)
        self.assertIn("deployment: the testbed deployment", report)
        self.assertIn("build: v0.0.0-example", report)
        self.assertIn("result: pass", report)
        self.assertNotIn(SECRET, report)
        self.assertNotIn("secret-host.internal", report)
        self.assertIn(
            "gh issue comment 1708 --repo example-org/axle --body-file",
            self.s.calls(),
        )

        # Failed run still writes a report with result: fail cleanly.
        self.s.clear()
        (conf_dir / "report.json").write_text(
            json.dumps(
                {
                    "schema": "conformance-report.v1",
                    "summary": {"ok": False},
                    "checks": [{"name": "platform-health", "status": "FAIL"}],
                    "notes": [],
                }
            )
        )
        r_fail = self.s.step(
            "testbed-report.sh",
            WAIT_OUTCOME="success",
            CONFORMANCE_OUTCOME="failure",
        )
        self.assertEqual(r_fail.returncode, 0, r_fail.stderr)
        self.assertIn(
            "result: fail", (self.s.run_dir / "testbed-report.md").read_text()
        )

    def test_testbed_revert_reverts_adoption_only_and_respects_ci_outcome(self):
        origin = self.s.tmp / "origin-revert.git"
        subprocess.run(["git", "init", "-q", "--bare", str(origin)], check=True)
        g = ["git", "-C", str(self.s.fleet)]
        subprocess.run(g + ["init", "-q", "-b", "main"], check=True)
        subprocess.run(g + ["config", "user.name", "Tester"], check=True)
        subprocess.run(g + ["config", "user.email", "t@example.test"], check=True)
        subprocess.run(g + ["add", "-A"], check=True)
        subprocess.run(g + ["commit", "-qm", "manual change"], check=True)
        subprocess.run(g + ["remote", "add", "origin", str(origin)], check=True)
        subprocess.run(g + ["push", "-q", "origin", "main"], check=True)

        # Refuses when HEAD is not a chore(release): adopt Axle release commit.
        r_non_adopt = self.s.step(
            "testbed-revert.sh",
            AXLE_TESTBED="true",
            GH_TOKEN="tok",
        )
        self.assertNotEqual(r_non_adopt.returncode, 0)
        self.assertIn("adoption commit", r_non_adopt.stderr)

        # Add an adoption commit.
        vfile = self.s.fleet / "versions.yaml"
        vfile.write_text(vfile.read_text() + "# adopted\n")
        subprocess.run(
            g
            + [
                "commit",
                "-qam",
                "chore(release): adopt Axle release 0.0.0-dev.1 (pins)",
            ],
            check=True,
        )
        subprocess.run(g + ["push", "-q", "origin", "main"], check=True)

        # Failing CI leaves PR open and fails loudly (no merge).
        r_ci_fail = self.s.step(
            "testbed-revert.sh",
            AXLE_TESTBED="true",
            GH_TOKEN="tok",
            STUB_PR_SHA="11111111",
            STUB_GH_CHECK_CONCLUSION="failure",
            REVERT_POLL_SECONDS="0",
            REVERT_CI_TIMEOUT="5",
        )
        self.assertNotEqual(r_ci_fail.returncode, 0)
        self.assertIn("gh pr create --base main --head revert/release-", self.s.calls())
        self.assertNotIn("gh pr merge", self.s.calls())

        # Re-run after passing CI reuses revert branch/PR and merges cleanly.
        self.s.clear()
        subprocess.run(g + ["checkout", "-q", "main"], check=True)
        r_ok = self.s.step(
            "testbed-revert.sh",
            AXLE_TESTBED="true",
            GH_TOKEN="tok",
            STUB_PR_SHA="22222222",
            STUB_GH_CHECK_CONCLUSION="success",
            REVERT_POLL_SECONDS="0",
            REVERT_CI_TIMEOUT="5",
        )
        self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
        self.assertIn("gh workflow run ci.yml --ref revert/release-", self.s.calls())
        self.assertIn("gh pr merge 7 --squash --delete-branch", self.s.calls())


if __name__ == "__main__":
    unittest.main()
