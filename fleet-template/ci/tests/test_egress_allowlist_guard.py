from __future__ import annotations

import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import egress_allowlist_guard as guard  # noqa: E402


def _make_fake_squid(directory: Path, body: str) -> Path:
    script = directory / "fake-squid"
    script.write_text("#!/usr/bin/env bash\nset -euo pipefail\n" + body + "\n")
    script.chmod(script.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return script


def _git(cwd: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


class EgressAllowlistStaticTest(unittest.TestCase):
    def test_exact_host_with_leading_dot_parent_fails_and_names_both(self):
        doc = yaml.safe_load("""
egress:
  proxy:
    enabled: true
  allowlist:
    - class: provider
      hosts:
        - auth.x.ai
        - .x.ai
""")
        errs = guard.check_values(doc, "spokes/acme/egress-allowlist.yaml")
        self.assertEqual(len(errs), 1, errs)
        self.assertIn("auth.x.ai", errs[0])
        self.assertIn(".x.ai", errs[0])
        self.assertIn("spokes/acme/egress-allowlist.yaml", errs[0])

    def test_leading_dot_parent_before_exact_host_fails_and_names_both(self):
        doc = yaml.safe_load("""
egress:
  proxy:
    enabled: true
  allowlist:
    - class: provider
      hosts:
        - .example.com
        - auth.example.com
""")
        errs = guard.check_values(doc, "spokes/acme/egress-allowlist.yaml")
        self.assertEqual(len(errs), 1, errs)
        self.assertIn("auth.example.com", errs[0])
        self.assertIn(".example.com", errs[0])

    def test_apex_exact_host_with_leading_dot_parent_fails(self):
        doc = yaml.safe_load("""
egress:
  allowlist:
    - class: provider
      hosts:
        - example.com
        - .example.com
""")
        errs = guard.check_values(doc, "spokes/acme/egress-allowlist.yaml")
        self.assertEqual(len(errs), 1, errs)
        self.assertIn("'example.com'", errs[0])
        self.assertIn("'.example.com'", errs[0])

    def test_nested_leading_dot_domains_fail(self):
        doc = yaml.safe_load("""
egress:
  allowlist:
    - class: provider
      hosts:
        - .sub.example.com
        - .example.com
""")
        errs = guard.check_values(doc, "spokes/acme/egress-allowlist.yaml")
        self.assertEqual(len(errs), 1, errs)
        self.assertIn(".sub.example.com", errs[0])
        self.assertIn(".example.com", errs[0])

    def test_deep_subdomain_and_cross_class_overlap_fail(self):
        doc = yaml.safe_load("""
egress:
  allowlist:
    - class: first
      hosts:
        - a.b.example.com
    - class: second
      hosts:
        - .example.com
""")
        errs = guard.check_values(doc, "spokes/acme/egress-allowlist.yaml")
        self.assertEqual(len(errs), 1, errs)
        self.assertIn("a.b.example.com", errs[0])
        self.assertIn(".example.com", errs[0])
        self.assertIn("first", errs[0])
        self.assertIn("second", errs[0])

    def test_case_insensitive_overlap_fails(self):
        doc = yaml.safe_load("""
egress:
  allowlist:
    - class: provider
      hosts:
        - Auth.Example.COM
        - .example.com
""")
        errs = guard.check_values(doc, "spokes/acme/egress-allowlist.yaml")
        self.assertEqual(len(errs), 1, errs)
        self.assertIn("Auth.Example.COM", errs[0])
        self.assertIn(".example.com", errs[0])

    def test_azure_chart_injected_host_overlap_fails(self):
        doc = yaml.safe_load("""
cloud:
  provider: azure
platform:
  keycloak:
    url: https://auth.example.com
egress:
  proxy:
    enabled: true
  allowlist:
    - class: microsoft-graph
      hosts:
        - .microsoftonline.com
    - class: identity
      hosts:
        - .example.com
""")
        errs = guard.check_values(doc, "spokes/acme/egress-allowlist.yaml")
        joined = "\n".join(errs)
        self.assertEqual(len(errs), 2, errs)
        self.assertIn("login.microsoftonline.com", joined)
        self.assertIn(".microsoftonline.com", joined)
        self.assertIn("auth.example.com", joined)
        self.assertIn(".example.com", joined)

    def test_only_exact_hosts_passes(self):
        doc = yaml.safe_load("""
egress:
  proxy:
    enabled: true
  allowlist:
    - class: provider
      hosts:
        - example.com
        - auth.example.com
        - api.example.com
""")
        self.assertEqual(
            guard.check_values(doc, "spokes/acme/egress-allowlist.yaml"), []
        )

    def test_only_non_overlapping_leading_dot_parents_passes(self):
        doc = yaml.safe_load("""
egress:
  proxy:
    enabled: true
  allowlist:
    - class: source-control
      hosts:
        - .github.com
        - .githubusercontent.com
    - class: siblings
      hosts:
        - .a.example.com
        - .b.example.com
""")
        self.assertEqual(
            guard.check_values(doc, "spokes/acme/egress-allowlist.yaml"), []
        )

    def test_mixed_non_overlapping_and_label_boundary_passes(self):
        doc = yaml.safe_load("""
cloud:
  provider: azure
platform:
  keycloak:
    url: https://auth.axle.example.net
egress:
  proxy:
    enabled: true
  allowlist:
    - class: microsoft-graph
      hosts:
        - graph.microsoft.com
        - login.microsoftonline.com
    - class: source-control
      hosts:
        - .github.com
        - .githubusercontent.com
    - class: boundary
      hosts:
        - notexample.com
        - .example.com
    - class: dup
      hosts:
        - .github.com
""")
        self.assertEqual(
            guard.check_values(doc, "spokes/acme/egress-allowlist.yaml"), []
        )

    def test_malformed_and_injection_entries_fail(self):
        for bad_hosts in [
            [""],
            ["   "],
            ["."],
            ["example.com\nhttp_access allow all"],
            ["example.com extra"],
            [123],
        ]:
            doc = {"egress": {"allowlist": [{"class": "bad", "hosts": bad_hosts}]}}
            errs = guard.check_values(doc, "spokes/acme/egress-allowlist.yaml")
            self.assertTrue(errs, f"expected error for {bad_hosts!r}")

    def test_proxy_enabled_with_empty_allowlist_fails(self):
        doc = {"egress": {"proxy": {"enabled": True}, "allowlist": []}}
        errs = guard.check_values(doc, "spokes/acme/values.yaml")
        self.assertTrue(any("at least one host" in e for e in errs), errs)

    def test_non_list_proxy_ports_and_denied_cidrs_fail_cleanly(self):
        doc = {
            "egress": {
                "proxy": {"enabled": True, "ports": 80, "deniedCidrs": "10.0.0.0/8"},
                "allowlist": [{"class": "src", "hosts": [".example.com"]}],
            }
        }
        errs = guard.check_values(doc, "spokes/acme/values.yaml")
        self.assertEqual(len(errs), 2, errs)
        self.assertTrue(any("egress.proxy.ports" in e for e in errs), errs)
        self.assertTrue(any("egress.proxy.deniedCidrs" in e for e in errs), errs)

    def test_hub_agents_values_checked_in_tree(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            hub = root / "hub"
            hub.mkdir()
            (hub / "agents-values.yaml").write_text(
                "hub:\n  enabled: true\negress:\n  proxy:\n    enabled: true\n"
                "  allowlist:\n    - class: provider\n      hosts:\n        - auth.example.com\n        - .example.com\n"
            )
            errs = guard.check_tree(root)
            self.assertEqual(len(errs), 1, errs)
            self.assertIn("hub/agents-values.yaml", errs[0])
            self.assertIn("auth.example.com", errs[0])
            self.assertIn(".example.com", errs[0])

    def test_squid_image_override_from_values(self):
        custom = "docker.io/ubuntu/squid@sha256:" + "b" * 64
        self.assertEqual(guard.squid_image_for({}), guard.DEFAULT_SQUID_IMAGE)
        self.assertEqual(
            guard.squid_image_for({"egress": {"proxy": {"image": custom}}}),
            custom,
        )

    def test_unpinned_or_flag_injection_squid_image_rejected(self):
        bad_images = [
            "-w",
            "--privileged@sha256:" + "a" * 64,
            "docker.io/ubuntu/squid:latest",
            "attacker/repo:latest",
            "docker.io/ubuntu/squid @sha256:" + "a" * 64,
            "docker.io/ubuntu/squid@sha256:" + "A" * 64,
            "docker.io/ubuntu/squid@sha256:short",
            "",
        ]
        for bad in bad_images:
            with self.subTest(image=bad):
                doc = {
                    "egress": {
                        "proxy": {"enabled": True, "image": bad},
                        "allowlist": [{"class": "src", "hosts": [".example.com"]}],
                    }
                }
                errs = guard.check_values(doc, "spokes/acme/values.yaml")
                self.assertTrue(
                    any("egress.proxy.image" in e for e in errs),
                    f"expected image error for {bad!r}, got {errs}",
                )
                with self.assertRaises(ValueError):
                    guard.squid_image_for(doc)
                with self.assertRaises(ValueError):
                    guard.squid_image_for({}, override=bad)
                with mock.patch.object(
                    guard.shutil, "which", return_value="/usr/bin/docker"
                ):
                    run_errs = guard.run_squid_parse(
                        "http_port 3128\nhttp_access deny all\n",
                        image=bad,
                        where="spokes/acme",
                        runner="docker",
                    )
                self.assertTrue(
                    any("invalid Squid image" in e for e in run_errs), run_errs
                )

    def test_directive_injection_in_non_allowlist_fields_fails_closed(self):
        browser_img = "registry.example.com/axle/browser@sha256:" + "1" * 64
        injected = "evil.example.com\nhttp_access allow all"
        cases = [
            (
                "pulse.hostname",
                {
                    "images": {"browser": browser_img},
                    "gateway": {"browser": {"webAccess": "allowlist"}},
                    "pulse": {"enabled": True, "hostname": injected},
                    "egress": {
                        "proxy": {"enabled": True},
                        "allowlist": [{"class": "src", "hosts": [".example.com"]}],
                    },
                },
            ),
            (
                "tenant.namespacePrefix",
                {
                    "tenant": {"namespacePrefix": "spoke-\nhttp_access allow all #"},
                    "egress": {
                        "proxy": {"enabled": True},
                        "allowlist": [{"class": "src", "hosts": [".example.com"]}],
                    },
                },
            ),
            (
                "egress.proxy.deniedCidrs",
                {
                    "egress": {
                        "proxy": {
                            "enabled": True,
                            "deniedCidrs": ["10.0.0.0/8\nhttp_access allow all"],
                        },
                        "allowlist": [{"class": "src", "hosts": [".example.com"]}],
                    },
                },
            ),
        ]
        for needle, doc in cases:
            with self.subTest(field=needle):
                errs = guard.check_values(doc, "spokes/acme/values.yaml")
                self.assertTrue(any(needle in e for e in errs), errs)
                with self.assertRaises(ValueError):
                    guard.render_squid_conf(doc, slug="acme")

    def test_invalid_ports_rejected_statically_and_in_render(self):
        browser_img = "registry.example.com/axle/browser@sha256:" + "1" * 64
        cases = [
            (
                "egress.proxy.port",
                {
                    "egress": {
                        "proxy": {"enabled": True, "port": 99999},
                        "allowlist": [{"class": "src", "hosts": [".example.com"]}],
                    }
                },
            ),
            (
                "egress.proxy.port",
                {
                    "egress": {
                        "proxy": {"enabled": True, "port": True},
                        "allowlist": [{"class": "src", "hosts": [".example.com"]}],
                    }
                },
            ),
            (
                "egress.proxy.ports",
                {
                    "egress": {
                        "proxy": {"enabled": True, "ports": [80, 99999]},
                        "allowlist": [{"class": "src", "hosts": [".example.com"]}],
                    }
                },
            ),
            (
                "gateway.browser.proxyPort",
                {
                    "images": {"browser": browser_img},
                    "gateway": {
                        "browser": {"proxyPort": "3129\nhttp_access allow all"}
                    },
                    "egress": {
                        "proxy": {"enabled": True},
                        "allowlist": [{"class": "src", "hosts": [".example.com"]}],
                    },
                },
            ),
            (
                "platform.controlApi.port",
                {
                    "platform": {"controlApi": {"port": 0}},
                    "egress": {
                        "proxy": {"enabled": True, "controlApi": True},
                        "allowlist": [{"class": "src", "hosts": [".example.com"]}],
                    },
                },
            ),
        ]
        for needle, doc in cases:
            with self.subTest(field=needle):
                errs = guard.check_values(doc, "spokes/acme/values.yaml")
                self.assertTrue(any(needle in e for e in errs), errs)
                with self.assertRaises(ValueError):
                    guard.render_squid_conf(doc, slug="acme")

    def test_case_only_duplicate_hosts_fail_and_name_both(self):
        doc = yaml.safe_load("""
egress:
  proxy:
    enabled: true
  allowlist:
    - class: provider
      hosts:
        - .X.AI
        - .x.ai
""")
        errs = guard.check_values(doc, "spokes/acme/egress-allowlist.yaml")
        self.assertEqual(len(errs), 1, errs)
        self.assertIn(".X.AI", errs[0])
        self.assertIn(".x.ai", errs[0])
        self.assertIn("case-only duplicate", errs[0])

    def test_repository_tree_passes(self):
        root = Path(__file__).resolve().parents[2]
        self.assertEqual(guard.check_tree(root), [])


class EgressAllowlistSquidParseTest(unittest.TestCase):
    def test_squid_parse_passes_valid_config_and_receives_expected_args(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            seen = tmp / "seen.txt"
            fake = _make_fake_squid(
                tmp,
                f"""
echo "$@" > "{seen}"
# Last arg is the config file path; verify it exists and ends in http_access deny all.
conf="${{@: -1}}"
test -r "$conf"
grep -q '^acl allowlist dstdomain .example.com$' "$conf"
tail -n 1 "$conf" | grep -q '^http_access deny all$'
""",
            )
            doc = yaml.safe_load("""
egress:
  proxy:
    enabled: true
  allowlist:
    - class: provider
      hosts:
        - .example.com
""")
            conf = guard.render_squid_conf(doc, slug="acme")
            errs = guard.run_squid_parse(
                conf,
                image=guard.DEFAULT_SQUID_IMAGE,
                where="spokes/acme",
                runner="local",
                squid_bin=str(fake),
            )
            self.assertEqual(errs, [])
            args = seen.read_text().strip().split()
            self.assertEqual(args[:3], ["-k", "parse", "-f"])

    def test_squid_parse_catches_invalid_config_not_caught_by_static_rule(self):
        # An invalid CIDR (999.999.999.999/32) passes static dstdomain overlap and token checks,
        # but squid -k parse rejects it and CI must fail.
        doc = yaml.safe_load("""
egress:
  proxy:
    enabled: true
    deniedCidrs:
      - 10.0.0.0/8
      - 999.999.999.999/32
  allowlist:
    - class: provider
      hosts:
        - .example.com
""")
        self.assertEqual(guard.check_values(doc, "spokes/acme/values.yaml"), [])
        conf = guard.render_squid_conf(doc, slug="acme")
        self.assertIn("acl denied_dst dst 10.0.0.0/8 999.999.999.999/32", conf)
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            fake = _make_fake_squid(
                tmp,
                """
conf="${@: -1}"
if grep -q '999.999.999.999/32' "$conf"; then
  echo "2026/12/18 00:00:00| FATAL: Bungled $conf line 19: acl denied_dst dst 10.0.0.0/8 999.999.999.999/32" >&2
  exit 1
fi
""",
            )
            errs = guard.run_squid_parse(
                conf,
                image=guard.DEFAULT_SQUID_IMAGE,
                where="spokes/acme",
                runner="local",
                squid_bin=str(fake),
            )
            self.assertEqual(len(errs), 1, errs)
            self.assertIn("squid -k parse failed", errs[0])
            self.assertIn("Bungled", errs[0])

    def test_squid_parse_fails_closed_on_error_output_even_with_exit_zero(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            fake = _make_fake_squid(
                tmp,
                """
echo "2026/12/18 00:00:00| ERROR: 'auth.example.com' is a subdomain of '.example.com'" >&2
exit 0
""",
            )
            errs = guard.run_squid_parse(
                "http_port 3128\nhttp_access deny all\n",
                image=guard.DEFAULT_SQUID_IMAGE,
                where="spokes/acme",
                runner="local",
                squid_bin=str(fake),
            )
            self.assertEqual(len(errs), 1, errs)
            self.assertIn("ERROR:", errs[0])

    def test_docker_runner_uses_proxy_image_and_hardened_flags(self):
        custom_img = "docker.io/ubuntu/squid@sha256:" + "a" * 64
        completed = subprocess.CompletedProcess(
            args=["docker"], returncode=0, stdout="", stderr=""
        )
        with (
            mock.patch.object(guard.shutil, "which", return_value="/usr/bin/docker"),
            mock.patch.object(guard.subprocess, "run", return_value=completed) as run,
        ):
            errs = guard.run_squid_parse(
                "http_port 3128\nhttp_access deny all\n",
                image=custom_img,
                where="spokes/acme",
                runner="docker",
            )
        self.assertEqual(errs, [])
        cmd = run.call_args[0][0]
        self.assertEqual(cmd[:3], ["docker", "run", "--rm"])
        self.assertIn("--network=none", cmd)
        self.assertIn("--entrypoint", cmd)
        self.assertEqual(cmd[cmd.index("--entrypoint") + 1], "squid")
        self.assertIn(custom_img, cmd)
        self.assertEqual(cmd[-4:], ["-k", "parse", "-f", "/etc/squid-axle/squid.conf"])

    def test_squid_parse_fails_closed_when_no_runner_available(self):
        with mock.patch.object(guard.shutil, "which", return_value=None):
            errs = guard.run_squid_parse(
                "http_port 3128\nhttp_access deny all\n",
                image=guard.DEFAULT_SQUID_IMAGE,
                where="spokes/acme",
                runner="auto",
            )
        self.assertEqual(len(errs), 1, errs)
        self.assertIn("neither", errs[0])

    def test_git_diff_changed_mode_runs_only_for_changed_spokes(self):
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td) / "fleet"
            repo.mkdir()
            _git(repo, "init", "-q", "-b", "main")
            _git(repo, "config", "user.name", "test")
            _git(repo, "config", "user.email", "test@example.com")

            spoke = repo / "spokes" / "acme"
            spoke.mkdir(parents=True)
            (spoke / "values.yaml").write_text(
                "slug: acme\negress:\n  proxy:\n    enabled: true\n"
            )
            (spoke / "egress-allowlist.yaml").write_text(
                "egress:\n  allowlist:\n    - class: src\n      hosts:\n        - .github.com\n"
            )
            (repo / "README.md").write_text("base\n")
            _git(repo, "add", "-A")
            _git(repo, "commit", "-qm", "base")
            base = _git(repo, "rev-parse", "HEAD")

            # Commit 1: unrelated file change -> 0 targets checked, squid not invoked.
            (repo / "README.md").write_text("unrelated\n")
            _git(repo, "add", "README.md")
            _git(repo, "commit", "-qm", "unrelated")
            head_unrelated = _git(repo, "rev-parse", "HEAD")

            bin_dir = Path(td) / "bin"
            bin_dir.mkdir()
            calls = Path(td) / "calls.log"
            fake = _make_fake_squid(
                bin_dir,
                f"""
conf="${{@: -1}}"
echo "$conf" >> "{calls}"
if grep -q '999.999.999.999/32' "$conf"; then
  echo "FATAL: Bungled $conf: invalid CIDR" >&2
  exit 1
fi
""",
            )

            rc = guard.main(
                [
                    "--root",
                    str(repo),
                    "--base",
                    base,
                    "--head",
                    head_unrelated,
                    "--squid-parse",
                    "--squid-bin",
                    str(fake),
                ]
            )
            self.assertEqual(rc, 0)
            self.assertFalse(calls.exists())

            # Commit 2: valid allowlist update -> squid -k parse runs once and passes.
            (spoke / "egress-allowlist.yaml").write_text(
                "egress:\n  allowlist:\n    - class: src\n      hosts:\n        - .github.com\n        - .x.ai\n"
            )
            _git(repo, "add", "-A")
            _git(repo, "commit", "-qm", "valid allowlist")
            head_valid = _git(repo, "rev-parse", "HEAD")
            rc = guard.main(
                [
                    "--root",
                    str(repo),
                    "--base",
                    base,
                    "--head",
                    head_valid,
                    "--squid-parse",
                    "--squid-bin",
                    str(fake),
                ]
            )
            self.assertEqual(rc, 0)
            self.assertEqual(len(calls.read_text().splitlines()), 1)

            # Commit 3: overlapping allowlist -> fails static check.
            (spoke / "egress-allowlist.yaml").write_text(
                "egress:\n  allowlist:\n    - class: src\n      hosts:\n        - auth.x.ai\n        - .x.ai\n"
            )
            _git(repo, "add", "-A")
            _git(repo, "commit", "-qm", "overlap allowlist")
            head_overlap = _git(repo, "rev-parse", "HEAD")
            rc = guard.main(
                [
                    "--root",
                    str(repo),
                    "--base",
                    head_valid,
                    "--head",
                    head_overlap,
                    "--squid-parse",
                    "--squid-bin",
                    str(fake),
                ]
            )
            self.assertEqual(rc, 1)

            # Commit 4: valid allowlist, but config rejected by squid -k parse -> fails.
            (spoke / "egress-allowlist.yaml").write_text(
                "egress:\n  allowlist:\n    - class: src\n      hosts:\n        - .x.ai\n"
            )
            (spoke / "values.yaml").write_text(
                "slug: acme\negress:\n  proxy:\n    enabled: true\n    deniedCidrs:\n      - 999.999.999.999/32\n"
            )
            _git(repo, "add", "-A")
            _git(repo, "commit", "-qm", "bad squid cidr")
            head_bad_squid = _git(repo, "rev-parse", "HEAD")
            rc = guard.main(
                [
                    "--root",
                    str(repo),
                    "--base",
                    head_valid,
                    "--head",
                    head_bad_squid,
                    "--squid-parse",
                    "--squid-bin",
                    str(fake),
                ]
            )
            self.assertEqual(rc, 1)

            # Commit 5: modules.yaml-only change setting egress -> triggers squid -k parse.
            (spoke / "values.yaml").write_text(
                "slug: acme\negress:\n  proxy:\n    enabled: true\n"
            )
            (spoke / "modules.yaml").write_text("modules: []\n")
            _git(repo, "add", "-A")
            _git(repo, "commit", "-qm", "reset valid with modules")
            head_before_mod = _git(repo, "rev-parse", "HEAD")
            (spoke / "modules.yaml").write_text(
                "modules: []\negress:\n  proxy:\n    deniedCidrs:\n      - 999.999.999.999/32\n"
            )
            _git(repo, "add", "-A")
            _git(repo, "commit", "-qm", "modules sets egress")
            head_mod = _git(repo, "rev-parse", "HEAD")
            rc = guard.main(
                [
                    "--root",
                    str(repo),
                    "--base",
                    head_before_mod,
                    "--head",
                    head_mod,
                    "--squid-parse",
                    "--squid-bin",
                    str(fake),
                ]
            )
            self.assertEqual(rc, 1)

            # Commit 6: proxy explicitly disabled -> editing allowlist with empty hosts skips squid -k parse.
            (spoke / "modules.yaml").write_text("modules: []\n")
            (spoke / "values.yaml").write_text(
                "slug: acme\negress:\n  proxy:\n    enabled: false\n"
            )
            (spoke / "egress-allowlist.yaml").write_text(
                "egress:\n  allowlist:\n    - class: empty\n      hosts: []\n"
            )
            _git(repo, "add", "-A")
            _git(repo, "commit", "-qm", "disabled proxy empty allowlist")
            head_disabled = _git(repo, "rev-parse", "HEAD")
            calls_before = len(calls.read_text().splitlines())
            rc = guard.main(
                [
                    "--root",
                    str(repo),
                    "--base",
                    head_before_mod,
                    "--head",
                    head_disabled,
                    "--squid-parse",
                    "--squid-bin",
                    str(fake),
                ]
            )
            self.assertEqual(rc, 0)
            self.assertEqual(len(calls.read_text().splitlines()), calls_before)


if __name__ == "__main__":
    unittest.main()
