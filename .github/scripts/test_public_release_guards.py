#!/usr/bin/env python3
"""Regression tests for public release artifact guards and workflow fork security (#1654)."""

from __future__ import annotations

import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools" / "release"))
import public_release_policy as policy  # noqa: E402

DISTRIBUTE_SH = ROOT / ".github" / "scripts" / "distribute.sh"
VERIFY_KEY = ROOT / "keys" / "brightwire-release.pub"
WORKFLOWS_DIR = ROOT / ".github" / "workflows"
SERVICES_DIR = ROOT / "services"

EXCLUDED_PUBLIC_PATHS = (
    "akaunting",
    "mcp/akaunting",
    "mcp-akaunting",
    "twenty",
    "documenso",
    "open-webui",
    "planka",
    "mattermost",
)

ALLOWED_PUBLIC_PATHS = (
    "mcp/planka",
    "mcp/mattermost",
    "packs/spoke-base",
)

TEST_DIGEST = "sha256:" + ("0" * 64)
TEST_REVISION = "a" * 40


def _make_stub(directory: Path, name: str, body: str) -> None:
    path = directory / name
    path.write_text(
        f"#!/usr/bin/env bash\nset -euo pipefail\n{body}\n", encoding="utf-8"
    )
    path.chmod(path.stat().st_mode | stat.S_IXUSR)


def _split_top_level_jobs(text: str) -> dict[str, str]:
    """Return mapping of top-level job id -> YAML slice under `jobs:`."""
    lines = text.splitlines()
    jobs_start = None
    for idx, line in enumerate(lines):
        if re.match(r"^jobs:\s*(#.*)?$", line):
            jobs_start = idx + 1
            break
    if jobs_start is None:
        return {}
    job_starts: list[tuple[int, str]] = []
    for idx in range(jobs_start, len(lines)):
        line = lines[idx]
        if line and not line.startswith(" ") and not line.startswith("#"):
            break
        match = re.match(r"^  ([A-Za-z0-9_-]+):\s*(#.*)?$", line)
        if match:
            job_starts.append((idx, match.group(1)))
    jobs: dict[str, str] = {}
    for pos, (start, name) in enumerate(job_starts):
        end = job_starts[pos + 1][0] if pos + 1 < len(job_starts) else len(lines)
        jobs[name] = "\n".join(lines[start:end])
    return jobs


def _workflow_events(text: str) -> set[str]:
    """Extract event names declared in top-level `on:`."""
    lines = text.splitlines()
    on_start = None
    for idx, line in enumerate(lines):
        if re.match(r"^on:\s*(#.*)?$", line):
            on_start = idx + 1
            break
    if on_start is None:
        return set()
    events: set[str] = set()
    for idx in range(on_start, len(lines)):
        line = lines[idx]
        if line and not line.startswith(" ") and not line.startswith("#"):
            break
        match = re.match(r"^  ([A-Za-z0-9_]+)\s*:", line)
        if match:
            events.add(match.group(1))
    return events


class DistributePublicGuardTest(unittest.TestCase):
    """Ensure distribute.sh refuses Akaunting and unmodified third-party module images."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.stub_bin = Path(self._tmp.name) / "bin"
        self.stub_bin.mkdir(parents=True, exist_ok=True)
        for cmd in ("jq", "python3", "bash"):
            found = shutil.which(cmd)
            self.assertIsNotNone(found, f"missing host tool {cmd}")
        _make_stub(
            self.stub_bin,
            "oras",
            "\n".join(
                [
                    'case "${1:-}" in',
                    '  manifest) shift; case "${1:-}" in',
                    f'    fetch) for a in "$@"; do case "$a" in us-central1-docker.pkg.dev/*) printf \'{{"digest":"{TEST_DIGEST}"}}\\n\'; exit 0 ;; esac; done; exit 1 ;;',
                    f'    fetch-config) printf \'{{"config":{{"Labels":{{"org.opencontainers.image.revision":"{TEST_REVISION}","org.opencontainers.image.version":"1.0.0"}}}}}}\\n\' ;;',
                    "    *) exit 0 ;;",
                    "  esac ;;",
                    "  *) exit 0 ;;",
                    "esac",
                ]
            ),
        )
        _make_stub(self.stub_bin, "cosign", "exit 0")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _run_dry_run(self, ref_path: str) -> subprocess.CompletedProcess[str]:
        src_reg = "us-central1-docker.pkg.dev/example/axle-images"
        env = os.environ.copy()
        env["PATH"] = f"{self.stub_bin}:{env.get('PATH', '')}"
        env["SOURCE_REGISTRY"] = src_reg
        env["DIST"] = "ghcr.io/brightwire-ai/axle"
        env["VERIFY_KEY"] = str(VERIFY_KEY)
        env["OUT"] = str(Path(self._tmp.name) / "out")
        return subprocess.run(
            [
                "bash",
                str(DISTRIBUTE_SH),
                "--dry-run",
                f"{src_reg}/{ref_path}@{TEST_DIGEST}",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )

    def test_refuses_excluded_public_distribution_paths(self) -> None:
        for path in EXCLUDED_PUBLIC_PATHS:
            with self.subTest(path=path):
                res = self._run_dry_run(path)
                combined = res.stdout + res.stderr
                self.assertNotEqual(res.returncode, 0, combined)
                self.assertIn("excluded from public distribution", combined, combined)
                self.assertNotIn("would copy", combined, combined)

    def test_allows_brightwire_mcp_and_pack_paths(self) -> None:
        for path in ALLOWED_PUBLIC_PATHS:
            with self.subTest(path=path):
                res = self._run_dry_run(path)
                combined = res.stdout + res.stderr
                self.assertEqual(res.returncode, 0, combined)
                self.assertNotIn(
                    "excluded from public distribution", combined, combined
                )
                self.assertIn("would copy", combined, combined)


class BuildManifestsPublicGuardTest(unittest.TestCase):
    """Confirm no service build manifest builds Akaunting or third-party module base images."""

    def test_no_excluded_build_manifest_exists(self) -> None:
        manifest_keys = sorted(
            path.parent.relative_to(SERVICES_DIR).as_posix()
            for path in SERVICES_DIR.rglob("build.yaml")
        )
        self.assertTrue(manifest_keys, "expected at least one services/**/build.yaml")
        for excluded in EXCLUDED_PUBLIC_PATHS:
            self.assertNotIn(excluded, manifest_keys)


class WorkflowForkSecretAuditTest(unittest.TestCase):
    """Verify fork-PR safety across .github/workflows/*.yml (Scope 4 & AC 3)."""

    def test_pull_request_target_workflows_pin_base_checkout_and_use_no_secrets(
        self,
    ) -> None:
        for wf in sorted(WORKFLOWS_DIR.glob("*.yml")):
            text = wf.read_text(encoding="utf-8")
            events = _workflow_events(text)
            if "pull_request_target" not in events:
                continue
            with self.subTest(workflow=wf.name):
                self.assertNotRegex(text, r"\$\{\{[^}]*\bsecrets\.[A-Za-z0-9_]+")
                self.assertIn("ref: ${{ github.event.pull_request.base.sha }}", text)
                self.assertNotRegex(
                    text, r"ref:\s*\$\{\{\s*github\.event\.pull_request\.head"
                )

    def test_pull_request_workflows_never_reference_secrets(self) -> None:
        # Only explicitly gated non-PR release jobs may dispatch testbed wake (#1908).
        allowed_non_pr_job_secrets = {
            ("build-images.yml", "release"): {"AXLE_TESTBED_DISPATCH_TOKEN"},
            ("publish-charts.yml", "release"): {"AXLE_TESTBED_DISPATCH_TOKEN"},
        }
        secret_expr_re = re.compile(r"\$\{\{[^}]*\bsecrets\.([A-Za-z0-9_]+)")
        for wf in sorted(WORKFLOWS_DIR.glob("*.yml")):
            text = wf.read_text(encoding="utf-8")
            events = _workflow_events(text)
            if "pull_request" not in events:
                continue
            jobs = _split_top_level_jobs(text)
            prefix = re.split(r"^jobs:\s*(?:#.*)?$", text, maxsplit=1, flags=re.M)[0]
            with self.subTest(workflow=wf.name, section="top-level"):
                self.assertEqual(secret_expr_re.findall(prefix), [])
            for job_name, job_text in jobs.items():
                found = set(secret_expr_re.findall(job_text))
                if not found:
                    continue
                allowed = allowed_non_pr_job_secrets.get((wf.name, job_name), set())
                with self.subTest(workflow=wf.name, job=job_name):
                    self.assertTrue(
                        found.issubset(allowed),
                        f"unexpected secret(s) in PR-triggered workflow {wf.name} job {job_name}: {sorted(found - allowed)}",
                    )
                    if job_name == "release" and wf.name == "build-images.yml":
                        self.assertIn("github.event_name != 'pull_request'", job_text)
                        self.assertIn("github.ref == 'refs/heads/main'", job_text)
                    elif job_name == "release" and wf.name == "publish-charts.yml":
                        self.assertIn("needs: publish", job_text)
                        self.assertIn("needs.publish.result == 'success'", job_text)
                        self.assertIn(
                            "github.event_name != 'pull_request'", jobs["publish"]
                        )

    def test_publish_and_release_jobs_gated_off_pull_requests(self) -> None:
        build_images = (WORKFLOWS_DIR / "build-images.yml").read_text(encoding="utf-8")
        bi_jobs = _split_top_level_jobs(build_images)
        self.assertIn("github.event_name != 'pull_request'", bi_jobs["publish"])
        self.assertIn("github.event_name != 'merge_group'", bi_jobs["publish"])
        self.assertIn("github.event_name == 'workflow_dispatch'", bi_jobs["distribute"])
        self.assertIn("github.event_name != 'pull_request'", bi_jobs["release"])

        publish_charts = (WORKFLOWS_DIR / "publish-charts.yml").read_text(
            encoding="utf-8"
        )
        pc_jobs = _split_top_level_jobs(publish_charts)
        self.assertIn("github.event_name != 'pull_request'", pc_jobs["publish"])
        self.assertIn("github.event_name != 'merge_group'", pc_jobs["publish"])
        self.assertIn("needs: publish", pc_jobs["release"])
        self.assertIn("needs.publish.result == 'success'", pc_jobs["release"])

        release_wf = (WORKFLOWS_DIR / "release.yml").read_text(encoding="utf-8")
        rel_events = _workflow_events(release_wf)
        self.assertNotIn("pull_request", rel_events)
        self.assertNotIn("pull_request_target", rel_events)

    def test_publish_charts_skips_blocked_public_chart_before_copy(self) -> None:
        publish_charts = (WORKFLOWS_DIR / "publish-charts.yml").read_text(
            encoding="utf-8"
        )
        step_match = re.search(
            r"^      - id: dist\n        name: sign and distribute charts\n(.*?)(?=^      - |^  [A-Za-z0-9_-]+:|\Z)",
            publish_charts,
            re.MULTILINE | re.DOTALL,
        )
        self.assertIsNotNone(
            step_match, "expected `id: dist` on sign and distribute charts step"
        )
        step_body = step_match.group(1)

        src_sign_match = re.search(
            r'cosign_retry\.sh sign --yes --key "\$KEY"[^\n]*"\$src@\$digest"',
            step_body,
        )
        blocked_idx = step_body.find(
            'release_manifest.py is-blocked --kind chart --name "$chart" --registry "$dist"'
        )
        copy_idx = step_body.find('crane copy "$src@$digest" "$dst:$version"')
        self.assertIsNotNone(src_sign_match, "expected private source signing")
        src_sign_idx = src_sign_match.start()
        self.assertNotEqual(blocked_idx, -1, "expected is-blocked guard")
        self.assertNotEqual(copy_idx, -1, "expected crane copy to $dst")
        self.assertLess(
            src_sign_idx, blocked_idx, "source chart must still be signed first"
        )
        self.assertLess(
            blocked_idx,
            copy_idx,
            "is-blocked check must run before crane copy to $dst",
        )
        self.assertIn("SKIP_PUBLIC_DIST", step_body)
        self.assertIn("continue", step_body)
        self.assertIn("release/chart-*.json", step_body)
        self.assertIn("has_fragments=true", step_body)
        self.assertIn("has_fragments=false", step_body)

        ft_idx = step_body.find("tools/fleet/pack-template.py")
        chart_guard_idx = step_body.find(
            'compgen -G "$RUNNER_TEMP/release/chart-*.json"'
        )
        self.assertNotEqual(ft_idx, -1)
        self.assertNotEqual(chart_guard_idx, -1)
        self.assertLess(
            chart_guard_idx,
            ft_idx,
            "fleet-template push must be gated on emitted chart fragments",
        )

        self.assertIn(
            "steps.plan.outputs.charts != '' && vars.AXLE_DIST_REGISTRY != '' && steps.dist.outputs.has_fragments == 'true'",
            publish_charts,
        )

        script = ROOT / ".github" / "scripts" / "release_manifest.py"
        for chart, reg, expected in (
            ("module-akaunting", "ghcr.io/brightwire-ai/axle", "true"),
            ("axle-hub", "ghcr.io/brightwire-ai/axle", "false"),
            (
                "module-akaunting",
                "us-docker.pkg.dev/example/axle-charts",
                "false",
            ),
        ):
            with self.subTest(chart=chart, registry=reg):
                res = subprocess.run(
                    [
                        "bash",
                        "-euo",
                        "pipefail",
                        "-c",
                        'blocked=$(python3 "$1" is-blocked --kind chart --name "$2" --registry "$3"); printf "%s" "$blocked"',
                        "_",
                        str(script),
                        chart,
                        reg,
                    ],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertEqual(res.stdout, expected)


DIGEST = "sha256:" + ("a" * 64)
PUBLISH = ROOT / ".github" / "scripts" / "release_publish.sh"
IMPORT = ROOT / "tools" / "release" / "import-release.sh"
DIST = "ghcr.io/example/axle"
VERSION = "0.0.0-dev.20261209120000"
GITHUB_ENV = {
    "GITHUB_SHA": "1" * 40,
    "GITHUB_REPOSITORY": "example-org/axle",
    "GITHUB_RUN_ID": "42",
    "GITHUB_RUN_ATTEMPT": "1",
    "GITHUB_SERVER_URL": "https://github.com",
    "GITHUB_REF": "refs/heads/main",
    "GITHUB_WORKFLOW_REF": "example-org/axle/.github/workflows/build-images.yml@refs/heads/main",
}


def _image_entry(name: str) -> dict:
    repo = f"{DIST}/{name}"
    return {
        "name": name,
        "repository": repo,
        "digest": DIGEST,
        "commit": "1" * 40,
        "tag": "dev-1111111",
        "signature": f"{repo}@sha256:{'b' * 64}",
        "provenance": {
            "predicateType": "https://slsa.dev/provenance/v1",
            "ref": f"{repo}@sha256:{'c' * 64}",
        },
    }


def _pack_entry(name: str) -> dict:
    repo = f"{DIST}/packs/{name}"
    entry = {
        "name": name,
        "version": "1.2.3",
        "repository": repo,
        "digest": "sha256:" + ("d" * 64),
        "commit": "2" * 40,
        "signature": f"{repo}@sha256:{'e' * 64}",
        "kind": "shared",
    }
    if name.startswith("tenants/"):
        entry["kind"] = "tenant"
        entry["tenant"] = name.split("/", 1)[1]
    return entry


def _write_fragment(directory: Path, kind: str, name: str) -> None:
    entry = _pack_entry(name) if kind == "packs" else _image_entry(name)
    safe = name.replace("/", "-")
    (directory / f"{kind}-{safe}.json").write_text(
        json.dumps({"kind": kind, "entry": entry}), encoding="utf-8"
    )


class PublicAllowlistTest(unittest.TestCase):
    def test_allowlist_file_is_public_safe(self) -> None:
        self.assertEqual(policy.allowlist_problems(), [])

    def test_generic_packs_and_platform_images_are_allowlisted(self) -> None:
        allow = policy.load_allowlist()
        self.assertIn("packs/hub", allow)
        self.assertIn("packs/spoke-base", allow)
        self.assertNotIn("charts/axle-fleet-template", allow)
        for name in policy.platform_image_names():
            if name in policy.HELD_BACK:
                self.assertEqual(policy.refusal(name), policy.REASON_HELD_BACK, name)
                self.assertNotIn(name, allow, name)
                continue
            self.assertIn(name, allow, name)
        for path in ALLOWED_PUBLIC_PATHS:
            self.assertIsNone(policy.refusal(path), path)

    def test_tenant_excluded_and_held_back_paths_are_refused(self) -> None:
        self.assertEqual(
            policy.refusal("packs/tenants/example-tenant"), policy.REASON_TENANT
        )
        for path in EXCLUDED_PUBLIC_PATHS:
            self.assertEqual(policy.refusal(path), policy.REASON_EXCLUDED, path)
        self.assertEqual(
            policy.refusal("charts/module-akaunting"), policy.REASON_EXCLUDED
        )
        self.assertEqual(policy.refusal("charts/module-planka"), policy.REASON_EXCLUDED)
        for name in policy.HELD_BACK:
            self.assertEqual(policy.refusal(name), policy.REASON_HELD_BACK, name)
            self.assertNotIn(name, policy.load_allowlist())
        self.assertEqual(
            policy.refusal("not-a-platform-image"), policy.REASON_ALLOWLIST
        )

    def test_manifest_check_fails_on_tenant_excluded_and_other_paths(self) -> None:
        doc = {
            "images": [
                _image_entry("gateway"),
                _image_entry("planka"),
                _image_entry("mcp-aws"),
                _image_entry("not-a-platform-image"),
            ],
            "charts": [],
            "packs": [
                _pack_entry("hub"),
                _pack_entry("spoke-base"),
                _pack_entry("tenants/example-tenant"),
            ],
        }
        refused = "\n".join(policy.manifest_refusals(doc))
        self.assertIn("packs/tenants/example-tenant: tenant pack", refused)
        self.assertIn("planka: excluded from public distribution", refused)
        self.assertIn("mcp-aws: no public decision", refused)
        self.assertIn("not-a-platform-image: not on the public allowlist", refused)
        self.assertNotIn("gateway:", refused)
        self.assertNotIn("packs/hub:", refused)
        self.assertNotIn("packs/spoke-base:", refused)

    def test_project_keeps_only_allowlisted_entries(self) -> None:
        doc = {
            "schemaVersion": 1,
            "registry": DIST,
            "images": [_image_entry("gateway"), _image_entry("mcp-aws")],
            "charts": [],
            "packs": [_pack_entry("hub"), _pack_entry("tenants/example-tenant")],
        }
        projected, refused = policy.project(doc)
        self.assertEqual([e["name"] for e in projected["images"]], ["gateway"])
        self.assertEqual([e["name"] for e in projected["packs"]], ["hub"])
        self.assertTrue(refused)

    def test_mcp_crm_is_built_and_stays_out_of_the_public_manifest(self) -> None:
        self.assertIn("mcp-crm", policy.platform_image_names())
        self.assertEqual(policy.refusal("mcp-crm"), policy.REASON_HELD_BACK)
        self.assertNotIn("mcp-crm", policy.load_allowlist())
        doc = {
            "schemaVersion": 1,
            "registry": DIST,
            "images": [_image_entry("gateway"), _image_entry("mcp-crm")],
            "charts": [],
            "packs": [_pack_entry("hub")],
        }
        projected, refused = policy.project(doc)
        self.assertEqual([e["name"] for e in projected["images"]], ["gateway"])
        self.assertIn("mcp-crm: no public decision", refused)
        self.assertEqual(policy.allowlist_problems(), [])


class ReleasePublishPublicScopeTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.stub_bin = self.tmp / "bin"
        self.stub_bin.mkdir()
        self.log = self.tmp / "log"
        self.frags = self.tmp / "frags"
        self.frags.mkdir()
        self._stub_tools()

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _stub_tools(self) -> None:
        _make_stub(
            self.stub_bin,
            "crane",
            "\n".join(
                [
                    'case "${1:-}" in',
                    "  digest)",
                    '    case "${2:-}" in',
                    "      *:main) echo 'NAME_UNKNOWN: not found' >&2; exit 1 ;;",
                    "      *) printf 'sha256:%s\\n' '" + ("a" * 64) + "' ;;",
                    "    esac ;;",
                    '  tag) printf \'%s\\n\' "$*" >> "$MOCK_LOG"; exit 0 ;;',
                    '  *) echo "crane unexpected: $*" >&2; exit 2 ;;',
                    "esac",
                ]
            ),
        )
        _make_stub(
            self.stub_bin,
            "oras",
            "\n".join(
                [
                    'case "${1:-}" in',
                    '  push) printf \'%s\\n\' "$*" >> "$MOCK_LOG"; exit 0 ;;',
                    '  *) echo "oras unexpected: $*" >&2; exit 2 ;;',
                    "esac",
                ]
            ),
        )
        _make_stub(self.stub_bin, "cosign", "exit 0")

    def _env(self) -> dict[str, str]:
        env = os.environ.copy()
        env["PATH"] = f"{self.stub_bin}:{env.get('PATH', '')}"
        py_libs = ROOT / ".tools" / "py"
        if py_libs.is_dir():
            env["PYTHONPATH"] = str(py_libs) + os.pathsep + env.get("PYTHONPATH", "")
        env["MOCK_LOG"] = str(self.log)
        env["DIST"] = DIST
        env["KEY"] = str(self.tmp / "key")
        env["VERSION"] = VERSION
        env["RUNNER_TEMP"] = str(self.tmp)
        env["VERIFY_ATTEMPTS"] = "1"
        env["VERIFY_DELAY"] = "0"
        env["AXLE_SKIP_FLEET_TEMPLATE"] = "1"
        env["GITHUB_STEP_SUMMARY"] = str(self.tmp / "summary.txt")
        env.pop("GH_TOKEN", None)
        env.pop("FLEET_TEMPLATE_DIGEST", None)
        env.pop("FLEET_TEMPLATE_SIGNATURE", None)
        env.pop("RELEASE_SCOPE", None)
        env.pop("DEPLOYMENT", None)
        env.pop("TENANTS", None)
        env.update(GITHUB_ENV)
        (self.tmp / "key").write_text("test-key\n", encoding="utf-8")
        return env

    def _publish(self, scope: str, **extra: str) -> subprocess.CompletedProcess[str]:
        env = self._env()
        env["RELEASE_SCOPE"] = scope
        env.update(extra)
        return subprocess.run(
            ["bash", str(PUBLISH), str(self.frags)],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )

    def test_public_scope_refuses_before_push(self) -> None:
        cases = (
            ("packs", "tenants/example-tenant", "tenant pack"),
            ("images", "planka", "excluded from public distribution"),
            ("images", "mcp-aws", "no public decision"),
            ("images", "not-a-platform-image", "not on the public allowlist"),
        )
        for kind, name, reason in cases:
            with self.subTest(name=name):
                for old in self.frags.glob("*.json"):
                    old.unlink()
                self.log.write_text("", encoding="utf-8")
                _write_fragment(self.frags, kind, name)
                res = self._publish("public")
                combined = res.stdout + res.stderr
                self.assertNotEqual(res.returncode, 0, combined)
                self.assertIn(reason, combined, combined)
                self.assertNotIn("push ", self.log.read_text(encoding="utf-8"))

    def test_public_scope_publishes_allowlisted_image(self) -> None:
        _write_fragment(self.frags, "images", "gateway")
        res = self._publish("public")
        combined = res.stdout + res.stderr
        self.assertEqual(res.returncode, 0, combined)
        log = self.log.read_text(encoding="utf-8")
        self.assertIn(f"{DIST}/public-releases:{VERSION}", log)
        self.assertNotIn(f"{DIST}/releases:{VERSION}", log)
        published = json.loads((self.tmp / "release.json").read_text(encoding="utf-8"))
        self.assertEqual([e["name"] for e in published["images"]], ["gateway"])
        self.assertEqual(published["packs"], [])

    def test_both_public_output_does_not_name_a_tenant_slug(self) -> None:
        slug = "example-tenant"
        template_digest = "sha256:" + ("f" * 64)
        (self.frags / "fleet-template.json").write_text(
            json.dumps(
                {
                    "kind": "fleetTemplate",
                    "entry": {
                        "name": "axle-fleet-template",
                        "repository": f"{DIST}/charts/axle-fleet-template",
                        "digest": template_digest,
                        "commit": "1" * 40,
                        "version": VERSION,
                    },
                }
            ),
            encoding="utf-8",
        )
        _write_fragment(self.frags, "images", "gateway")
        _write_fragment(self.frags, "images", "planka")
        _write_fragment(self.frags, "packs", f"tenants/{slug}")
        res = self._publish("both")
        combined = res.stdout + res.stderr
        self.assertEqual(res.returncode, 0, combined)
        self.assertIn("tenant packs: 1", combined)
        self.assertIn("excluded: 1", combined)
        public_parts = [combined]
        for path in (
            self.tmp / "summary.txt",
            self.log,
            self.tmp / "public-release.json",
        ):
            if path.exists():
                public_parts.append(path.read_text(encoding="utf-8"))
        public_text = "\n".join(public_parts)
        self.assertNotIn(slug, public_text)
        self.assertNotIn("planka", public_text)
        self.assertNotIn("example-deployment", public_text)
        private = json.loads((self.tmp / "release.json").read_text(encoding="utf-8"))
        omitted = (self.tmp / "private-omitted.txt").read_text(encoding="utf-8")
        self.assertIn(f"tenants/{slug}", omitted)
        self.assertIn(slug, json.dumps(private))
        public = json.loads(
            (self.tmp / "public-release.json").read_text(encoding="utf-8")
        )
        self.assertEqual(public["packs"], [])
        self.assertEqual([entry["name"] for entry in public["images"]], ["gateway"])
        self.assertNotIn(
            "axle-fleet-template", [entry["name"] for entry in public["charts"]]
        )
        self.assertEqual(public["fleetTemplate"]["digest"], template_digest)
        self.assertEqual(
            public["fleetTemplate"]["repository"], f"{DIST}/charts/axle-fleet-template"
        )

    def test_deployment_scope_keeps_only_the_named_tenant(self) -> None:
        _write_fragment(self.frags, "images", "gateway")
        _write_fragment(self.frags, "packs", "tenants/example-tenant")
        res = self._publish(
            "deployment",
            DEPLOYMENT="example-deployment",
            TENANTS="example-tenant",
        )
        combined = res.stdout + res.stderr
        self.assertEqual(res.returncode, 0, combined)
        log = self.log.read_text(encoding="utf-8")
        self.assertIn(f"{DIST}/deployments/example-deployment/releases:{VERSION}", log)
        self.assertNotIn(f"{DIST}/public-releases:{VERSION}", log)
        published = json.loads((self.tmp / "release.json").read_text(encoding="utf-8"))
        self.assertEqual(
            [e["name"] for e in published["packs"]], ["tenants/example-tenant"]
        )

    def test_deployment_scope_refuses_another_tenant_and_held_back_images(self) -> None:
        _write_fragment(self.frags, "packs", "tenants/example-tenant")
        _write_fragment(self.frags, "packs", "tenants/other-tenant")
        res = self._publish(
            "deployment",
            DEPLOYMENT="example-deployment",
            TENANTS="example-tenant",
        )
        combined = res.stdout + res.stderr
        self.assertNotEqual(res.returncode, 0, combined)
        self.assertIn("not a tenant of this deployment", combined)
        log = self.log.read_text(encoding="utf-8") if self.log.exists() else ""
        self.assertNotIn("push ", log)

        for old in self.frags.glob("*.json"):
            old.unlink()
        self.log.write_text("", encoding="utf-8")
        _write_fragment(self.frags, "images", "mail-inbound")
        res = self._publish(
            "deployment",
            DEPLOYMENT="example-deployment",
            TENANTS="example-tenant",
        )
        combined = res.stdout + res.stderr
        self.assertNotEqual(res.returncode, 0, combined)
        self.assertIn("no public decision", combined)
        self.assertNotIn("push ", self.log.read_text(encoding="utf-8"))


class ImportPublicManifestTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.stub_bin = self.tmp / "bin"
        self.stub_bin.mkdir()
        self.log = self.tmp / "log"
        self.manifest_path = self.tmp / "release.json"
        home = self.tmp / "home"
        docker = home / ".docker"
        docker.mkdir(parents=True)
        (docker / "config.json").write_text(
            '{"auths":{"ghcr.io":{"auth":"sentinel-ambient"}}}\n', encoding="utf-8"
        )
        self.home = home
        _make_stub(
            self.stub_bin,
            "cosign",
            'if [ "${MOCK_VERIFY_FAIL:-}" = 1 ]; then exit 1; fi\nexit 0',
        )
        _make_stub(
            self.stub_bin,
            "oras",
            "\n".join(
                [
                    'cfg="${DOCKER_CONFIG:-$HOME/.docker}/config.json"',
                    'if [ -f "$cfg" ] && grep -q sentinel-ambient "$cfg"; then',
                    '  echo "ambient registry credentials were used" >&2; exit 3',
                    "fi",
                    'case "${1:-}" in',
                    "  login) printf '%s\\n' login >> \"$MOCK_LOG\"; exit 0 ;;",
                    "  manifest)",
                    '    printf \'{"digest":"sha256:%s"}\\n\' \'' + ("a" * 64) + "' ;;",
                    '  pull) cp "$MOCK_MANIFEST" ./release.json ;;',
                    '  *) echo "oras unexpected: $*" >&2; exit 2 ;;',
                    "esac",
                ]
            ),
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _write_manifest(self, doc: dict) -> None:
        self.manifest_path.write_text(json.dumps(doc), encoding="utf-8")

    def _import(
        self,
        *args: str,
        run: str | None = None,
        verify_fail: bool = False,
    ) -> subprocess.CompletedProcess[str]:
        env = os.environ.copy()
        env["PATH"] = f"{self.stub_bin}:{env.get('PATH', '')}"
        py_libs = ROOT / ".tools" / "py"
        if py_libs.is_dir():
            env["PYTHONPATH"] = str(py_libs) + os.pathsep + env.get("PYTHONPATH", "")
        env["HOME"] = str(self.home)
        env["MOCK_LOG"] = str(self.log)
        env["MOCK_MANIFEST"] = str(self.manifest_path)
        env.pop("DOCKER_CONFIG", None)
        env.pop("SOURCE_USERNAME", None)
        env.pop("SOURCE_PASSWORD", None)
        if run:
            env["RUN"] = run
        if verify_fail:
            env["MOCK_VERIFY_FAIL"] = "1"
        return subprocess.run(
            [
                "bash",
                str(IMPORT),
                "--public",
                "--from",
                DIST,
                "--key",
                str(ROOT / "keys" / "brightwire-release.pub"),
                "--pins",
                str(self.tmp / "pins.yaml"),
                *args,
                "main",
                "registry.example/customer",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )

    def _public_doc(
        self,
        extra_images: list[dict] | None = None,
        extra_packs: list[dict] | None = None,
    ) -> dict:
        return {
            "schemaVersion": 1,
            "version": VERSION,
            "commit": "1" * 40,
            "createdAt": "2026-12-09T00:00:00Z",
            "source": {
                "repository": "example-org/axle",
                "ref": "refs/heads/main",
                "workflow": "build",
                "runId": "1",
                "runUrl": "https://example.test/run",
            },
            "registry": DIST,
            "images": [_image_entry("gateway"), *(extra_images or [])],
            "charts": [],
            "packs": [
                _pack_entry("hub"),
                _pack_entry("spoke-base"),
                *(extra_packs or []),
            ],
        }

    def test_dry_run_needs_no_registry_login(self) -> None:
        self._write_manifest(self._public_doc())
        res = self._import("--dry-run")
        combined = res.stdout + res.stderr
        self.assertEqual(res.returncode, 0, combined)
        self.assertIn("dry run:", combined)
        self.assertIn("verified image gateway", combined)
        self.assertIn("verified pack hub", combined)
        self.assertIn("verified pack spoke-base", combined)
        self.assertFalse((self.tmp / "pins.yaml").exists())
        log = self.log.read_text(encoding="utf-8") if self.log.exists() else ""
        self.assertNotIn("login", log)

    def test_dry_run_refuses_a_manifest_that_is_not_public(self) -> None:
        self._write_manifest(
            self._public_doc(
                extra_images=[_image_entry("planka"), _image_entry("mcp-aws")],
                extra_packs=[_pack_entry("tenants/example-tenant")],
            )
        )
        res = self._import("--dry-run")
        combined = res.stdout + res.stderr
        self.assertNotEqual(res.returncode, 0, combined)
        self.assertIn("packs/tenants/example-tenant: tenant pack", combined)
        self.assertIn("planka: excluded from public distribution", combined)
        self.assertIn("mcp-aws: no public decision", combined)
        self.assertIn("not public", combined)
        self.assertFalse((self.tmp / "pins.yaml").exists())

    def test_public_dry_run_writes_verified_manifest_for_adopt(self) -> None:
        digest = "sha256:" + ("f" * 64)
        doc = self._public_doc()
        doc["fleetTemplate"] = {
            "name": "axle-fleet-template",
            "repository": f"{DIST}/charts/axle-fleet-template",
            "digest": digest,
            "commit": "1" * 40,
            "version": VERSION,
        }
        self._write_manifest(doc)
        run = self.tmp / "run"
        run.mkdir()
        res = self._import("--dry-run", run=str(run))
        combined = res.stdout + res.stderr
        self.assertEqual(res.returncode, 0, combined)
        saved = json.loads((run / "release.manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["fleetTemplate"]["digest"], digest)
        self.assertEqual(
            saved["fleetTemplate"]["repository"], f"{DIST}/charts/axle-fleet-template"
        )
        dropped = self._public_doc()
        dropped["fleetTemplate"] = {
            "name": "axle-fleet-template",
            "repository": f"{DIST}/other/axle-fleet-template",
            "digest": digest,
            "commit": "1" * 40,
            "version": VERSION,
        }
        _kept, reason = policy.public_fleet_template(dropped)
        self.assertIsNone(_kept)
        self.assertEqual(reason, "fleetTemplate: not on the public charts path")
        self.assertNotIn("example-tenant", reason or "")

    def test_public_exits_when_verify_fails(self) -> None:
        self._write_manifest(self._public_doc())
        run = self.tmp / "run"
        run.mkdir()
        res = self._import("--dry-run", run=str(run), verify_fail=True)
        self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertFalse((run / "release.manifest.json").exists())

    def test_public_exits_when_fleet_template_repository_is_not_public(self) -> None:
        doc = self._public_doc()
        doc["fleetTemplate"] = {
            "name": "axle-fleet-template",
            "repository": "leak-foreign.example/charts/axle-fleet-template",
            "digest": "sha256:" + ("f" * 64),
            "commit": "1" * 40,
            "version": VERSION,
        }
        self._write_manifest(doc)
        run = self.tmp / "run"
        run.mkdir()
        res = self._import("--dry-run", run=str(run))
        combined = res.stdout + res.stderr
        self.assertNotEqual(res.returncode, 0, combined)
        self.assertNotIn("leak-foreign.example", combined)
        self.assertFalse((run / "release.manifest.json").exists())

    def test_public_exits_when_run_directory_is_not_writable(self) -> None:
        self._write_manifest(self._public_doc())
        not_a_directory = self.tmp / "run-file"
        not_a_directory.write_text("not a directory", encoding="utf-8")
        res = self._import("--dry-run", run=str(not_a_directory))
        self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)

    def test_projection_drops_unknown_fields_without_printing_them(self) -> None:
        markers = (
            "leak-top-value",
            "leak-entry-value",
            "leak-foreign.example",
            "leak-ft-value",
        )
        gateway = _image_entry("gateway")
        gateway["leakEntry"] = "leak-entry-value"
        foreign = _image_entry("sidecar")
        foreign["repository"] = "leak-foreign.example/sidecar"
        digest = "sha256:" + ("f" * 64)
        doc = {
            "schemaVersion": 1,
            "version": VERSION,
            "commit": "1" * 40,
            "createdAt": "2026-12-09T00:00:00Z",
            "source": {
                "repository": "example-org/axle",
                "ref": "refs/heads/main",
                "workflow": "build",
                "runId": "1",
                "runUrl": "https://example.test/run",
            },
            "registry": DIST,
            "leakTop": "leak-top-value",
            "images": [gateway, foreign],
            "charts": [],
            "packs": [],
            "fleetTemplate": {
                "name": "axle-fleet-template",
                "repository": f"{DIST}/charts/axle-fleet-template",
                "digest": digest,
                "commit": "1" * 40,
                "version": VERSION,
                "leakFt": "leak-ft-value",
            },
        }
        projected, refused = policy.project(doc)
        rendered = json.dumps(projected)
        for marker in markers:
            self.assertNotIn(marker, rendered)
        self.assertEqual([entry["name"] for entry in projected["images"]], ["gateway"])
        self.assertNotIn("leakEntry", projected["images"][0])
        self.assertNotIn("leakFt", projected["fleetTemplate"])
        self.assertGreaterEqual(
            policy.omission_counts(refused)["not on the public allowlist"], 4
        )
        work = Path(self._tmp.name)
        src = work / "private.json"
        dest = work / "public.json"
        src.write_text(json.dumps(doc), encoding="utf-8")
        res = subprocess.run(
            [
                "python3",
                str(ROOT / "tools" / "release" / "public_release_policy.py"),
                "project",
                str(src),
                str(dest),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        public_text = res.stdout + res.stderr + dest.read_text(encoding="utf-8")
        for marker in markers:
            self.assertNotIn(marker, public_text)
        self.assertIn("not on the public allowlist:", res.stdout)
        evil = policy.classify_fragment(
            {
                "kind": "fleetTemplate",
                "entry": {
                    "name": "axle-fleet-template",
                    "repository": "leak-foreign.example/charts/axle-fleet-template",
                },
            },
            registry=DIST,
        )
        self.assertEqual(evil[0], "refused")
        exact = policy.classify_fragment(
            {
                "kind": "fleetTemplate",
                "entry": {
                    "name": "axle-fleet-template",
                    "repository": f"{DIST}/charts/axle-fleet-template",
                },
            },
            registry=DIST,
        )
        self.assertEqual(exact[0], "public")

    def test_require_jsonschema_exits_when_the_library_is_missing(self) -> None:
        blocker = Path(self._tmp.name) / "block"
        blocker.mkdir()
        (blocker / "jsonschema.py").write_text(
            "raise ImportError('blocked for test')\n", encoding="utf-8"
        )
        doc = Path(self._tmp.name) / "manifest.json"
        doc.write_text("{}", encoding="utf-8")
        env = os.environ.copy()
        env["PYTHONPATH"] = str(blocker) + os.pathsep + env.get("PYTHONPATH", "")
        for script, args in (
            (
                ROOT / ".github" / "scripts" / "release_manifest.py",
                ["validate", "--require-jsonschema", str(doc)],
            ),
            (
                ROOT / "tools" / "release" / "public_release_policy.py",
                ["validate-manifest", str(doc)],
            ),
        ):
            with self.subTest(script=script.name):
                res = subprocess.run(
                    ["python3", str(script), *args],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertIn("jsonschema is required", res.stderr)

    def test_public_import_from_vendored_fleet_layout(self) -> None:
        import shutil

        sys.path.insert(0, str(ROOT / "tools" / "fleet"))
        from fleetlib import vendor

        fleet_root = Path(self._tmp.name) / "outside-fleet" / "tools" / "axle"
        for rel, src in vendor.files(str(ROOT)).items():
            dest = fleet_root / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(src, dest)
        self.assertTrue((fleet_root / "schemas" / "release-manifest.v1.json").is_file())
        self.assertNotIn(
            ".github/scripts/release_manifest.py",
            (fleet_root / "tools" / "release" / "import-release.sh").read_text(
                encoding="utf-8"
            ),
        )
        digest = "sha256:" + ("f" * 64)
        doc = self._public_doc()
        doc["fleetTemplate"] = {
            "name": "axle-fleet-template",
            "repository": f"{DIST}/charts/axle-fleet-template",
            "digest": digest,
            "commit": "1" * 40,
            "version": VERSION,
        }
        self._write_manifest(doc)
        run = Path(self._tmp.name) / "vendored-run"
        run.mkdir()
        env = os.environ.copy()
        env["PATH"] = f"{self.stub_bin}:{env.get('PATH', '')}"
        py_libs = ROOT / ".tools" / "py"
        if py_libs.is_dir():
            env["PYTHONPATH"] = str(py_libs) + os.pathsep + env.get("PYTHONPATH", "")
        env["HOME"] = str(self.home)
        env["MOCK_LOG"] = str(self.log)
        env["MOCK_MANIFEST"] = str(self.manifest_path)
        env["RUN"] = str(run)
        env.pop("DOCKER_CONFIG", None)
        env.pop("SOURCE_USERNAME", None)
        res = subprocess.run(
            [
                "bash",
                str(fleet_root / "tools" / "release" / "import-release.sh"),
                "--public",
                "--dry-run",
                "--from",
                DIST,
                "--key",
                str(fleet_root / "keys" / "brightwire-release.pub"),
                "--pins",
                str(Path(self._tmp.name) / "vendored-pins.yaml"),
                "main",
                "registry.example/customer",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        combined = res.stdout + res.stderr
        self.assertEqual(res.returncode, 0, combined)
        self.assertNotIn("release_manifest.py", combined)
        self.assertNotIn(".github/scripts", combined)
        saved = json.loads((run / "release.manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(saved["fleetTemplate"]["digest"], digest)


if __name__ == "__main__":
    unittest.main()
