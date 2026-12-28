"""test-spoke.sh, teams-verify.sh, secrets-copy.sh and provision-spoke.sh with --provider azure (plan unit A12)."""

import hashlib
import json
import os
import shutil
import sys
import unittest
from pathlib import Path

import yaml

sys.path.insert(0, str(Path(__file__).parent))
from migrate_stubs import Harness, write_yaml  # noqa: E402

APP = "11111111-2222-3333-4444-555555555555"
TID = "99999999-8888-7777-6666-555555555555"


def report(h, prefix):
    return next(
        (h.tmp / "migrate/alpha/tests").glob(f"{prefix}-alpha-*.md")
    ).read_text()


def row(text, name):
    return next(
        (line for line in text.splitlines() if line.startswith(f"| {name} |")), ""
    )


class TestSpokeAzure(unittest.TestCase):
    def setUp(self):
        h = self.h = Harness(self)
        write_yaml(
            h.fleet / "spokes/alpha/values.yaml",
            {
                "tenant": {"hostname": "alpha.tgt.example"},
                "sidecar": {
                    "backupBucket": "az://stax1/alpha-backups",
                    "backupSchedule": "0 */6 * * *",
                },
            },
        )
        write_yaml(
            h.fleet / "spokes/alpha/pulse-values.yaml",
            {
                "pulse": {
                    "hostname": "alpha-pulse.tgt.example",
                    "config": {"dashboardsBucket": "az://stax1/alpha-dashboards"},
                }
            },
        )
        write_yaml(
            h.fleet / "spokes/alpha/modules.yaml",
            {
                "modules": [
                    {
                        "name": "planka",
                        "values": {"module": {"hostname": "alpha-boards.tgt.example"}},
                    }
                ]
            },
        )
        write_yaml(
            h.source_fleet / "spokes/alpha/modules.yaml",
            {
                "modules": [
                    {
                        "name": "planka",
                        "values": {"module": {"hostname": "alpha-boards.src.example"}},
                    }
                ]
            },
        )
        v = h.tenant_vault()
        for n, val in {
            "tenant--GATEWAY-AUTH-TOKEN": "gw",
            "tenant--MCP-TOKEN": "mcp",
            "tenant--LLM-PROXY-KEY": "llm",
            "int--planka--API-KEY": "tgt-planka",
        }.items():
            h.kv_put(v, n, val)
        h.kv_put("kv-ax1-platform", "platform--control-api--HUB-TOKEN", "hub")
        h.sm_put("src-proj", "int--planka--alpha--API_KEY", "src-planka")
        for k in ("dashboards/a.json", "dashboards/b.json", "dashboards/readme.md"):
            p = h.blob("stax1", "alpha-dashboards", k)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("{}")
        p = h.blob(
            "stax1", "alpha-backups", "alpha/state-2026-10-22T06-00-00-000Z.tar.gz"
        )
        p.parent.mkdir(parents=True)
        p.write_text("x")
        root = h.tmp / "pods/gw"
        for f in ("agents", "accounts", "bindings", "mcp"):
            (root / "state/overlay").mkdir(parents=True, exist_ok=True)
            (root / f"state/overlay/{f}.local.json5").write_text("{}")
        (root / "state/tenant-skills").mkdir(parents=True)
        (root / "pack/skills/memory-hygiene").mkdir(parents=True)
        (root / "pack/pack.yaml").write_text("skills:\n  - name: memory-hygiene\n")
        h.add_pod(
            "target",
            "spoke-alpha",
            name="gateway-0",
            labels={"axle.dev/component": "gateway"},
            containers=["gateway", "sidecar"],
            root=str(root),
            rewrite={"/axle/pack": str(root / "pack")},
        )
        h.namespace("target", "spoke-alpha")["configmaps"] = {
            "openclaw-base": {
                "openclaw.json": json.dumps(
                    {
                        "tools": {"deny": ["exec"]},
                        "plugins": {"entries": {"policy-engine": {"enabled": True}}},
                    }
                )
            }
        }
        self.routes = [
            {"match": "alpha-pulse.tgt.example/api/healthz", "code": 200},
            {"match": "alpha-pulse.tgt.example/api/readyz", "body": {"ready": True}},
            {
                "match": "/api/projects",
                "body": {
                    "items": [{"id": "p1"}],
                    "included": {"boards": [{"id": "b1"}, {"id": "b2"}]},
                },
            },
            {
                "match": "alpha-boards.src.example/api/boards/",
                "body": {"included": {"cards": [1, 2, 3]}},
            },
            {
                "match": "alpha-boards.tgt.example/api/boards/",
                "body": {"included": {"cards": [1, 2, 3]}},
            },
        ]

    def run_suite(self):
        (self.h.tmp / "routes.json").write_text(json.dumps(self.routes))
        return self.h.run(
            "test-spoke.sh",
            "alpha",
            "--provider",
            "azure",
            "--data-counts",
            "--parity",
            "--skip-recall",
            env={"CURL_ROUTES": str(self.h.tmp / "routes.json")},
        )

    def test_azure_suite_reads_key_vault_and_blob(self):
        h = self.h
        r = self.run_suite()
        self.assertEqual(
            r.returncode, 1, r.stderr[-3000:]
        )  # argo and modules are absent in the stub cluster
        rep = report(h, "test")
        self.assertIn("**PASS**", row(rep, "sidecar backup"))
        self.assertIn("az://stax1/alpha-backups/alpha/", row(rep, "sidecar backup"))
        self.assertIn("dashboards 2", row(rep, "pulse"))
        self.assertIn("**PASS**", row(rep, "overlay files"))
        self.assertIn("**PASS**", row(rep, "policy: exec denied"))
        self.assertIn(
            '"planka":{"projects":1,"boards":2,"cards":6}',
            row(rep, "module data counts"),
        )
        self.assertIn("**PASS**", row(rep, "source/target parity"))
        self.assertIn("Tokens were read from Key Vault", rep)
        par = json.loads(
            next((h.tmp / "migrate/alpha/tests").glob("parity-*.json")).read_text()
        )
        self.assertTrue(par["equal"])
        self.assertEqual(par["source"]["counts"], par["target"]["counts"])
        calls = h.calls()
        v = h.tenant_vault()
        for n in ("tenant--GATEWAY-AUTH-TOKEN", "int--planka--API-KEY"):
            self.assertIn(f"az keyvault secret show vault={v} name={n}", calls)
        self.assertIn(f"auth={hashlib.sha256(b'tgt-planka').hexdigest()[:12]}", calls)
        self.assertIn(f"auth={hashlib.sha256(b'src-planka').hexdigest()[:12]}", calls)
        gc = [line for line in calls.splitlines() if line.startswith("gcloud")]
        self.assertTrue(
            gc
            and all("cfg=gcloud-source secrets versions access" in line for line in gc),
            gc,
        )

    def test_module_verify_with_a_large_application_status(self):
        # U17b: rag-api's Application status reached 163 KB after the import's syncs; passed to jq as one argument it
        # exceeded Linux's 128 KiB limit and the module read "invalid verification evidence" on every run
        h = self.h
        # Linux refuses any single argument over MAX_ARG_STRLEN (128 KiB); macOS has no such cap, so a jq shim enforces it
        real_jq = shutil.which("jq")
        (h.bin / "jq").write_text(
            '#!/usr/bin/env bash\nfor x in "$@"; do [ ${#x} -le 131072 ] || { echo "jq: Argument list too long" >&2; exit 126; }; done\n'
            f'exec {real_jq} "$@"\n'
        )
        (h.bin / "jq").chmod(0o755)
        write_yaml(
            h.fleet / "spokes/alpha/modules.yaml", {"modules": [{"name": "rag-api"}]}
        )
        h.namespace("target", "argocd")["applications"] = {
            "spoke-alpha-rag-api": {
                "metadata": {"name": "spoke-alpha-rag-api"},
                "spec": {"destination": {"namespace": "spoke-alpha"}},
                "status": {
                    "sync": {"status": "Synced"},
                    "health": {"status": "Healthy"},
                    "history": [
                        {
                            "id": i,
                            "revision": "r" * 40,
                            "source": {"repoURL": "x" * 400},
                        }
                        for i in range(600)
                    ],
                    "operationState": {
                        "phase": "Succeeded",
                        "finishedAt": "2026-10-28T19:30:03Z",
                        "syncResult": {
                            "resources": [
                                {
                                    "kind": "Job",
                                    "name": "module-rag-api-verify",
                                    "namespace": "spoke-alpha",
                                    "hookType": "PostSync",
                                    "hookPhase": "Succeeded",
                                }
                            ]
                        },
                    },
                },
            }
        }
        self.assertGreater(
            len(json.dumps(h.namespace("target", "argocd")["applications"])), 200_000
        )
        h.namespace("target", "spoke-alpha")["jobs"] = {
            "module-rag-api-verify": {
                "status": {"conditions": [{"type": "Complete", "status": "True"}]}
            }
        }
        self.run_suite()
        self.assertIn("verify Complete", row(report(h, "test"), "module rag-api"))
        for f in (h.tmp / "migrate/alpha/tests").glob("test-alpha-*.md"):
            f.unlink()
        del h.namespace("target", "spoke-alpha")[
            "jobs"
        ]  # TTL-expired: Argo's PostSync record is the evidence
        self.run_suite()
        self.assertIn(
            "verify Complete (Argo PostSync, Job expired)",
            row(report(h, "test"), "module rag-api"),
        )

    def test_backup_listing_falls_back_to_the_sidecar(self):
        # U17: the install runner cannot list tenant blobs (storage firewall, no data role): the tenant sidecar lists.
        (self.h.tmp / "routes.json").write_text(json.dumps(self.routes))
        r = self.h.run(
            "test-spoke.sh",
            "alpha",
            "--provider",
            "azure",
            "--skip-recall",
            env={"CURL_ROUTES": str(self.h.tmp / "routes.json"), "AZ_LIST_FAIL": "1"},
        )
        self.assertNotEqual(r.returncode, 0)
        line = row(report(self.h, "test"), "sidecar backup")
        self.assertIn(
            "from the sidecar", line
        )  # the stub pod has no /app/src: the sidecar path ran and said so

    def test_parity_difference_fails(self):
        self.routes[-1] = {
            "match": "alpha-boards.tgt.example/api/boards/",
            "body": {"included": {"cards": [1]}},
        }
        r = self.run_suite()
        self.assertEqual(r.returncode, 1)
        self.assertIn("**FAIL**", row(report(self.h, "test"), "source/target parity"))
        par = json.loads(
            next((self.h.tmp / "migrate/alpha/tests").glob("parity-*.json")).read_text()
        )
        self.assertEqual(par["diff"], {"planka": {"cards": {"source": 6, "target": 2}}})

    def test_planka_persona_probe_reload_and_expected_board_roles(self):
        h = self.h
        v = h.tenant_vault()
        for k in ("MAIN", "ENGINEERING", "CODING-AGENT"):
            h.kv_put(v, f"int--planka--{k}-API-KEY", f"key-{k.lower()}")
        write_yaml(
            h.fleet / "spokes/alpha/modules.yaml",
            {
                "modules": [
                    {
                        "name": "planka",
                        "values": {
                            "module": {"hostname": "alpha-boards.tgt.example"},
                            "identities": {
                                "enabled": True,
                                "personas": ["main", "engineering"],
                            },
                            "projects": {
                                "expectedBoardRoles": [
                                    {
                                        "project": "Delivery",
                                        "persona": "engineering",
                                        "role": "editor",
                                    }
                                ]
                            },
                        },
                    }
                ]
            },
        )
        routes = [
            {
                "match": "/mcp/planka",
                "bodyContains": "tools/list",
                "body": {"result": {"tools": [{"name": "planka_status"}]}},
            },
            {
                "match": "/mcp/planka",
                "bodyContains": "planka_status",
                # Check 9 consumes entry 0; check 9c attempt 1 consumes entry 1 (missing ENGINEERING/CODING_AGENT,
                # exercising multi-attempt formatting and real uppercase env keys from mcp-planka); attempt 2 succeeds.
                "sequence": [
                    {
                        "code": 200,
                        "body": {
                            "result": {
                                "content": [
                                    {
                                        "type": "text",
                                        "text": json.dumps(
                                            {
                                                "configured": True,
                                                "personasConfigured": ["MAIN"],
                                            }
                                        ),
                                    }
                                ]
                            }
                        },
                    },
                    {
                        "code": 200,
                        "body": {
                            "result": {
                                "content": [
                                    {
                                        "type": "text",
                                        "text": json.dumps(
                                            {
                                                "configured": True,
                                                "personasConfigured": ["MAIN"],
                                            }
                                        ),
                                    }
                                ]
                            }
                        },
                    },
                    {
                        "code": 200,
                        "body": {
                            "result": {
                                "content": [
                                    {
                                        "type": "text",
                                        "text": json.dumps(
                                            {
                                                "configured": True,
                                                "personasConfigured": [
                                                    "MAIN",
                                                    "ENGINEERING",
                                                    "CODING_AGENT",
                                                ],
                                            }
                                        ),
                                    }
                                ]
                            }
                        },
                    },
                ],
            },
            {
                "match": "alpha-boards.tgt.example/api/users",
                "body": {
                    "items": [
                        {
                            "id": "u-eng",
                            "username": "engineering",
                            "email": "engineering@boards.alpha.spokes.example.com",
                            "role": "boardUser",
                        }
                    ]
                },
            },
            {
                "match": "alpha-boards.tgt.example/api/projects",
                "body": {
                    "items": [
                        {
                            "id": "p-del",
                            "name": "Delivery",
                            "ownerProjectManagerId": None,
                        }
                    ],
                    "included": {
                        "boards": [
                            {
                                "id": "b-del-1",
                                "projectId": "p-del",
                                "name": "Delivery 1",
                            }
                        ]
                    },
                },
            },
            {
                "match": "alpha-boards.tgt.example/api/boards/b-del-1",
                "body": {
                    "item": {"id": "b-del-1"},
                    "included": {"boardMemberships": []},
                },
            },
        ] + list(self.routes)
        (h.tmp / "routes.json").write_text(json.dumps(routes))
        r1 = h.run(
            "test-spoke.sh",
            "alpha",
            "--provider",
            "azure",
            "--skip-recall",
            env={
                "CURL_ROUTES": str(h.tmp / "routes.json"),
                "STUB_PF_SERVE": "1",
                "PLANKA_PROBE_TRIES": "3",
                "PLANKA_PROBE_SLEEP": "0",
            },
        )
        self.assertEqual(r1.returncode, 1)
        self.assertNotIn("jq: parse error", r1.stderr)
        rep1 = report(h, "test")
        self.assertIn("**PASS**", row(rep1, "planka persona keys"))
        self.assertIn("**FAIL**", row(rep1, "planka expected board roles"))
        self.assertIn(
            "missing board membership", row(rep1, "planka expected board roles")
        )
        calls1 = h.calls()
        self.assertNotIn("cli_hdr=1", calls1)
        for secret in ("key-main", "key-engineering", "key-coding-agent", "tgt-planka"):
            self.assertNotIn(secret, calls1)
            self.assertNotIn(secret, rep1)
        self.assertEqual(
            [
                line
                for line in calls1.splitlines()
                if "alpha-boards" in line
                and ("curl POST" in line or "curl PATCH" in line)
            ],
            [],
        )

        # Fresh persona-only install (no legacy int--planka--API-KEY): once board membership is assigned explicitly,
        # expectedBoardRoles verifies cleanly using MAIN_API_KEY without touching argv.
        (h.tmp / "kv" / v / "int--planka--API-KEY").unlink()
        h.log.write_text("")
        routes[4] = {
            "match": "alpha-boards.tgt.example/api/boards/b-del-1",
            "body": {
                "item": {"id": "b-del-1"},
                "included": {
                    "boardMemberships": [{"userId": "u-eng", "role": "editor"}]
                },
            },
        }
        for p in (h.tmp / "migrate/alpha/tests").glob("test-alpha-*.md"):
            p.unlink()
        for p in h.tmp.glob("curl-seq-*.count"):
            p.unlink()
        (h.tmp / "routes.json").write_text(json.dumps(routes))
        r2 = h.run(
            "test-spoke.sh",
            "alpha",
            "--provider",
            "azure",
            "--skip-recall",
            env={
                "CURL_ROUTES": str(h.tmp / "routes.json"),
                "STUB_PF_SERVE": "1",
                "PLANKA_PROBE_TRIES": "3",
                "PLANKA_PROBE_SLEEP": "0",
            },
        )
        self.assertNotIn("jq: parse error", r2.stderr)
        rep2 = report(h, "test")
        self.assertIn("**PASS**", row(rep2, "planka expected board roles"))
        self.assertIn("MAIN_API_KEY", row(rep2, "planka expected board roles"))
        self.assertNotIn("cli_hdr=1", h.calls())
        self.assertIn(f"auth={hashlib.sha256(b'key-main').hexdigest()[:12]}", h.calls())

    def test_http_mempalace_readiness_gateway_tokens_and_two_session_write(self):
        h = self.h
        write_yaml(
            h.fleet / "spokes/alpha/values.yaml",
            {
                "tenant": {"hostname": "alpha.tgt.example"},
                "sidecar": {
                    "backupBucket": "az://stax1/alpha-backups",
                    "backupSchedule": "0 */6 * * *",
                },
                "gateway": {
                    "memory": {"mempalace": {"enabled": True, "transport": "http"}}
                },
            },
        )
        h.namespace("target", "spoke-alpha")["pods"] = [
            {
                "name": "gateway-0",
                "labels": {"axle.dev/component": "gateway"},
                "containers": ["gateway", "sidecar", "mempalace-hub"],
                "root": str(h.tmp / "pods/gw"),
                "rewrite": {"/axle/pack": str(h.tmp / "pods/gw/pack")},
            }
        ]
        # Missing MEMPALACE_HUB_TOKEN + missing gateway-tokens fails.
        (h.tmp / "routes.json").write_text(json.dumps(self.routes))
        h.run(
            "test-spoke.sh",
            "alpha",
            "--provider",
            "azure",
            "--skip-recall",
            env={"CURL_ROUTES": str(h.tmp / "routes.json")},
        )
        rep_fail = report(h, "test")
        self.assertIn("**FAIL**", row(rep_fail, "mempalace http hub"))

        # Provision token, sync gateway-tokens, stub healthy two-session write -> PASS without leaking token.
        v = h.tenant_vault()
        secret_tok = "mempalace-secret-bearer-token-32bytes"
        h.kv_put(v, "tenant--MEMPALACE-HUB-TOKEN", secret_tok)
        h.namespace("target", "spoke-alpha")["secrets"] = {
            "gateway-tokens": {"MEMPALACE_HUB_TOKEN": "bWVtcGFsYWNl"}
        }
        for p in (h.tmp / "migrate/alpha/tests").glob("test-alpha-*.md"):
            p.unlink()
        r_ok = h.run(
            "test-spoke.sh",
            "alpha",
            "--provider",
            "azure",
            "--skip-recall",
            env={
                "CURL_ROUTES": str(h.tmp / "routes.json"),
                "STUB_NODE_MP_REPLY": json.dumps({"ok": True, "sessions": 2}),
            },
        )
        self.assertNotIn("jq: parse error", r_ok.stderr)
        rep_ok = report(h, "test")
        self.assertIn("**PASS**", row(rep_ok, "mempalace http hub"))
        self.assertNotIn(secret_tok, rep_ok)

        # Probe error JSON must report cleanly without jq parse errors.
        for p in (h.tmp / "migrate/alpha/tests").glob("test-alpha-*.md"):
            p.unlink()
        r_err = h.run(
            "test-spoke.sh",
            "alpha",
            "--provider",
            "azure",
            "--skip-recall",
            env={
                "CURL_ROUTES": str(h.tmp / "routes.json"),
                "STUB_NODE_MP_REPLY": json.dumps(
                    {"ok": False, "error": "session 2 probe HTTP 500"}
                ),
            },
        )
        self.assertNotIn("jq: parse error", r_err.stderr)
        rep_err = report(h, "test")
        self.assertIn("**FAIL**", row(rep_err, "mempalace http hub"))
        self.assertIn("session 2 probe HTTP 500", row(rep_err, "mempalace http hub"))


class TeamsVerifyAzure(unittest.TestCase):
    def test_bot_secrets_in_key_vault(self):
        h = Harness(self)
        write_yaml(
            h.fleet / "spokes/alpha/values.yaml",
            {
                "cloud": {"provider": "azure"},
                "tenant": {"hostname": "alpha.tgt.example"},
                "gateway": {
                    "channels": {"msteams": {"enabled": True}},
                    "extraEnv": [
                        {"name": f"TENANT_MSTEAMS_{k}"}
                        for k in ("APP_ID", "APP_PASSWORD", "TENANT_ID")
                    ],
                },
                "secrets": {
                    "extra": [
                        f"TENANT_MSTEAMS_{k}"
                        for k in ("APP_ID", "APP_PASSWORD", "TENANT_ID")
                    ]
                },
            },
        )
        (h.fleet / "spokes/alpha/egress-allowlist.yaml").write_text(
            "hosts: [.botframework.com, .microsoftonline.com, smba.trafficmanager.net]\n"
        )
        v = h.tenant_vault()
        for n, val in {
            "tenant--TENANT-MSTEAMS-APP-ID": APP,
            "tenant--TENANT-MSTEAMS-APP-PASSWORD": "pw",
            "tenant--TENANT-MSTEAMS-TENANT-ID": TID,
            "int--ms-teams--CLIENT-ID": APP,
        }.items():
            h.kv_put(v, n, val)
        (h.tmp / "routes.json").write_text(
            json.dumps([{"match": "/api/messages", "code": 401}])
        )
        r = h.run(
            "teams-verify.sh",
            "alpha",
            "--provider",
            "azure",
            "--no-cluster",
            env={"CURL_ROUTES": str(h.tmp / "routes.json")},
        )
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        rep = report(h, "teams")
        for name in ("secrets: bot credentials exist", "secrets: GUID shape"):
            self.assertIn("**PASS**", row(rep, name), name)
        self.assertIn("hash match", row(rep, "secrets: Entra app reuse"))
        self.assertNotIn("gcloud", h.calls())


class SecretsCopyAzure(unittest.TestCase):
    def test_carried_over_secrets_to_key_vault(self):
        h = Harness(self)
        src = {
            "int--planka--alpha--API_KEY": "k1",
            "int--outlook--alpha--CLIENT_SECRET": "k2",
            "tenant--alpha--TENANT_MSTEAMS_APP_ID": APP,
            "tenant--alpha--TWENTY_MICROSOFT_CLIENT_SECRET": "k3",
            "tenant--alpha--GATEWAY_AUTH_TOKEN": "never",
            "int--planka--beta--API_KEY": "other-tenant",
            "int--ms-teams--hub--CLIENT_ID": "hub-app",
        }
        for n, val in src.items():
            h.sm_put("src-proj", n, val)
        v = h.tenant_vault()
        r = h.run("secrets-copy.sh", "alpha", "--provider", "azure")
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        self.assertIn(
            f"PLAN  int--planka--alpha--API_KEY -> {v}/int--planka--API-KEY", r.stderr
        )
        self.assertFalse((h.tmp / "kv" / v).exists(), "plan only without --execute")
        r = h.run("secrets-copy.sh", "alpha", "--provider", "azure", "--execute")
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        got = {p.name: p.read_text() for p in (h.tmp / "kv" / v).iterdir()}
        self.assertEqual(
            got,
            {
                "int--planka--API-KEY": "k1",
                "int--outlook--CLIENT-SECRET": "k2",
                "tenant--TENANT-MSTEAMS-APP-ID": APP,
                "tenant--TWENTY-MICROSOFT-CLIENT-SECRET": "k3",
            },
        )
        self.assertIn(
            "tags=axle-name=int--planka--alpha--API_KEY axle-managed-by=migration axle-tenant=alpha",
            h.calls(),
        )
        for value in src.values():
            self.assertNotIn(value, r.stderr)
        self.assertTrue(
            all(
                "cfg=gcloud-source" in line
                for line in h.calls().splitlines()
                if line.startswith("gcloud")
            )
        )
        h.log.write_text("")
        r = h.run("secrets-copy.sh", "alpha", "--provider", "azure", "--execute")
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        self.assertIn("copied 0, unchanged 4", r.stderr)
        self.assertNotIn("secret set", h.calls())

    def test_exclude_leaves_target_owned_credentials_alone(self):
        # Azure Tenant A: the Teams bot is Terraform-created on the target, Mattermost is not installed there
        h = Harness(self)
        for n, val in {
            "int--planka--alpha--API_KEY": "k1",
            "int--mattermost--alpha--ADMIN_TOKEN": "mm",
            "tenant--alpha--TENANT_MSTEAMS_APP_ID": APP,
            "tenant--alpha--TENANT_MSTEAMS_APP_PASSWORD": "bot",
        }.items():
            h.sm_put("src-proj", n, val)
        v = h.tenant_vault()
        h.kv_put(v, "tenant--TENANT-MSTEAMS-APP-ID", "terraform-bot")
        r = h.run(
            "secrets-copy.sh",
            "alpha",
            "--provider",
            "azure",
            "--execute",
            "--exclude",
            "--TENANT_MSTEAMS_",
            "--exclude",
            "^int--mattermost--",
        )
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        for n in (
            "tenant--alpha--TENANT_MSTEAMS_APP_ID",
            "tenant--alpha--TENANT_MSTEAMS_APP_PASSWORD",
            "int--mattermost--alpha--ADMIN_TOKEN",
        ):
            self.assertIn(f"EXCLUDED {n}", r.stderr)
        got = {p.name: p.read_text() for p in (h.tmp / "kv" / v).iterdir()}
        self.assertEqual(
            got,
            {
                "int--planka--API-KEY": "k1",
                "tenant--TENANT-MSTEAMS-APP-ID": "terraform-bot",
            },
        )
        self.assertIn("copied 1, unchanged 0", r.stderr)


HUB = """controlApi:
  tenants:
    - slug: ref
      profile: standard
keycloak:
  realmBootstrap:
    tenantRealms:
      - slug: ref
        clients: []
governedGateway:
  tenants:
    ref:
      policySet: default
mcp:
  servers:
    planka:
      tenants:
        - ref
"""


class ProvisionAzure(unittest.TestCase):
    def setUp(self):
        h = self.h = Harness(self)
        f = h.fleet
        write_yaml(f / "roster.yaml", {"canary": "ref", "order": ["ref"]})
        write_yaml(
            f / "versions.yaml",
            {"modules": {"planka": {"chart": "1.0.0"}, "rag-api": {"chart": "1.0.0"}}},
        )
        write_yaml(
            f / "bootstrap/values/axle-argocd-bootstrap.yaml",
            {"tenants": [{"slug": "ref"}]},
        )
        (f / "hub").mkdir(parents=True)
        (f / "hub/values.yaml").write_text(HUB)
        write_yaml(
            f / "spokes/ref/values.yaml",
            {
                "slug": "ref",
                "tenant": {
                    "hostname": "ref.tgt.example",
                    "gsaEmail": "tenant-ref@p.iam.gserviceaccount.com",
                },
                "secrets": {
                    "provider": "gcp",
                    "projectId": "p",
                    "cluster": {"name": "c"},
                    "storeName": "gcp-secret-manager",
                },
                "sidecar": {"backupBucket": "p-ref-backups"},
                "wiki": {"repo": "example/ref-content"},
            },
        )
        write_yaml(
            f / "spokes/ref/modules.yaml",
            {
                "modules": [
                    {
                        "name": "planka",
                        "enabled": True,
                        "values": {"module": {"hostname": "ref-boards.tgt.example"}},
                    }
                ]
            },
        )
        write_yaml(
            f / "spokes/ref/pulse-values.yaml",
            {
                "pulse": {
                    "hostname": "ref-pulse.tgt.example",
                    "config": {"realm": "client-ref"},
                }
            },
        )
        (f / "spokes/ref/egress-allowlist.yaml").write_text("hosts: []\n")
        inv = h.tmp / "migrate/alpha/inventory/20261001T000000Z"
        inv.mkdir(parents=True)
        (inv / "inventory.json").write_text(
            json.dumps(
                {
                    "personas": [{"id": "main"}],
                    "modules": {"running": [{"name": "planka"}, {"name": "rag-api"}]},
                }
            )
        )
        os.symlink(inv, h.tmp / "migrate/alpha/inventory/latest")
        self.tf = h.tmp / "outputs.json"
        self.tf.write_text(
            json.dumps(
                {
                    k: {"sensitive": False, "value": v}
                    for k, v in {
                        "tenant_id": TID,
                        "storage_account_name": "stax1",
                        "identity_client_ids": {
                            "alpha/sidecar": "cid-sidecar",
                            "alpha/pulse": "cid-pulse",
                            "alpha/external-secrets": "cid-eso",
                            "alpha/module-planka": "cid-planka",
                        },
                        "tenant_container_names": {
                            "alpha": {
                                p: f"alpha-{p}"
                                for p in (
                                    "docs",
                                    "datasets",
                                    "dashboards",
                                    "filemanager",
                                    "backups",
                                    "audit",
                                )
                            }
                        },
                        "tenant_key_vault_uris": {
                            "alpha": "https://kv-ax1-t-0a1b2c3d.vault.azure.net/"
                        },
                        "tenant_key_vault_names": {"alpha": "kv-ax1-t-0a1b2c3d"},
                    }.items()
                }
            )
        )
        self.gcp_fleet = h.tmp / "fleet-gcp"
        shutil.copytree(f, self.gcp_fleet)

    def test_azure_values_from_terraform_outputs(self):
        h = self.h
        r = h.run(
            "provision-spoke.sh",
            "alpha",
            "--provider",
            "azure",
            "--tf-outputs",
            str(self.tf),
        )
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        v = yaml.safe_load((h.fleet / "spokes/alpha/values.yaml").read_text())
        self.assertEqual(
            v["tenant"]["azure"],
            {"clientId": "cid-sidecar", "pulseClientId": "cid-pulse"},
        )
        self.assertNotIn("gsaEmail", v["tenant"])
        self.assertEqual(v["cloud"]["provider"], "azure")
        self.assertEqual(v["secrets"]["provider"], "azure")
        self.assertEqual(
            v["secrets"]["azure"],
            {
                "vaultUrl": "https://kv-ax1-t-0a1b2c3d.vault.azure.net/",
                "tenantId": TID,
                "clientId": "cid-eso",
            },
        )
        self.assertNotIn("projectId", v["secrets"])
        self.assertEqual(v["sidecar"]["backupBucket"], "az://stax1/alpha-backups")
        pv = yaml.safe_load((h.fleet / "spokes/alpha/pulse-values.yaml").read_text())[
            "pulse"
        ]["config"]
        self.assertEqual(
            (pv["dashboardsBucket"], pv["datasetsBucket"], pv["docsBucket"]),
            (
                "az://stax1/alpha-dashboards",
                "az://stax1/alpha-datasets",
                "az://stax1/alpha-docs",
            ),
        )
        mods = {
            m["name"]: m
            for m in yaml.safe_load(
                (h.fleet / "spokes/alpha/modules.yaml").read_text()
            )["modules"]
        }
        self.assertEqual(
            mods["planka"]["values"]["tenant"]["azure"]["clientId"], "cid-planka"
        )
        summary = (h.tmp / "migrate/alpha/converted/provision-alpha.md").read_text()
        self.assertIn("Key Vault (plan unit A1 names", summary)
        self.assertIn("mint-tenant-secrets.sh alpha --provider azure", summary)
        self.assertIn("secrets-copy.sh alpha --provider azure --execute", summary)
        self.assertIn("rag-api: no Terraform identity alpha/module-rag-api", summary)
        self.assertNotIn("Secret Manager names", summary)
        self.assertNotIn("gcloud", h.calls())

    def test_refuses_outputs_without_the_slug(self):
        h = self.h
        d = json.loads(self.tf.read_text())
        d["identity_client_ids"]["value"] = {}
        self.tf.write_text(json.dumps(d))
        r = h.run(
            "provision-spoke.sh",
            "alpha",
            "--provider",
            "azure",
            "--tf-outputs",
            str(self.tf),
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn(
            "add alpha to tenant_slugs in the Azure env and apply first", r.stderr
        )
        r = h.run("provision-spoke.sh", "alpha", "--provider", "azure")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("--tf-outputs", r.stderr)

    def test_gcp_rendering_unchanged(self):
        h = self.h
        r = h.run("provision-spoke.sh", "alpha", env={"FLEET_DIR": str(self.gcp_fleet)})
        self.assertEqual(r.returncode, 0, r.stderr[-4000:])
        v = yaml.safe_load((self.gcp_fleet / "spokes/alpha/values.yaml").read_text())
        self.assertEqual(
            v["tenant"]["gsaEmail"], "tenant-alpha@axle-proj.iam.gserviceaccount.com"
        )
        self.assertEqual(v["sidecar"]["backupBucket"], "axle-proj-alpha-backups")
        self.assertNotIn("azure", v["tenant"])
        self.assertEqual(v["secrets"]["projectId"], "p")
        pv = yaml.safe_load(
            (self.gcp_fleet / "spokes/alpha/pulse-values.yaml").read_text()
        )["pulse"]["config"]
        self.assertEqual(pv["docsBucket"], "axle-proj-alpha-docs")
        summary = (h.tmp / "migrate/alpha/converted/provision-alpha.md").read_text()
        self.assertIn("3. Secret Manager names (create/mint):", summary)


if __name__ == "__main__":
    unittest.main()
