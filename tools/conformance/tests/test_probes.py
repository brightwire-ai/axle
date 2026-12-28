"""The in-pod probes run for real: the shell form (tools/identity + tools/objects helpers) under bash, the node form
with the services' own identity and objects modules, both against tools/objects/node/fake-storage.js and a fake
metadata / Entra token server. Needs node and bash; skipped without them."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from conformance import probes  # noqa: E402

REPO = probes.REPO
TOKEN = "conformance-fake-token-0123456789"
GNU = [
    p
    for p in (
        "/opt/homebrew/opt/coreutils/libexec/gnubin",
        "/opt/homebrew/opt/gnu-sed/libexec/gnubin",
        "/opt/homebrew/opt/grep/libexec/gnubin",
    )
    if os.path.isdir(p)
]


@unittest.skipUnless(
    shutil.which("node") and shutil.which("bash") and shutil.which("curl"),
    "node, bash and curl are required",
)
class ProbeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.proc = subprocess.Popen(
            [
                "node",
                os.path.join(HERE, "fake_cloud.mjs"),
                os.path.join(REPO, "tools/objects/node/fake-storage.js"),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        cls.gcs, cls.blob, cls.metadata, cls.authority = (
            cls.proc.stdout.readline().split()
        )
        cls.tmp = tempfile.mkdtemp(prefix="conformance-probes-")
        cls.fed = os.path.join(cls.tmp, "federated-token")
        with open(cls.fed, "w") as fh:
            fh.write(
                ".".join(
                    [
                        "eyJhbGciOiJSUzI1NiJ9",
                        "eyJzdWIiOiJzeXN0ZW06c2VydmljZWFjY291bnQifQ",
                        "signature-value",
                    ]
                )
                + "\n"
            )

    @classmethod
    def tearDownClass(cls):
        cls.proc.stdin.close()
        cls.proc.wait(10)
        cls.proc.stdout.close()
        shutil.rmtree(cls.tmp, True)

    def env(self, provider):
        e = {
            "PATH": os.pathsep.join(GNU + [os.environ.get("PATH", "")]),
            "HOME": self.tmp,
            "AXLE_CLOUD_PROVIDER": provider,
            "AXLE_GCS_ENDPOINT": self.gcs,
            "AZURE_BLOB_ENDPOINT": self.blob,
            "AXLE_METADATA_TOKEN_URL": self.metadata,
        }
        if provider == "azure":
            e.update(
                {
                    "AZURE_TENANT_ID": "00000000-0000-0000-0000-000000000001",
                    "AZURE_CLIENT_ID": "00000000-0000-0000-0000-000000000002",
                    "AZURE_FEDERATED_TOKEN_FILE": self.fed,
                    "AZURE_AUTHORITY_HOST": self.authority,
                }
            )
        return e

    def run_script(self, argv, script, provider):
        r = subprocess.run(
            argv,
            input=script,
            capture_output=True,
            text=True,
            timeout=60,
            env=self.env(provider),
            cwd=self.tmp,
        )
        self.assertNotIn(TOKEN, r.stdout + r.stderr, "a token reached the output")
        line = next(
            (ln for ln in reversed(r.stdout.splitlines()) if ln.startswith("{")), None
        )
        self.assertIsNotNone(
            line, f"no JSON line: rc {r.returncode}\n{r.stdout}\n{r.stderr}"
        )
        return json.loads(line)

    def node_modules(self, kind):
        base = {
            "sidecar": (
                "services/sidecar/src/identity.js",
                "services/sidecar/src/objects/objects.js",
            ),
            "control-api": (
                "services/control-api/src/cloud/identity.js",
                "services/control-api/src/cloud/objects/objects.js",
            ),
        }[kind]
        return {
            "identity": os.path.join(REPO, base[0]),
            "objects": os.path.join(REPO, base[1]),
        }

    def node_script(self, kind, script):
        # The images keep their modules under /app/src; point the probe at this checkout's copies instead.
        return script.replace(
            json.dumps(probes.MODULES[kind])[1:-1],
            json.dumps(self.node_modules(kind))[1:-1],
        )

    def test_identity_shell_on_both_providers(self):
        for p in ("gcp", "azure"):
            with self.subTest(provider=p):
                out = self.run_script(
                    ["bash", "-s"], probes.identity_shell(["objects", "secrets"]), p
                )
                self.assertEqual(out["via"], "shell")
                self.assertEqual(out["provider"], p)
                self.assertEqual(
                    [(r["scope"], r["ok"], r["length"]) for r in out["results"]],
                    [("objects", True, len(TOKEN)), ("secrets", True, len(TOKEN))],
                )

    def test_identity_shell_reports_failure_without_body(self):
        e = dict(self.env("azure"))
        e["AZURE_AUTHORITY_HOST"] = self.gcs  # wrong endpoint: 404
        r = subprocess.run(
            ["bash", "-s"],
            input=probes.identity_shell(["objects"]),
            capture_output=True,
            text=True,
            timeout=60,
            env=e,
        )
        out = json.loads(r.stdout.strip().splitlines()[-1])
        self.assertFalse(out["results"][0]["ok"])
        self.assertIn("entra token request failed", out["results"][0]["error"])

    def test_objects_shell_roundtrip(self):
        for p, url in (
            ("gcp", "gs://example-tenant-backups/conformance/r1.txt"),
            ("azure", "az://staxle/example-tenant-backups/conformance/r1.txt"),
        ):
            with self.subTest(provider=p):
                out = self.run_script(
                    ["bash", "-s"],
                    probes.objects_shell(url, "axle-conformance r1\n"),
                    p,
                )
                self.assertEqual(
                    [(s["step"], s["ok"]) for s in out["steps"]],
                    [
                        ("put", True),
                        ("stat", True),
                        ("get", True),
                        ("rm", True),
                        ("gone", True),
                    ],
                    out,
                )

    def test_node_identity_with_the_service_modules(self):
        for kind in ("sidecar", "control-api"):
            with self.subTest(kind=kind):
                script = self.node_script(
                    kind, probes.identity_node(kind, ["objects", "secrets", "graph"])
                )
                out = self.run_script(
                    ["node", "--input-type=module", "-"], script, "azure"
                )
                self.assertEqual(out.get("setupError"), None, out)
                self.assertEqual(
                    [(r["scope"], r["ok"]) for r in out["results"]],
                    [("objects", True), ("secrets", True), ("graph", True)],
                )

    def test_node_objects_roundtrip_with_the_service_modules(self):
        for kind in ("sidecar", "control-api"):
            with self.subTest(kind=kind):
                script = self.node_script(
                    kind,
                    probes.objects_node(
                        kind, f"az://staxle/backups/conformance/{kind}.txt", "payload\n"
                    ),
                )
                out = self.run_script(
                    ["node", "--input-type=module", "-"], script, "azure"
                )
                self.assertEqual(
                    [(s["step"], s["ok"]) for s in out["steps"]],
                    [
                        ("put", True),
                        ("stat", True),
                        ("get", True),
                        ("rm", True),
                        ("gone", True),
                    ],
                    out,
                )

    def test_node_audit_overwrite(self):
        url = "az://staxle/hub-audit/audit/2026/10/23/x.jsonl"
        put = self.node_script(
            "control-api",
            probes.objects_node("control-api", url, '{"id":"x"}\n')
            .replace("await step('rm'", "// await step('rm'")
            .replace("await step('gone'", "// await step('gone'"),
        )
        self.run_script(["node", "--input-type=module", "-"], put, "azure")
        out = self.run_script(
            ["node", "--input-type=module", "-"],
            self.node_script("control-api", probes.audit_node(url)),
            "azure",
        )
        steps = {s["step"]: s for s in out["steps"]}
        self.assertTrue(steps["append-only overwrite (if-none-match)"]["ok"])
        self.assertIn(
            "refused HTTP 409", steps["append-only overwrite (if-none-match)"]["detail"]
        )
        # the fake store has no immutability policy, so the unconditional rewrite (same bytes) is caught as ACCEPTED
        self.assertFalse(steps["unconditional overwrite (immutability policy)"]["ok"])
        self.assertIn(
            "ACCEPTED", steps["unconditional overwrite (immutability policy)"]["detail"]
        )

    def test_node_secret_read_prints_status_only(self):
        targets = [
            {"label": "denied", "url": f"{self.gcs}/storage/v1/b/none/o/x?alt=media"}
        ]
        out = self.run_script(
            ["node", "--input-type=module", "-"],
            self.node_script("sidecar", probes.secret_read_node("sidecar", targets)),
            "azure",
        )
        self.assertEqual(list(out["results"][0]), ["label", "status"])


if __name__ == "__main__":
    unittest.main()
