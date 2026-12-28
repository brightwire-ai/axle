"""Keep fleet-template/ci/egress_allowlist_guard.py byte-identical to charts/axle-spoke."""

from __future__ import annotations

import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[3]
CHART = ROOT / "charts" / "axle-spoke"
sys.path.insert(0, str(ROOT / "fleet-template" / "ci"))
import egress_allowlist_guard as guard  # noqa: E402


def _helm_squid_conf(values: dict, slug: str = "acme") -> str:
    with tempfile.TemporaryDirectory() as td:
        vf = Path(td) / "values.yaml"
        vf.write_text(yaml.safe_dump(values), encoding="utf-8")
        proc = subprocess.run(
            [
                "helm",
                "template",
                "test-spoke",
                str(CHART),
                "--set",
                f"tenant.slug={slug}",
                "--set",
                "tenant.hostname=acme.example.com",
                "-f",
                str(vf),
                "--show-only",
                "templates/egress-proxy.yaml",
            ],
            check=True,
            capture_output=True,
            text=True,
        )
    docs = [d for d in yaml.safe_load_all(proc.stdout) if d]
    cm = next(
        d
        for d in docs
        if d.get("kind") == "ConfigMap" and d["metadata"]["name"] == "egress-proxy"
    )
    return cm["data"]["squid.conf"]


class EgressAllowlistDriftTest(unittest.TestCase):
    def test_default_squid_image_matches_axle_spoke_chart(self):
        chart_values = yaml.safe_load((CHART / "values.yaml").read_text())
        self.assertEqual(
            guard.DEFAULT_SQUID_IMAGE,
            chart_values["egress"]["proxy"]["image"],
        )

    @unittest.skipUnless(shutil.which("helm"), "helm not installed")
    def test_rendered_squid_conf_matches_helm_template_across_modes(self):
        browser_img = "registry.example.com/axle/browser@sha256:" + "1" * 64
        azure_ids = {
            "cloud": {"provider": "azure"},
            "secrets": {
                "azure": {
                    "vaultUrl": "https://kv-example.vault.azure.net",
                    "tenantId": "00000000-0000-0000-0000-000000000000",
                    "clientId": "11111111-1111-1111-1111-111111111111",
                }
            },
            "tenant": {
                "azure": {
                    "clientId": "22222222-2222-2222-2222-222222222222",
                    "pulseClientId": "33333333-3333-3333-3333-333333333333",
                }
            },
        }
        cases = [
            (
                "default-gcp",
                "acme",
                False,
                {
                    "egress": {
                        "proxy": {"enabled": True},
                        "allowlist": [
                            {
                                "class": "microsoft-teams",
                                "hosts": [
                                    ".botframework.com",
                                    ".microsoftonline.com",
                                    "smba.trafficmanager.net",
                                ],
                            },
                            {"class": "dup", "hosts": [".botframework.com"]},
                        ],
                    }
                },
            ),
            (
                "azure-agc",
                "acme",
                False,
                {
                    **azure_ids,
                    "platform": {"keycloak": {"url": "https://auth.axle.example.com"}},
                    "egress": {
                        "proxy": {"enabled": True},
                        "allowlist": [
                            {
                                "class": "source-control",
                                "hosts": [".github.com", ".githubusercontent.com"],
                            }
                        ],
                    },
                },
            ),
            (
                "azure-ngf-browser-pulse",
                "acme",
                False,
                {
                    **azure_ids,
                    "edge": {"flavor": "ngf"},
                    "platform": {"keycloak": {"url": "https://auth.axle.example.com"}},
                    "images": {"browser": browser_img},
                    "pulse": {"enabled": True, "hostname": "acme.axle.example.com"},
                    "egress": {
                        "proxy": {"enabled": True, "controlApi": True, "port": 4000},
                        "allowlist": [
                            {"class": "src", "hosts": [".github.com"]},
                        ],
                    },
                },
            ),
            (
                "browser-allowlist-own-pulse",
                "acme",
                False,
                {
                    "images": {"browser": browser_img},
                    "gateway": {
                        "browser": {"webAccess": "allowlist", "proxyPort": 3130}
                    },
                    "pulse": {"enabled": True, "hostname": "acme.axle.example.com"},
                    "egress": {
                        "proxy": {
                            "enabled": True,
                            "ports": [80, 443, 8443],
                            "deniedCidrs": ["10.0.0.0/8", "127.0.0.0/8"],
                        },
                        "allowlist": [
                            {"class": "src", "hosts": ["api.example.com"]},
                        ],
                    },
                },
            ),
            (
                "hub-mode",
                "hub",
                True,
                {
                    **azure_ids,
                    "hub": {"enabled": True},
                    "platform": {"keycloak": {"url": "https://auth.axle.example.com"}},
                    "egress": {
                        "proxy": {"enabled": True, "controlApi": True},
                        "allowlist": [
                            {
                                "class": "source-control",
                                "hosts": [".github.com", ".githubusercontent.com"],
                            }
                        ],
                    },
                },
            ),
        ]
        for name, slug, is_hub, values in cases:
            with self.subTest(case=name):
                expected = _helm_squid_conf(values, slug=slug)
                actual = guard.render_squid_conf(values, slug=slug, hub=is_hub)
                self.assertEqual(actual, expected)


if __name__ == "__main__":
    unittest.main()
