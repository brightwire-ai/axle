#!/usr/bin/env python3
"""Unit tests for tools/ci/kind-smoke.sh using stub kind/kubectl/helm binaries."""

from __future__ import annotations

import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = REPO_ROOT / "tools" / "ci" / "kind-smoke.sh"

sys.path.insert(0, str(REPO_ROOT / "ci"))
from lint_report import layering_pattern  # noqa: E402

PLATFORM_RENDER = textwrap.dedent(
    """\
    ---
    apiVersion: v1
    kind: Namespace
    metadata:
      name: platform
    ---
    apiVersion: networking.k8s.io/v1
    kind: NetworkPolicy
    metadata:
      name: platform-default-deny
      namespace: platform
    spec:
      podSelector: {}
    ---
    apiVersion: admissionregistration.k8s.io/v1
    kind: ValidatingAdmissionPolicy
    metadata:
      name: axle-image-digest-pinned
    spec:
      failurePolicy: Fail
    ---
    apiVersion: admissionregistration.k8s.io/v1
    kind: ValidatingAdmissionPolicyBinding
    metadata:
      name: axle-image-digest-pinned
    spec:
      policyName: axle-image-digest-pinned
    ---
    apiVersion: admissionregistration.k8s.io/v1
    kind: ValidatingAdmissionPolicy
    metadata:
      name: axle-tenant-namespace-labels
    spec:
      failurePolicy: Fail
    ---
    apiVersion: admissionregistration.k8s.io/v1
    kind: ValidatingAdmissionPolicyBinding
    metadata:
      name: axle-tenant-namespace-labels
    spec:
      policyName: axle-tenant-namespace-labels
    """
)

HUB_RENDER = textwrap.dedent(
    """\
    ---
    apiVersion: external-secrets.io/v1
    kind: ClusterSecretStore
    metadata:
      name: axle-platform
    spec: {}
    ---
    apiVersion: external-secrets.io/v1
    kind: ExternalSecret
    metadata:
      name: keycloak-admin
      namespace: platform
    spec: {}
    ---
    apiVersion: networking.gke.io/v1
    kind: HealthCheckPolicy
    metadata:
      name: keycloak-hc
      namespace: platform
    spec: {}
    ---
    apiVersion: v1
    kind: ServiceAccount
    metadata:
      name: llm-proxy
      namespace: platform
    ---
    apiVersion: networking.k8s.io/v1
    kind: NetworkPolicy
    metadata:
      name: keycloak-ingress
      namespace: platform
    spec:
      podSelector: {}
    ---
    apiVersion: batch/v1
    kind: Job
    metadata:
      name: realm-bootstrap
      namespace: platform
    spec: {}
    """
)

SPOKE_RENDER = textwrap.dedent(
    """\
    ---
    apiVersion: external-secrets.io/v1
    kind: SecretStore
    metadata:
      name: tenant-store
      namespace: spoke-example
    spec: {}
    ---
    apiVersion: external-secrets.io/v1
    kind: ExternalSecret
    metadata:
      name: tenant-env
      namespace: spoke-example
    spec: {}
    ---
    apiVersion: gateway.networking.k8s.io/v1
    kind: HTTPRoute
    metadata:
      name: gateway
      namespace: spoke-example
    spec: {}
    ---
    apiVersion: v1
    kind: ConfigMap
    metadata:
      name: axle-policy
      namespace: spoke-example
    data: {}
    ---
    apiVersion: apps/v1
    kind: Deployment
    metadata:
      name: gateway
      namespace: spoke-example
    spec: {}
    ---
    apiVersion: rbac.authorization.k8s.io/v1
    kind: Role
    metadata:
      name: sidecar
      namespace: spoke-example
    rules: []
    """
)

STUB_KIND = textwrap.dedent(
    """\
    #!/usr/bin/env python3
    import json, os, sys
    with open(os.environ["STUB_LOG"], "a", encoding="utf-8") as fh:
        fh.write(json.dumps({"bin": "kind", "args": sys.argv[1:]}) + "\\n")
    """
)

STUB_HELM = textwrap.dedent(
    """\
    #!/usr/bin/env python3
    import json, os, sys
    args = sys.argv[1:]
    with open(os.environ["STUB_LOG"], "a", encoding="utf-8") as fh:
        fh.write(json.dumps({"bin": "helm", "args": args}) + "\\n")
    joined = " ".join(args)
    if "axle-platform" in joined:
        sys.stdout.write(open(os.environ["STUB_PLATFORM_YAML"], encoding="utf-8").read())
    elif "axle-hub" in joined:
        sys.stdout.write(open(os.environ["STUB_HUB_YAML"], encoding="utf-8").read())
    elif "axle-spoke" in joined:
        sys.stdout.write(open(os.environ["STUB_SPOKE_YAML"], encoding="utf-8").read())
    else:
        sys.stderr.write(f"unexpected helm chart in args: {args}\\n")
        sys.exit(2)
    """
)

STUB_KUBECTL = textwrap.dedent(
    """\
    #!/usr/bin/env python3
    import json, os, re, sys

    args = sys.argv[1:]
    manifest = None
    for idx, arg in enumerate(args):
        if arg in ("-f", "--filename") and idx + 1 < len(args):
            target = args[idx + 1]
            if target == "-":
                manifest = sys.stdin.read()
            else:
                with open(target, encoding="utf-8") as fh:
                    manifest = fh.read()
            break

    entry = {"bin": "kubectl", "args": args, "manifest": manifest}
    with open(os.environ["STUB_LOG"], "a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry) + "\\n")

    if "--dry-run=server" in args and manifest is not None:
        if "nginx:latest" in manifest:
            if os.environ.get("STUB_UNPINNED_ERROR"):
                sys.stderr.write(os.environ["STUB_UNPINNED_ERROR"] + "\\n")
                sys.exit(1)
            if os.environ.get("STUB_ACCEPT_UNPINNED") == "1":
                print("pod/smoke-unpinned-pod created (server dry run)")
                sys.exit(0)
            accept_count = int(os.environ.get("STUB_ACCEPT_UNPINNED_COUNT", "0"))
            if accept_count > 0:
                counter_path = os.environ["STUB_COUNTER_FILE"]
                seen = 0
                if os.path.exists(counter_path):
                    with open(counter_path, encoding="utf-8") as cfh:
                        seen = int(cfh.read().strip() or "0")
                with open(counter_path, "w", encoding="utf-8") as cfh:
                    cfh.write(str(seen + 1))
                if seen < accept_count:
                    print("pod/smoke-unpinned-pod created (server dry run)")
                    sys.exit(0)
            sys.stderr.write(
                'Error from server (Invalid): validating admission policy '
                '"axle-image-digest-pinned" denied the request: '
                'axle: image tag placeholder or :latest is not allowed in tenant namespaces: '
                'app=nginx:latest\\n'
            )
            sys.exit(1)

        if "@sha256:" in manifest:
            required_checks = [
                (r"automountServiceAccountToken:\\s*false", "automountServiceAccountToken: false"),
                (r"limits:", "resources.limits"),
                (r"cpu:", "cpu limit"),
                (r"memory:", "memory limit"),
                (r"@sha256:[a-fA-F0-9]{64}", "64-hex sha256 digest"),
            ]
            for pattern, label in required_checks:
                if not re.search(pattern, manifest):
                    sys.stderr.write(f"positive pod missing required VAP field: {label}\\n")
                    sys.exit(1)
            for forbidden in ("hostPath:", "privileged: true", "allowPrivilegeEscalation: true", "hostNetwork: true"):
                if forbidden in manifest:
                    sys.stderr.write(f"positive pod contains forbidden VAP field: {forbidden}\\n")
                    sys.exit(1)
            print("pod/smoke-pinned-pod created (server dry run)")
            sys.exit(0)

    if "--dry-run=client" in args and manifest is not None:
        for crd_group in (
            "external-secrets.io/",
            "gateway.networking.k8s.io/",
            "networking.gke.io/",
            "alb.networking.azure.io/",
            "cert-manager.io/",
        ):
            if crd_group in manifest:
                sys.stderr.write(f"unexpected CRD group in client dry-run: {crd_group}\\n")
                sys.exit(1)
        if "kind:" not in manifest:
            sys.stderr.write("empty manifest in client dry-run\\n")
            sys.exit(1)
        print("client dry run ok")
        sys.exit(0)
    """
)


def write_executable(path: Path, content: str) -> None:
    path.write_text(content, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


class KindSmokeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self.tmp.name)
        self.bin_dir = self.tmp_path / "bin"
        self.bin_dir.mkdir()
        self.log_path = self.tmp_path / "calls.jsonl"
        self.counter_path = self.tmp_path / "counter.txt"

        self.platform_yaml = self.tmp_path / "platform.yaml"
        self.hub_yaml = self.tmp_path / "hub.yaml"
        self.spoke_yaml = self.tmp_path / "spoke.yaml"
        self.platform_yaml.write_text(PLATFORM_RENDER, encoding="utf-8")
        self.hub_yaml.write_text(HUB_RENDER, encoding="utf-8")
        self.spoke_yaml.write_text(SPOKE_RENDER, encoding="utf-8")

        write_executable(self.bin_dir / "kind", STUB_KIND)
        write_executable(self.bin_dir / "helm", STUB_HELM)
        write_executable(self.bin_dir / "kubectl", STUB_KUBECTL)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def run_script(
        self, *args: str, extra_env: dict[str, str] | None = None
    ) -> tuple[subprocess.CompletedProcess[str], list[dict[str, object]]]:
        env = os.environ.copy()
        env["PATH"] = f"{self.bin_dir}:{env['PATH']}"
        env["STUB_LOG"] = str(self.log_path)
        env["STUB_COUNTER_FILE"] = str(self.counter_path)
        env["STUB_PLATFORM_YAML"] = str(self.platform_yaml)
        env["STUB_HUB_YAML"] = str(self.hub_yaml)
        env["STUB_SPOKE_YAML"] = str(self.spoke_yaml)
        env["VAP_WAIT_SLEEP_SECONDS"] = "0"
        if extra_env:
            env.update(extra_env)

        proc = subprocess.run(
            [str(SCRIPT_PATH), *args],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            env=env,
        )
        calls: list[dict[str, object]] = []
        if self.log_path.exists():
            for line in self.log_path.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    calls.append(json.loads(line))
        return proc, calls

    def test_happy_path_creates_validates_and_cleans_up(self) -> None:
        proc, calls = self.run_script()
        self.assertEqual(
            proc.returncode,
            0,
            f"expected exit 0\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}",
        )

        kind_calls = [c["args"] for c in calls if c["bin"] == "kind"]
        self.assertTrue(
            any(
                args[:2] == ["create", "cluster"] and "axle-kind-smoke" in args
                for args in kind_calls
            ),
            f"expected kind create cluster, got: {kind_calls}",
        )
        self.assertTrue(
            any(
                args[:2] == ["delete", "cluster"] and "axle-kind-smoke" in args
                for args in kind_calls
            ),
            f"expected kind delete cluster on exit, got: {kind_calls}",
        )

        kubectl_calls = [c for c in calls if c["bin"] == "kubectl"]
        self.assertTrue(
            any(
                "wait" in c["args"] and "--for=condition=Ready" in c["args"]
                for c in kubectl_calls
            ),
            f"expected node Ready wait, got: {kubectl_calls}",
        )

        ns_applies = [
            c
            for c in kubectl_calls
            if "apply" in c["args"]
            and isinstance(c["manifest"], str)
            and "kind: Namespace" in c["manifest"]
        ]
        self.assertEqual(
            len(ns_applies), 1, f"expected 1 Namespace apply: {ns_applies}"
        )
        ns_manifest = str(ns_applies[0]["manifest"])
        self.assertIn("name: spoke-axle-smoke-test", ns_manifest)
        self.assertIn("axle.dev/tenant:", ns_manifest)
        self.assertIn("axle.dev/profile:", ns_manifest)
        self.assertIn("axle.dev/managed-by: argo", ns_manifest)

        vap_applies = [
            c
            for c in kubectl_calls
            if "apply" in c["args"]
            and "--dry-run=server" not in c["args"]
            and "--dry-run=client" not in c["args"]
            and isinstance(c["manifest"], str)
            and "kind: ValidatingAdmissionPolicy" in c["manifest"]
        ]
        self.assertEqual(len(vap_applies), 1, f"expected 1 VAP apply: {vap_applies}")
        vap_manifest = str(vap_applies[0]["manifest"])
        self.assertIn("kind: ValidatingAdmissionPolicy\n", vap_manifest)
        self.assertIn("kind: ValidatingAdmissionPolicyBinding\n", vap_manifest)
        self.assertNotIn("kind: NetworkPolicy", vap_manifest)
        self.assertNotIn("kind: Namespace", vap_manifest)

        server_dry_runs = [c for c in kubectl_calls if "--dry-run=server" in c["args"]]
        self.assertEqual(
            len(server_dry_runs),
            2,
            f"expected negative + positive server dry-run: {server_dry_runs}",
        )
        self.assertIn("nginx:latest", str(server_dry_runs[0]["manifest"]))
        self.assertIn(
            "ghcr.io/example/app@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            str(server_dry_runs[1]["manifest"]),
        )
        self.assertIn("axle-image-digest-pinned", proc.stdout)

        helm_calls = [" ".join(c["args"]) for c in calls if c["bin"] == "helm"]
        self.assertTrue(any("axle-platform" in h for h in helm_calls), helm_calls)
        self.assertTrue(any("axle-hub" in h for h in helm_calls), helm_calls)
        self.assertTrue(any("axle-spoke" in h for h in helm_calls), helm_calls)

        client_dry_runs = [c for c in kubectl_calls if "--dry-run=client" in c["args"]]
        self.assertEqual(
            len(client_dry_runs),
            2,
            f"expected client dry-run for hub and spoke: {client_dry_runs}",
        )
        self.assertIn("kind: Job", str(client_dry_runs[0]["manifest"]))
        self.assertIn("kind: Deployment", str(client_dry_runs[1]["manifest"]))

    def test_regression_unpinned_pod_accepted_exits_nonzero_and_deletes_cluster(
        self,
    ) -> None:
        proc, calls = self.run_script(
            extra_env={"STUB_ACCEPT_UNPINNED": "1", "VAP_WAIT_ATTEMPTS": "3"}
        )
        self.assertNotEqual(
            proc.returncode,
            0,
            "kind-smoke.sh must fail when an unpinned :latest pod is accepted",
        )
        unpinned_attempts = [
            c
            for c in calls
            if c["bin"] == "kubectl"
            and "--dry-run=server" in c["args"]
            and isinstance(c["manifest"], str)
            and "nginx:latest" in c["manifest"]
        ]
        self.assertEqual(
            len(unpinned_attempts),
            3,
            f"expected 3 bounded retry attempts, got: {len(unpinned_attempts)}",
        )
        kind_calls = [c["args"] for c in calls if c["bin"] == "kind"]
        self.assertTrue(
            any(
                args[:2] == ["delete", "cluster"] and "axle-kind-smoke" in args
                for args in kind_calls
            ),
            f"EXIT trap must still delete kind cluster on failure, got: {kind_calls}",
        )

    def test_unrelated_error_fails_and_deletes_cluster(self) -> None:
        proc, calls = self.run_script(
            extra_env={
                "STUB_UNPINNED_ERROR": "The connection to the server 127.0.0.1:6443 was refused",
                "VAP_WAIT_ATTEMPTS": "2",
            }
        )
        self.assertNotEqual(
            proc.returncode,
            0,
            "kind-smoke.sh must not treat an unrelated API error as a VAP denial",
        )
        kind_calls = [c["args"] for c in calls if c["bin"] == "kind"]
        self.assertTrue(
            any(
                args[:2] == ["delete", "cluster"] and "axle-kind-smoke" in args
                for args in kind_calls
            ),
            f"EXIT trap must still delete kind cluster on unrelated error, got: {kind_calls}",
        )

    def test_retry_succeeds_after_vap_cache_warms(self) -> None:
        proc, calls = self.run_script(
            extra_env={
                "STUB_ACCEPT_UNPINNED_COUNT": "1",
                "VAP_WAIT_ATTEMPTS": "3",
            }
        )
        self.assertEqual(
            proc.returncode,
            0,
            f"expected retry to pass on attempt 2\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}",
        )
        kubectl_calls = [c for c in calls if c["bin"] == "kubectl"]
        unpinned_attempts = [
            c
            for c in kubectl_calls
            if "--dry-run=server" in c["args"]
            and isinstance(c["manifest"], str)
            and "nginx:latest" in c["manifest"]
        ]
        self.assertEqual(
            len(unpinned_attempts),
            2,
            f"expected 2 attempts (accept on 1st, VAP denial on 2nd), got: {len(unpinned_attempts)}",
        )
        pinned_checks = [
            c
            for c in kubectl_calls
            if "--dry-run=server" in c["args"]
            and isinstance(c["manifest"], str)
            and "@sha256:" in c["manifest"]
        ]
        self.assertEqual(len(pinned_checks), 1)
        kind_calls = [c["args"] for c in calls if c["bin"] == "kind"]
        self.assertTrue(
            any(
                args[:2] == ["delete", "cluster"] and "axle-kind-smoke" in args
                for args in kind_calls
            ),
            f"expected kind delete cluster on exit, got: {kind_calls}",
        )

    def test_keep_cluster_skips_delete(self) -> None:
        proc, calls = self.run_script(
            "--cluster-name",
            "custom-smoke",
            "--keep-cluster",
            "--namespace",
            "custom-ns",
        )
        self.assertEqual(
            proc.returncode,
            0,
            f"expected exit 0\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}",
        )
        kind_calls = [c["args"] for c in calls if c["bin"] == "kind"]
        self.assertTrue(
            any(
                args[:2] == ["create", "cluster"] and "custom-smoke" in args
                for args in kind_calls
            ),
            kind_calls,
        )
        self.assertFalse(
            any(args[:2] == ["delete", "cluster"] for args in kind_calls),
            f"--keep-cluster must skip kind delete cluster, got: {kind_calls}",
        )
        kubectl_calls = [c for c in calls if c["bin"] == "kubectl"]
        self.assertTrue(
            any(
                isinstance(c["manifest"], str)
                and "name: spoke-custom-ns" in c["manifest"]
                for c in kubectl_calls
            ),
            "expected spoke-custom-ns namespace manifest",
        )

    def test_skip_cluster_create_skips_create_and_delete(self) -> None:
        proc, calls = self.run_script(
            "--skip-cluster-create",
            "--cluster-name",
            "existing-smoke",
            "--namespace",
            "spoke-existing",
        )
        self.assertEqual(
            proc.returncode,
            0,
            f"expected exit 0\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}",
        )
        kind_calls = [c["args"] for c in calls if c["bin"] == "kind"]
        self.assertEqual(
            kind_calls,
            [],
            f"--skip-cluster-create must skip both kind create and kind delete, got: {kind_calls}",
        )
        kubectl_calls = [c for c in calls if c["bin"] == "kubectl"]
        self.assertTrue(
            all(
                "--context" in c["args"] and "kind-existing-smoke" in c["args"]
                for c in kubectl_calls
            ),
            f"expected all kubectl calls to target kind-existing-smoke: {kubectl_calls}",
        )
        ns_applies = [
            c
            for c in kubectl_calls
            if isinstance(c["manifest"], str) and "kind: Namespace" in c["manifest"]
        ]
        self.assertEqual(len(ns_applies), 1)
        self.assertIn("name: spoke-existing", str(ns_applies[0]["manifest"]))
        self.assertNotIn("spoke-spoke-existing", str(ns_applies[0]["manifest"]))

    def test_layering_hygiene(self) -> None:
        self.assertTrue(SCRIPT_PATH.is_file(), f"missing script: {SCRIPT_PATH}")
        self.assertTrue(
            os.access(SCRIPT_PATH, os.X_OK),
            f"script must be executable: {SCRIPT_PATH}",
        )
        content = SCRIPT_PATH.read_text(encoding="utf-8")
        ci_yml = (REPO_ROOT / ".github" / "workflows" / "ci.yml").read_text(
            encoding="utf-8"
        )
        pattern = layering_pattern(ci_yml)
        matches = re.findall(pattern, content)
        self.assertEqual(
            matches,
            [],
            f"tenant or deployment identifiers found in {SCRIPT_PATH}: {matches}",
        )
        self.assertIn("example.com", content)


if __name__ == "__main__":
    unittest.main()
