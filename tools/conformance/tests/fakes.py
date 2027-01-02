"""Fakes for axle-conformance tests: one Scenario holds a fake cluster (kubectl, helm, az, gcloud, bash test-spoke.sh)
and a fake network (Control API, LiteLLM, Keycloak, TLS handshakes, plain HTTP). A green scenario passes every
check; tests break one thing at a time. Tenants are example-tenant and other-tenant (layering law: no real tenant)."""

import copy
import json
import os
import re
import shlex
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from conformance.net import HttpResponse  # noqa: E402

A, B = "example-tenant", "other-tenant"
DOMAIN = "example.test"
KC = f"auth.{DOMAIN}"
HUB_TOKEN = "hub-token-value-0123456789abcdef0123456789"
LLM_KEY = "sk-tenant-key-value-0123456789"
OPERATOR_TOKEN = "operator-access-token-value-0123456789"
REGISTRY_TOKEN = "registry-access-token-value-0123456789"
D1 = "sha256:" + "1" * 64
D2 = "sha256:" + "2" * 64
ACR = "axlecr.azurecr.io"
GAR = "europe-docker.pkg.dev/axle-test/axle-images"


def to_yaml(v, ind=0):
    """Block-style YAML (strings JSON-quoted) for fleet fixtures; read back by yamlite."""
    pad = " " * ind
    if isinstance(v, dict):
        if not v:
            return pad + "{}\n"
        out = ""
        for k, x in v.items():
            if isinstance(x, (dict, list)) and x:
                out += f"{pad}{k}:\n" + to_yaml(x, ind + 2)
            else:
                out += f"{pad}{k}: {_scalar(x)}\n"
        return out
    if isinstance(v, list):
        if not v:
            return pad + "[]\n"
        out = ""
        for x in v:
            if isinstance(x, dict) and x:
                body = to_yaml(x, ind + 2)
                out += pad + "- " + body[ind + 2 :]
            else:
                out += f"{pad}- {_scalar(x)}\n"
        return out
    return pad + _scalar(v) + "\n"


def _scalar(x):
    if x is None:
        return "null"
    if isinstance(x, bool):
        return "true" if x else "false"
    if isinstance(x, (int, float)):
        return str(x)
    if isinstance(x, (dict, list)):
        return "{}" if isinstance(x, dict) else "[]"
    return json.dumps(x)


def registry(provider):
    return ACR + "/axle" if provider == "azure" else GAR


def write_fleet(
    root, provider, extra_platform=None, chat_provider="mattermost", edge_flavor=None
):
    reg = registry(provider)
    files = {
        "hub/values.yaml": {
            "domain": DOMAIN,
            "controlApi": {
                "image": f"{reg}/control-api@{D1}",
                "chat": {"provider": chat_provider},
                "operator": {
                    "enabled": True,
                    "realms": [{"binding": "hub", "realm": "hub"}],
                    "audience": ["mcp-axle", "control-api"],
                    "groupRoles": {"hub-admins": "hub-admin"},
                    "mfa": {"required": False},
                },
                "siteEdge": {"hostname": "abc123.fz62.alb.azure.com"},
            },
            "mcpAxle": {
                "enabled": True,
                "hostname": f"mcp.{DOMAIN}",
                "image": f"{reg}/mcp-axle@{D1}",
            },
            "chat": {
                "enabled": True,
                "hostname": f"hub-threads.{DOMAIN}",
                "legacyHostnames": [f"old.{DOMAIN}"],
            },
            "keycloak": {
                "hostname": KC,
                "realmBootstrap": {
                    "hubRealm": {
                        "identityProviders": [
                            {
                                "alias": "microsoft"
                                if provider == "azure"
                                else "google",
                                "enabled": True,
                            }
                        ]
                    },
                    "tenantRealms": [
                        {
                            "slug": A,
                            "identityProviders": [
                                {"alias": "microsoft", "enabled": True}
                            ],
                        },
                        {"slug": B},
                    ],
                },
            },
            "platformSecrets": {"storeName": "axle-platform"},
        },
        "hub/agents-values.yaml": {
            "slug": "hub",
            "sidecar": {
                "backupBucket": "az://staxle/backups"
                if provider == "azure"
                else "axle-test-hub-backups"
            },
        },
        "roster.yaml": {"canary": A, "order": [A, B]},
        "bootstrap/values/axle-platform.yaml": {
            "cloud": {"provider": provider},
            "edge": {
                "enabled": True,
                **({"flavor": edge_flavor} if edge_flavor else {}),
            },
            "admission": {
                "imageDigest": {
                    "allowedRegistries": [ACR]
                    if provider == "azure"
                    else [GAR.split("/")[0]]
                }
            },
            **(extra_platform or {}),
        },
        "versions.yaml": {"axle": {"charts": {"axle-hub": "1.0.0"}}},
    }
    for slug in (A, B):
        bucket = (
            f"az://staxle/{slug}-backups"
            if provider == "azure"
            else f"axle-test-{slug}-backups"
        )
        files[f"spokes/{slug}/values.yaml"] = {
            "slug": slug,
            "tenant": {"hostname": f"{slug}.{DOMAIN}"},
            "images": {
                "gateway": f"{reg}/gateway@{D1}",
                "sidecar": f"{reg}/sidecar@{D1}",
            },
            "sidecar": {"backupBucket": bucket},
        }
        files[f"spokes/{slug}/modules.yaml"] = {
            "modules": [
                {
                    "name": "planka",
                    "values": {"module": {"hostname": f"{slug}-boards.{DOMAIN}"}},
                },
                {
                    "name": "twenty",
                    "enabled": False,
                    "values": {"module": {"hostname": f"{slug}-crm.{DOMAIN}"}},
                },
            ]
        }
    hub = files["hub/values.yaml"]
    if chat_provider == "teams":
        hub["controlApi"]["chat"]["teams"] = {
            "tools": {"enabled": True, "allowWrites": False},
            "serviceUrl": "https://smba.example.test/",
            "opsConversationId": "19:ops@thread.tacv2",
        }
    if provider == "azure":
        idp = hub["keycloak"]["realmBootstrap"]["hubRealm"]["identityProviders"][0]
        idp["groupClaim"] = {
            "claim": "groups",
            "value": "00000000-0000-0000-0000-000000000001",
            "group": "hub-admins",
        }
        hub["keycloak"]["realmBootstrap"]["hubRealm"]["groups"] = [
            "hub-admins",
            "hub-viewers",
        ]
        hub["hubRunners"] = {"enabled": True, "allowWrites": False}
        hub["runners"] = {"enabled": False}
        hub["mentionRouter"] = {"enabled": False}
    for rel, doc in files.items():
        p = os.path.join(root, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w", encoding="utf-8") as fh:
            fh.write("# fixture\n" + to_yaml(doc))
    return files


# ---------------------------------------------------------------------------------------------------------------
class FakeProc:
    def poll(self):
        return None

    def terminate(self):
        pass


class Res:
    def __init__(self, rc=0, out="", err=""):
        self.rc, self.out, self.err = rc, out, err


class FakeClock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def pod(ns, name, labels, containers, images=None, digests=None):
    images = images or {}
    digests = digests or {}
    return {
        "metadata": {"namespace": ns, "name": name, "labels": labels},
        "spec": {
            "containers": [
                {"name": c, "image": images.get(c, f"x/{c}@{D1}")} for c in containers
            ]
        },
        "status": {
            "phase": "Running",
            "containerStatuses": [
                {
                    "name": c,
                    "image": images.get(c, ""),
                    "imageID": f"{images.get(c, 'x').split('@')[0]}@{digests.get(c, D1)}",
                }
                for c in containers
            ],
        },
    }


def deployment(ns, name, component, env_names):
    return {
        "metadata": {
            "namespace": ns,
            "name": name,
            "labels": {"axle.dev/component": component},
        },
        "spec": {
            "template": {
                "spec": {
                    "containers": [
                        {
                            "name": "c",
                            "env": [{"name": n, "value": "x"} for n in env_names],
                        }
                    ]
                }
            }
        },
    }


class Scenario:
    """Fake cluster + fake network. Attributes are the knobs tests turn."""

    def __init__(self, provider="gcp", fleet_root=None):
        self.provider = provider
        self.tmp = tempfile.mkdtemp(prefix="conformance-test-")
        self.fleet_root = fleet_root or os.path.join(self.tmp, "fleet")
        if not fleet_root:
            write_fleet(self.fleet_root, provider)
        self.report_dir = os.path.join(self.tmp, "report")
        self.clock = FakeClock()
        self.binaries = {
            "kubectl",
            "helm",
            "bash",
            "jq",
            "curl",
            "node",
            "python3",
            "az" if provider == "azure" else "gcloud",
        }
        self.calls = []
        self.requests = []
        reg = registry(provider)
        self.prefix = "axt"
        vault_a = "https://kv-axt-t-aaaaaaaa.vault.azure.net"
        vault_b = "https://kv-axt-t-bbbbbbbb.vault.azure.net"
        self.objects = {
            "namespace": [
                {"metadata": {"name": n, "labels": {}}}
                for n in ("platform", "hub", "argocd", f"spoke-{A}", f"spoke-{B}")
            ],
            "pod": [
                pod(
                    f"spoke-{A}",
                    "gateway-0",
                    {"axle.dev/component": "gateway"},
                    ["gateway", "sidecar"],
                    {
                        "gateway": f"{reg}/gateway@{D1}",
                        "sidecar": f"{reg}/sidecar@{D1}",
                    },
                ),
                pod(
                    f"spoke-{B}",
                    "gateway-0",
                    {"axle.dev/component": "gateway"},
                    ["gateway", "sidecar"],
                    {
                        "gateway": f"{reg}/gateway@{D1}",
                        "sidecar": f"{reg}/sidecar@{D1}",
                    },
                ),
                pod(
                    "hub",
                    "gateway-0",
                    {"axle.dev/component": "gateway"},
                    ["gateway", "sidecar"],
                    {
                        "gateway": f"{reg}/gateway@{D1}",
                        "sidecar": f"{reg}/sidecar@{D1}",
                    },
                ),
                pod(
                    "platform",
                    "control-api-0",
                    {"app.kubernetes.io/name": "control-api"},
                    ["control-api"],
                    {"control-api": f"{reg}/control-api@{D1}"},
                ),
                pod(
                    "platform",
                    "keycloak-0",
                    {"app.kubernetes.io/name": "keycloak"},
                    ["keycloak"],
                    {"keycloak": f"{reg}/keycloak@{D1}"},
                ),
            ],
            "validatingadmissionpolicy": [
                {"metadata": {"name": f"axle-platform-{s}", "uid": f"uid-{s}"}}
                for s in (
                    "image-digest-pinned",
                    "no-sa-token-automount",
                    "externalsecret-prefix",
                    "no-host-access",
                    "resource-limits",
                    "tenant-namespace-labels",
                    "rbac-writes",
                )
            ],
            "clustersecretstore": [
                {
                    "metadata": {"name": "axle-platform"},
                    "spec": {
                        "conditions": [{"namespaces": ["platform", "hub"]}],
                        "provider": {
                            "azurekv": {
                                "vaultUrl": "https://kv-axt-platform.vault.azure.net"
                            }
                        }
                        if provider == "azure"
                        else {"gcpsm": {"projectID": "axle-test"}},
                    },
                    "status": {"conditions": [{"type": "Ready", "status": "True"}]},
                }
            ],
            "secretstore": [
                {
                    "metadata": {"namespace": f"spoke-{s}", "name": "tenant"},
                    "spec": {
                        "provider": {"azurekv": {"vaultUrl": v}}
                        if provider == "azure"
                        else {"gcpsm": {"projectID": "axle-test"}}
                    },
                    "status": {"conditions": [{"type": "Ready", "status": "True"}]},
                }
                for s, v in ((A, vault_a), (B, vault_b))
            ],
            "externalsecret": [
                {
                    "metadata": {"namespace": f"spoke-{A}", "name": "gateway"},
                    "status": {
                        "conditions": [
                            {
                                "type": "Ready",
                                "status": "True",
                                "reason": "SecretSynced",
                            }
                        ]
                    },
                }
            ],
            "httproute": [
                {
                    "metadata": {"namespace": f"spoke-{A}", "name": "gateway"},
                    "spec": {
                        "rules": [{"backendRefs": [{"name": "gateway", "port": 3737}]}]
                    },
                }
            ],
            "healthcheckpolicy": [
                {
                    "metadata": {"namespace": f"spoke-{A}", "name": "gateway"},
                    "spec": {"targetRef": {"kind": "Service", "name": "gateway"}},
                }
            ],
            "configmap": [
                {
                    "metadata": {
                        "namespace": f"spoke-{A}",
                        "name": "module-planka-hooks",
                    },
                    "data": {
                        "backup.sh": 'axle_objects put "${url}.sha256"',
                        "restore.sh": "case --verify-only",
                    },
                }
            ],
            "job": [],
            # governed gateway and two MCP servers (#1210): the gateway signs, every server mounts the public half
            "deployment": [
                deployment(
                    "platform",
                    "governed-gateway",
                    "governed-gateway",
                    ["SIGNING_KEY_FILE"],
                )
            ]
            + [
                deployment(
                    "platform",
                    f"mcp-{s}",
                    "mcp-server",
                    ["PORT", "AXLE_TENANT_PUBLIC_KEY_FILE"],
                )
                for s in ("planka", "outlook")
            ],
            # the module ApplicationSet layout: chart source with $fleet valueFiles + inline values, and the fleet ref
            "application": [
                {
                    "metadata": {"namespace": "argocd", "name": f"spoke-{A}-planka"},
                    "spec": {
                        "sources": [
                            {
                                "repoURL": f"{reg.split('/')[0]}/axle/charts",
                                "chart": "module-planka",
                                "targetRevision": "1.2.3",
                                "helm": {
                                    "releaseName": "module-planka",
                                    "ignoreMissingValueFiles": True,
                                    "valueFiles": [
                                        f"$fleet/spokes/{A}/values.yaml",
                                        f"$fleet/spokes/{A}/absent.yaml",
                                    ],
                                    "values": "module:\n  hostname: x\n",
                                    "parameters": [{"name": "tenant.slug", "value": A}],
                                },
                            },
                            {
                                "repoURL": "https://github.com/example/fleet.git",
                                "targetRevision": "main",
                                "ref": "fleet",
                            },
                        ]
                    },
                }
            ],
        }
        self.hook_template = {
            "metadata": {
                "labels": {
                    "app": "planka",
                    "job-name": "module-planka-backup",
                    "controller-uid": "x",
                }
            },
            "spec": {
                "serviceAccountName": "planka-hooks",
                "restartPolicy": "Never",
                "containers": [
                    {
                        "name": "hook",
                        "image": f"{reg}/module-tools@{D1}",
                        "command": ["/bin/bash", "/scripts/backup.sh"],
                        "env": [
                            {"name": "PGHOST", "value": "db"},
                            {
                                "name": "PGPASSWORD",
                                "valueFrom": {
                                    "secretKeyRef": {"name": "db", "key": "pw"}
                                },
                            },
                            {"name": "BACKUP_BUCKET", "value": "b"},
                        ],
                    }
                ],
            },
        }
        self.live_hook_job = True
        self.helm_private = False  # the chart registry needs a login
        self.helm_broken = False
        self.helm_logins = {}
        self.helm_logouts = []
        self.registry_token_ok = True
        # knobs
        self.admission_on = True
        self.allowed = [ACR] if provider == "azure" else [GAR.split("/")[0]]
        self.cluster_store_admission = True
        self.vap_self_heal = True
        self.pods_with_curl = set()
        self.old_images = set()  # (ns, pod) whose image has no A2/A3 node modules
        self.identity_error = {}
        # sidecar /status mcpJwt + loopback proxy answer per '<ns>/<pod>' (the mcp-jwt probe); default: a current JWT
        # the governed gateway accepted
        self.mcp_jwt = {}
        self.secret_status = {}
        self.object_fail = {}
        self.audit_overwrite_accepted = False
        self.audit_empty = (
            False  # no audit row yet (fresh install): the check appends a probe event
        )
        self.audit_probe_object = (
            True  # the probe event gets an object (False: the stream cannot write)
        )
        self.audit_posts = []
        self.pod_issuer = None
        self.brokers = {
            "hub": ["microsoft" if provider == "azure" else "google"],
            f"client-{A}": ["microsoft"],
        }
        self.job_outcomes = {}
        self.backup_sha = "ab" * 32
        self.test_spoke_rows = [
            ("argo (spoke app)", "PASS", "spoke-x=Synced/Healthy"),
            ("pulse", "SKIP", "no pulse"),
        ]
        self.secrets = {
            "platform--control-api--HUB_TOKEN": HUB_TOKEN,
            f"tenant--{A}--LLM_PROXY_KEY": LLM_KEY,
        }
        # network
        self.apps = [
            {
                "name": f"spoke-{A}",
                "sync": {"status": "Synced"},
                "health": {"status": "Healthy"},
                "operation": {"phase": "Succeeded"},
            },
            {
                "name": "hub",
                "sync": {"status": "Synced"},
                "health": {"status": "Healthy"},
                "operation": None,
            },
        ]
        self.apps_sequence = None
        self.llm_health = {
            "ready": True,
            "live": True,
            "readiness": {
                "httpStatus": 200,
                "db": "connected",
                "litellmVersion": "1.80",
            },
        }
        model_provider = "azure" if provider == "azure" else "vertex_ai"
        up = "azure/gpt-5-mini" if provider == "azure" else "vertex_ai/gemini-2.5-flash"
        self.models = [
            {"name": "default", "provider": model_provider, "upstream": up},
            {"name": "simple", "provider": model_provider},
            {"name": "text-embedding", "provider": model_provider},
        ]
        self.allowlist = ["default", "simple", "text-embedding"]
        self.completion_status = {}
        self.completion_body = {}  # alias -> raw 200 body
        self.embed_dims = 1536  # width the fake /v1/embeddings returns when the request names no dimensions
        self.spend = {
            "since": "2026-10-22T00:00:00.000Z",
            "until": "2026-10-23T12:00:00.000Z",
            "window": "24h",
            "generatedAt": "2026-10-23T12:00:00.000Z",
            "source": "aggregate",
            "dateRange": None,
            "truncated": False,
            "tenants": [
                {
                    "slug": A,
                    "spendUsd": 1.5,
                    "requests": 10,
                    "tokens": 1000,
                    "budget": None,
                },
                {"slug": B, "spendUsd": 0, "requests": 0, "tokens": 0, "budget": None},
            ],
            # window groups as GET /api/fleet/spend answers them (fleetspend.js windowGroups: no `day`); the
            # model is the alias on one row and the upstream id without its provider prefix on the other
            "groups": [
                {
                    "tenant": A,
                    "keyAlias": f"tenant-{A}",
                    "model": "default",
                    "persona": "unattributed",
                    "spendUsd": 1.2,
                    "requests": 8,
                    "tokens": 800,
                },
                {
                    "tenant": A,
                    "keyAlias": f"tenant-{A}",
                    "model": up.split("/", 1)[1],
                    "persona": "unattributed",
                    "spendUsd": 0.3,
                    "requests": 2,
                    "tokens": 200,
                },
            ],
            "unavailable": {},
            "notes": {},
        }
        self.conversation_reply = "marker"
        self.thread_has_reply = True
        self.conversation_status = 201
        self.operator_probe = (200, {"tenants": [{"slug": A}]})
        self.directive_event = "directive.done"
        self.tls_hosts = {}
        self.mcp_served = True
        # deployment/<name> logs from the start (kubectl logs --limit-bytes): the startup lines gateway-signing reads
        self.deploy_logs = {
            "governed-gateway": '{"type":"axle.gateway","level":"info","msg":"listening","port":8080,"signing":true,"tenantJwt":true}\n'
            '{"type":"axle.audit","tenant":"hub"}\n',
            "mcp-planka": 'npm notice\n{"type":"mcp.start","server":"planka","verifyingGatewaySignature":true}\n',
            "mcp-outlook": '{"type":"mcp.start","server":"outlook","verifyingGatewaySignature":true}\n',
        }
        self.redirects = {}
        self.issuers = {}
        self.login_ok = True
        self.run_id = None

    # ---- runner interface -------------------------------------------------------------------------------------
    def which(self, name):
        return f"/fake/bin/{name}" if name in self.binaries else None

    def spawn(self, argv, env=None):
        self.calls.append(list(argv))
        return FakeProc()

    def run(self, argv, input=None, timeout=60, env=None):
        self.calls.append(list(argv))
        r = self._dispatch(list(argv), input, env or {})
        from conformance.runner import CmdResult

        return CmdResult(argv, r.rc, r.out, r.err)

    def _dispatch(self, argv, input, env):
        tool = argv[0]
        if tool not in self.binaries:
            return Res(127, "", f"{tool}: not found")
        if tool == "kubectl":
            return self._kubectl(argv[1:], input)
        if tool == "helm":
            cfg = env.get("HELM_REGISTRY_CONFIG")
            if argv[1:3] == ["registry", "login"]:
                if input != REGISTRY_TOKEN or not cfg:
                    return Res(1, "", "Error: login failed: unauthorized")
                self.helm_logins[cfg] = argv[argv.index("--username") + 1]
                return Res(0, "Login Succeeded")
            if argv[1:3] == ["registry", "logout"]:
                self.helm_logouts.append(cfg)
                self.helm_logins.pop(cfg, None)
                return Res(0, "Removing login credentials")
            if self.helm_private and cfg not in self.helm_logins:
                return Res(
                    1,
                    "",
                    'Error: failed to perform "FetchReference" on source: GET https://registry/v2/token: 403 Forbidden',
                )
            if self.helm_broken:
                return Res(
                    1,
                    "",
                    "Error: template: module-planka/templates/hook-backup.yaml:3: backup.bucket is required",
                )
            return Res(
                0,
                "apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: module-planka-backup\n",
            )
        if tool == "az" and argv[1:3] == ["acr", "login"]:
            self.acr_login_name = argv[argv.index("--name") + 1]
            return (
                Res(0, REGISTRY_TOKEN + "\n")
                if self.registry_token_ok
                else Res(1, "", "ERROR: unauthorized")
            )
        if tool == "az":
            vault = argv[argv.index("--vault-name") + 1]
            name = argv[argv.index("--name") + 1]
            for logical, val in self.secrets.items():
                from conformance.context import kv_locate

                if kv_locate(logical, self.prefix) == (vault, name):
                    return Res(0, val + "\n")
            return Res(3, "", f"SecretNotFound {vault}/{name}")
        if tool == "gcloud":
            if argv[1:3] == ["config", "get-value"]:
                return Res(0, "axle-test\n")
            if argv[1:3] == ["auth", "print-access-token"]:
                return (
                    Res(0, REGISTRY_TOKEN + "\n")
                    if self.registry_token_ok
                    else Res(1, "", "ERROR: (gcloud.auth) no credentialed accounts")
                )
            name = argv[argv.index("--secret") + 1]
            return (
                Res(0, self.secrets[name] + "\n")
                if name in self.secrets
                else Res(1, "", "NOT_FOUND")
            )
        if tool == "python3":
            return Res(0)
        if tool == "bash" and argv[1].endswith("test-spoke.sh"):
            out = argv[argv.index("--report") + 1]
            rows = "\n".join(
                f"| {n} | **{s}** | {d} |" for n, s, d in self.test_spoke_rows
            )
            with open(out, "w", encoding="utf-8") as fh:
                fh.write(
                    f"# Spoke test\n\n| check | result | detail |\n|---|---|---|\n{rows}\n"
                )
            self.test_spoke_env = env
            return Res(1 if any(s == "FAIL" for _, s, _ in self.test_spoke_rows) else 0)
        return Res(1, "", f"unexpected command {argv}")

    # ---- kubectl ----------------------------------------------------------------------------------------------
    KINDS = {
        "validatingadmissionpolicies": "validatingadmissionpolicy",
        "pods": "pod",
        "namespaces": "namespace",
        "clustersecretstores": "clustersecretstore",
        "secretstores": "secretstore",
        "externalsecrets": "externalsecret",
        "httproutes": "httproute",
        "jobs": "job",
        "configmaps": "configmap",
        "applications": "application",
        "deployments": "deployment",
    }

    def _kind(self, k):
        k = "healthcheckpolicy" if k.startswith("healthcheckpolic") else k
        return self.KINDS.get(k, k)

    def _kubectl(self, a, input):
        verb = a[0]
        ns = a[a.index("-n") + 1] if "-n" in a else None
        if verb == "get":
            kind = self._kind(a[1])
            if kind == "healthcheckpolicy" and a[1] != self._hcp_kind():
                return Res(1, "", "error: the server doesn't have a resource type")
            pos, i = [], 2
            while i < len(a):
                if a[i] in ("-n", "-l", "-o", "-c"):
                    i += 2
                    continue
                if not a[i].startswith("-"):
                    pos.append(a[i])
                i += 1
            name = pos[0] if pos else None
            items = [
                o
                for o in self.objects.get(kind, [])
                if ns is None or o["metadata"].get("namespace") == ns
            ]
            if "-l" in a:
                for sel in a[a.index("-l") + 1].split(","):
                    k, v = sel.split("=")
                    items = [
                        o
                        for o in items
                        if (o["metadata"].get("labels") or {}).get(k) == v
                    ]
            if name:
                hit = [o for o in items if o["metadata"]["name"] == name]
                if kind == "job" and hit:
                    self._job_status(hit[0])
                return (
                    Res(0, json.dumps(hit[0]))
                    if hit
                    else Res(
                        1,
                        "",
                        f'Error from server (NotFound): {kind} "{name}" not found',
                    )
                )
            return Res(0, json.dumps({"items": items}))
        if verb == "create":
            doc = json.loads(input) if input.strip().startswith("{") else None
            if "--dry-run=client" in a:
                return Res(
                    0,
                    json.dumps(
                        {
                            "kind": "Job",
                            "spec": {"template": copy.deepcopy(self.hook_template)},
                        }
                    ),
                )
            if "--dry-run=server" in a:
                return self._admit(doc)
            kind = doc["kind"].lower()
            if kind == "namespace":
                self.objects["namespace"].append(doc)
                self.scratch = doc
            else:
                doc["metadata"].setdefault("namespace", ns)
                self.objects.setdefault(kind, []).append(doc)
            return Res(0, f"{kind} created")
        if verb == "delete":
            kind = self._kind(a[1])
            if kind == "validatingadmissionpolicy":
                for o in self.objects[kind]:
                    if o["metadata"]["name"] == a[2]:
                        o["metadata"]["uid"] = (
                            "uid-new" if self.vap_self_heal else o["metadata"]["uid"]
                        )
                        self.deleted_vap = a[2]
                        if not self.vap_self_heal:
                            self.objects[kind].remove(o)
                        break
            if kind == "namespace":
                self.deleted_namespace = a[2]
            return Res(0, "deleted")
        if verb == "exec":
            return self._exec(a, input)
        if verb == "logs":
            kind, name = a[a.index("-n") + 2].split("/", 1)
            if kind == "deployment":
                return (
                    Res(0, self.deploy_logs[name])
                    if name in self.deploy_logs
                    else Res(1, "", f'deployments.apps "{name}" not found')
                )
            job = next(o for o in self.objects["job"] if o["metadata"]["name"] == name)
            return Res(0, "\n".join(self._job_outcome(job)[1]) + "\n")
        return Res(1, "", f"unexpected kubectl {a}")

    def _hcp_kind(self):
        f = "agc" if self.provider == "azure" else "gke"
        # what each API server actually serves (AGC's CRD plural is singular), not a copy of checks/edge.py HCP
        return {
            "gke": "healthcheckpolicies.networking.gke.io",
            "agc": "healthcheckpolicy.alb.networking.azure.io",
        }[f]

    def _admit(self, doc):
        if doc["kind"] == "ExternalSecret":
            if (
                self.cluster_store_admission
                and doc["spec"]["secretStoreRef"]["kind"] == "ClusterSecretStore"
            ):
                return Res(
                    1,
                    "",
                    'The externalsecrets "x" is invalid: ValidatingAdmissionPolicy denied request: axle: tenant ExternalSecrets must use the namespace SecretStore, not a ClusterSecretStore',
                )
            return Res(0, "externalsecret created (server dry run)")
        if not self.admission_on:
            return Res(0, "deployment created (server dry run)")
        img = doc["spec"]["template"]["spec"]["containers"][0]["image"]
        if img.endswith(":latest"):
            return Res(
                1,
                "",
                f"deployments.apps is forbidden: ValidatingAdmissionPolicy 'axle-platform-image-digest-pinned' denied request: axle: image tag placeholder or :latest is not allowed in tenant namespaces: probe={img}",
            )
        if not re.search(r"@sha256:[0-9a-f]{64}$", img):
            return Res(
                1, "", "axle: images in tenant namespaces must be pinned by digest"
            )
        if self.allowed and not any(img.startswith(p + "/") for p in self.allowed):
            return Res(
                1,
                "",
                f"ValidatingAdmissionPolicy denied request: axle: images in tenant namespaces must come from an allowed registry ({', '.join(self.allowed)}): probe={img}",
            )
        return Res(0, "deployment created (server dry run)")

    def _exec(self, a, input):
        rest = a[a.index("--") + 1 :]
        ns = a[a.index("-n") + 1]
        pod_name = a[a.index("-n") + 2]
        if rest[:2] == ["sh", "-c"] and "command -v" in rest[2]:
            return Res(0 if (ns, pod_name) in self.pods_with_curl else 1)
        if rest[:2] == ["sh", "-c"] and rest[2].startswith("for f in "):
            files = rest[2][len("for f in ") :].split(";")[0].split()
            return Res(
                0,
                "".join(f + "\n" for f in files)
                if (ns, pod_name) in self.old_images
                else "",
            )
        if rest[:2] == ["sh", "-c"] and "kcadm" in rest[2]:
            realm = rest[4] if len(rest) > 4 else re.search(r"-r (\S+)", rest[2])[1]
            return Res(0, "".join(f"{x},true\n" for x in self.brokers.get(realm, [])))
        if rest[:2] == ["bash", "-s"]:
            self.shell_scripts = getattr(self, "shell_scripts", []) + [input]
            if "axle_objects put" in input and '"steps"' in input:
                return Res(
                    0,
                    json.dumps(
                        {
                            "provider": self.provider,
                            "via": "shell",
                            "steps": [
                                {"step": s, "ok": True, "detail": ""}
                                for s in ("put", "stat", "get", "rm", "gone")
                            ],
                        }
                    )
                    + "\n",
                )
            return Res(
                0,
                json.dumps(
                    {
                        "provider": self.provider,
                        "via": "shell",
                        "results": [
                            {"scope": s, "ok": True, "length": 900}
                            for s in ("objects", "secrets")
                        ],
                    }
                )
                + "\n",
            )
        if rest[:2] == ["node", "--input-type=module"]:
            return Res(0, json.dumps(self._node(ns, pod_name, input)) + "\n")
        return Res(1, "", f"unexpected exec {rest}")

    def _node(self, ns, pod_name, script):
        m = re.search(r"const P = (\{.*?\});\n", script)
        p = json.loads(m[1]) if m else {}
        key = f"{ns}/{pod_name}"
        if "P.urls" in script:
            iss = self.pod_issuer
            return {
                "results": [
                    {
                        "url": u,
                        "status": 200,
                        "issuer": iss or u.split("/.well-known")[0],
                    }
                    for u in p["urls"]
                ]
            }
        if '"probe": "mcp-jwt"' in script:
            self.mcp_jwt_probed = getattr(self, "mcp_jwt_probed", []) + [key]
            return self.mcp_jwt.get(key) or {
                "slug": ns,
                "mcpJwt": {
                    "enabled": True,
                    "expiresAt": "2026-10-30T18:00:00.000Z",
                    "fetchedAt": "2026-10-30T17:10:00.000Z",
                    "lastError": None,
                },
                "proxy": {
                    "server": p["server"],
                    "status": 200,
                    "code": None,
                    "reason": None,
                },
            }
        if key in self.identity_error and "P.targets" not in script:
            return {"provider": self.provider, "setupError": self.identity_error[key]}
        if "P.scopes" in script:
            return {
                "provider": self.provider,
                "via": "node",
                "results": [
                    {
                        "scope": s,
                        "ok": True,
                        "length": 1500,
                        "claims": {
                            "aud": "https://vault.azure.net"
                            if s == "secrets"
                            else "https://storage.azure.com",
                            "appid": "app-1",
                        },
                    }
                    for s in p["scopes"]
                ],
            }
        if "P.targets" in script:
            res = []
            for t in p["targets"]:
                st = next(
                    (v for k, v in self.secret_status.items() if k in t["label"]),
                    200 if t["label"].startswith("own") else 403,
                )
                res.append({"label": t["label"], "status": st})
            self.secret_targets = p["targets"]
            return {"provider": self.provider, "results": res}
        if "append-only overwrite" in script:
            steps = [
                {"step": "get", "ok": True, "detail": "120 bytes"},
                {
                    "step": "append-only overwrite (if-none-match)",
                    "ok": not self.audit_overwrite_accepted,
                    "detail": "ACCEPTED"
                    if self.audit_overwrite_accepted
                    else "refused HTTP 412",
                },
            ]
            if self.provider == "azure":
                steps.append(
                    {
                        "step": "unconditional overwrite (immutability policy)",
                        "ok": True,
                        "detail": "refused HTTP 409 BlobImmutableDueToPolicy",
                    }
                )
            self.audit_url = p["url"]
            return {"provider": self.provider, "via": "node", "steps": steps}
        if "objects.put(P.url" in script:
            self.object_urls = getattr(self, "object_urls", []) + [p["url"]]
            bad = self.object_fail.get(key)
            return {
                "provider": self.provider,
                "via": "node",
                "steps": [
                    {"step": s, "ok": s != bad, "detail": ""}
                    for s in ("put", "stat", "get", "rm", "gone")
                ],
            }
        return {"setupError": "unknown probe"}

    def _job_outcome(self, job):
        name = job["metadata"]["name"]
        kind = name.split("-")[1]
        c = job["spec"]["template"]["spec"]["containers"][0]
        if kind in self.job_outcomes:
            return self.job_outcomes[kind]
        if kind == "backup":
            return True, [
                "[module-backup] dump ready",
                json.dumps(
                    {
                        "object": "gs://b/planka/pre-upgrade-x.sql.gz",
                        "generation": "1",
                        "bytes": 2048,
                        "sha256": self.backup_sha,
                        "tables": 42,
                        "moduleVersion": "1.2.3",
                    }
                ),
            ]
        if kind == "verify":
            env = {e["name"]: e.get("value") for e in c["env"]}
            assert "PGPASSWORD" not in env and "PGHOST" not in env, (
                "verify Job must carry no database env"
            )
            assert c["command"][-1] == "--verify-only"
            return True, [
                "[module-restore] verified",
                json.dumps(
                    {
                        "object": env["RESTORE_OBJECT"],
                        "verified": True,
                        "format": "plain",
                        "entries": 120,
                        "bytes": 2048,
                        "sha256": self.backup_sha,
                    }
                ),
            ]
        if kind == "restore":
            return True, [
                json.dumps(
                    {"restored": True, "scratchDatabase": "planka_conf_x", "tables": 42}
                )
            ]
        return False, ["?"]

    def _job_status(self, job):
        ok, _ = self._job_outcome(job)
        job["status"] = {"succeeded": 1} if ok else {"failed": 1}

    # ---- net interface ----------------------------------------------------------------------------------------
    def request(self, method, url, headers=None, body=None, timeout=30, follow=True):
        self.requests.append((method, url, dict(headers or {}), body))
        u = re.match(r"^(https?)://([^/]+)(/[^?]*)?(?:\?(.*))?$", url)
        scheme, host, path, query = u[1], u[2], u[3] or "/", u[4] or ""
        q = dict(x.split("=", 1) for x in query.split("&") if "=" in x)
        auth = (headers or {}).get("authorization", "")
        if path.startswith("/api/"):
            return self._api(method, path, q, auth, body)
        if path == "/v1/chat/completions":
            if auth != f"Bearer {LLM_KEY}":
                return HttpResponse(401, b'{"error":{"type":"auth_error"}}')
            self.completion_max_tokens = body.get("max_tokens")
            if body["model"] in self.completion_body:
                return HttpResponse(
                    200,
                    self.completion_body[body["model"]],
                    {"Content-Type": "text/event-stream"},
                )
            st = self.completion_status.get(body["model"], 200)
            if st != 200:
                return HttpResponse(
                    st, json.dumps({"error": {"type": "model_error"}}).encode()
                )
            return HttpResponse(
                200,
                json.dumps(
                    {
                        "choices": [{"message": {"content": "pong"}}],
                        "usage": {"total_tokens": 7},
                    }
                ).encode(),
            )
        if path == "/v1/embeddings":
            if auth != f"Bearer {LLM_KEY}":
                return HttpResponse(401, b'{"error":{"type":"auth_error"}}')
            n = body.get("dimensions") if self.embed_dims == 1536 else self.embed_dims
            return HttpResponse(
                200,
                json.dumps(
                    {"data": [{"embedding": [0.1] * (n or self.embed_dims)}]}
                ).encode(),
            )
        if path == "/v1/rerank":
            if auth != f"Bearer {LLM_KEY}":
                return HttpResponse(401, b'{"error":{"type":"auth_error"}}')
            return HttpResponse(
                200,
                json.dumps(
                    {"results": [{"index": 0, "relevance_score": 0.9}]}
                ).encode(),
            )
        if host == KC and "/.well-known/openid-configuration" in path:
            realm = path.split("/realms/")[1].split("/")[0]
            iss = self.issuers.get(realm, f"https://{KC}/realms/{realm}")
            return HttpResponse(
                200,
                json.dumps(
                    {
                        "issuer": iss,
                        "token_endpoint": f"https://{KC}/realms/{realm}/protocol/openid-connect/token",
                    }
                ).encode(),
            )
        if host == KC and path.endswith("/token"):
            return (
                HttpResponse(
                    200, b'{"access_token":"eyJhbGciOi.eyJzdWIiOiJ4In0.sig-value-here"}'
                )
                if self.login_ok
                else HttpResponse(401, b'{"error":"invalid_grant"}')
            )
        if host == f"mcp.{DOMAIN}" and self.mcp_served:
            if path == "/.well-known/oauth-protected-resource":
                return HttpResponse(
                    200,
                    json.dumps(
                        {
                            "resource": f"https://{host}/mcp",
                            "authorization_servers": [f"https://{KC}/realms/hub"],
                            "scopes_supported": [
                                "openid",
                                "profile",
                                "email",
                                "offline_access",
                                "axle-mcp",
                            ],
                        }
                    ).encode(),
                )
            if path == "/mcp" and not auth:
                return HttpResponse(
                    401,
                    b"",
                    {
                        "WWW-Authenticate": f'Bearer resource_metadata="https://{host}/.well-known/oauth-protected-resource"'
                    },
                )
        if scheme == "http" and path == "/":
            st, loc = self.redirects.get(host, (301, f"https://{host}/"))
            return HttpResponse(st, b"", {"Location": loc} if loc else {})
        return HttpResponse(404, b"not found")

    def _api(self, method, path, q, auth, body):
        hub = auth == f"Bearer {HUB_TOKEN}"
        op = auth == f"Bearer {OPERATOR_TOKEN}"
        j = lambda st, d: HttpResponse(st, json.dumps(d).encode())  # noqa: E731
        if path == "/api/conversations" and method == "POST":
            if not op:
                return j(403, {"code": "not_hub_admin"})
            if self.conversation_status != 201:
                return j(self.conversation_status, {"code": "chat_post_failed"})
            slug = body.get("slug") or "hub"
            self.conversations = getattr(self, "conversations", []) + [body]
            self.marker = re.search(r"(CONFORMANCE-OK \S+)", body["message"])[1]
            return j(
                201,
                {
                    "conversationId": f"conv-{slug}",
                    "threadId": f"thread-{slug}",
                    "persona": "main",
                },
            )
        if path == "/api/tenants" and method == "GET" and op:
            st, body = self.operator_probe
            return j(st, body)
        if path == "/api/hub/chat":
            if not op:
                return j(403, {"error": "hub-admin required"})
            tid = body["arguments"]["threadId"]
            posts = [{"message": "brief"}] + (
                [{"message": f"**main**: {self.marker}"}]
                if self.thread_has_reply
                else []
            )
            return j(200, {"provider": "mattermost", "rootId": tid, "posts": posts})
        if not hub:
            return j(401, {"error": "unauthorized"})
        if path == "/api/diagnostics/argocd/applications":
            apps = self.apps_sequence.pop(0) if self.apps_sequence else self.apps
            return j(
                200, {"namespace": "argocd", "count": len(apps), "applications": apps}
            )
        if path == "/api/llm-proxy/health":
            return j(200, self.llm_health)
        if path == "/api/llm-proxy/allowlist":
            return j(200, {"tier": "tenant", "models": self.allowlist})
        if path == "/api/llm-proxy/models":
            return j(200, {"count": len(self.models), "models": self.models})
        if path == "/api/fleet/spend":
            return j(200, self.spend)
        m = re.match(r"^/api/tenants/([a-z0-9-]+)/audit$", path)
        if m and method == "POST":
            self.audit_posts.append(
                (m[1], json.loads(body) if isinstance(body, (str, bytes)) else body)
            )
            uri = (
                f"gs://audit-{m[1]}/audit/2026/10/27/probe.jsonl"
                if self.audit_probe_object
                else None
            )
            return j(
                201,
                {"id": "p1", "event": "conformance.objects-probe", "objectUri": uri},
            )
        if m:
            slug = m[1]
            ev = q.get("event")
            if ev is None and self.audit_empty:
                return j(200, [])
            if ev is None:
                return j(
                    200,
                    [
                        {
                            "id": "e1",
                            "event": "directive.created",
                            "objectUri": f"gs://audit-{slug}/audit/2026/10/23/x.jsonl",
                        }
                    ],
                )
            if ev == "directive.created":
                return j(
                    200,
                    [
                        {
                            "event": ev,
                            "subject": f"dir-{slug}",
                            "data": {"ticket": f"conv-{slug}"},
                        }
                    ],
                )
            if ev == self.directive_event and q.get("q") == f"dir-{slug}":
                reply = (
                    getattr(self, "marker", "")
                    if self.conversation_reply == "marker"
                    else self.conversation_reply
                )
                return j(
                    200,
                    [
                        {
                            "event": ev,
                            "subject": f"dir-{slug}",
                            "data": {
                                "result": {
                                    "reply": reply,
                                    "durationMs": 1800,
                                    "usage": {"cost": 0.001},
                                }
                            },
                        }
                    ],
                )
            return j(200, [])
        return j(404, {"error": f"no route {path}"})

    def tls(self, host, port=443, timeout=15):
        return self.tls_hosts.get(
            host,
            {
                "ok": True,
                "san": [host],
                "notAfter": "2027-01-01T00:00:00+00:00",
                "daysLeft": 70.0,
                "issuer": "Let's Encrypt",
                "version": "TLSv1.3",
            },
        )

    def port_open(self, host, port):
        return True

    def sleep(self, seconds):
        self.clock.t += max(seconds, 0.5)

    # ---- run ----------------------------------------------------------------------------------------------------
    def argv(self, *extra, tenants=(A,), hub_url=True):
        a = [
            "--provider",
            self.provider,
            "--fleet",
            self.fleet_root,
            "--report",
            self.report_dir,
            "--timeout",
            "120",
        ]
        if hub_url:
            a += ["--hub-url", "http://control.test"]
        for t in tenants:
            a += ["--tenant", t]
        if self.provider == "azure":
            a += ["--azure-prefix", self.prefix]
        return a + list(extra)

    def run_main(self, *extra, env=None, tenants=(A,), hub_url=True):
        import io

        from conformance import cli

        e = {"PATH": "/fake/bin", "AXLE_OPERATOR_TOKEN": OPERATOR_TOKEN}
        e.update(env or {})
        buf = io.StringIO()
        rc = cli.main(
            self.argv(*extra, tenants=tenants, hub_url=hub_url),
            runner=self,
            net=self,
            env=e,
            out=buf,
            clock=self.clock,
        )
        self.stdout = buf.getvalue()
        with open(os.path.join(self.report_dir, "report.json"), encoding="utf-8") as fh:
            self.report = json.load(fh)
        return rc

    def check(self, name):
        return next(c for c in self.report["checks"] if c["name"] == name)


def shell_join(argv):
    return " ".join(shlex.quote(x) for x in argv)
