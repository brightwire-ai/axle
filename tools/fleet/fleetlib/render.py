"""Every generated block of an Azure fleet (plan unit A16), from the Terraform outputs, the answers and the pins.

Each builder returns plain data (dicts and lists); new-fleet.py dumps it as YAML between the block markers of the
template file. The map from Terraform outputs to chart values is the one in docs/runbooks/azure-foundation.md and
fleet-template/README.md; a value the generator needs and the outputs lack is an InputError naming the output.
"""

from __future__ import annotations

import re
from urllib.parse import quote

from .inputs import InputError, canonical_sha256

GENERATOR_VERSION = 1
SIGNED_ADOPTION_RELEASE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:+/@-]{0,127}$")

# Upstream charts the template's bootstrap Applications pin (versions.yaml upstream.*). argo-cd is the chart the
# install workflow installs; it must equal charts/axle-argocd-bootstrap/Chart.yaml axle.dev/argocd-chart-version.
UPSTREAM = {
    "argo-cd": {"repo": "https://argoproj.github.io/argo-helm", "version": "10.20.14"},
    "external-secrets": {
        "repo": "https://charts.external-secrets.io",
        "version": "2.10.0",
    },
    "keycloakx": {
        "repo": "https://codecentric.github.io/helm-charts",
        "version": "7.3.2",
    },
    "litellm-helm": {"repo": "ghcr.io/berriai", "version": "1.108.35"},
}
# Public registries of the third-party images the spoke and module charts run in tenant namespaces by default (the
# egress proxy, module upstream images). The admission policy admits them next to the ACR prefix; they are still
# pinned by digest. Import them under <acr>/axle and drop the entry to close the list (PRD D4).
UPSTREAM_IMAGE_PREFIXES = [
    "docker.io/documenso",
    "docker.io/library",
    "docker.io/mattermost",
    "docker.io/nginxinc",
    "docker.io/twentycrm",
    "docker.io/ubuntu",
    "ghcr.io/open-webui",
    "ghcr.io/plankanban",
    "quay.io/oauth2-proxy",
]
# The platform namespace's upstream images: Keycloak and its realm bootstrap hook (alpine/k8s), LiteLLM, the NGINX
# Gateway Fabric data plane. The tenant admission policy never sees them, but the fleet's allowedRegistries is also the
# list conformance release-pins holds every running image to (U17: three platform images "not under allowedRegistries").
UPSTREAM_PLATFORM_IMAGE_PREFIXES = [
    "docker.io/alpine",
    "ghcr.io/berriai",
    "ghcr.io/nginx/nginx-gateway-fabric",
    "quay.io/keycloak",
]
AXLE_CHARTS = ("axle-platform", "axle-argocd-bootstrap", "axle-hub", "axle-spoke")
# The shared edge Gateway (charts/axle-platform edge): HTTPRoute parent and the NGF data-plane pod label.
EDGE_GATEWAY_NAME = "axle-edge"
# Modules a tenant entry may name -> the database it uses (None: no database of its own).
MODULE_DB = {
    "planka": "postgres",
    "twenty": "postgres",
    "rag-api": "postgres",
    "open-webui": "postgres",
    "mattermost": "postgres",
    "documenso": "postgres",
    "akaunting": "mysql",
    "docs": None,
    "site": None,
}
# Hostname of a module: <slug>-<suffix>.<domain> (the GCP fleet's convention).
MODULE_HOST = {
    "planka": "boards",
    "twenty": "crm",
    "open-webui": "chat",
    "mattermost": "threads",
    "akaunting": "books",
    "documenso": "sign",
    "docs": "docs",
    "site": "site",
}
# Tenant realm OIDC clients: every module whose chart has sso.enabled by default (module.yaml sso, mode oauth2-proxy or
# native-oidc) needs its realm client, or the realm bootstrap never writes Secret platform/tenant--<slug>--keycloak-client-
# <module> and the module's OIDC ExternalSecret fails (docs, akaunting, and twenty). Paths are the module.yaml
# sso.redirectPath plus any second callback the application itself uses (Akaunting's Socialite button).
# tests/test_new_fleet.py checks this table against modules/*/module.yaml. site is absent: its sso.enabled defaults false.
TENANT_SSO_CALLBACKS = {
    "planka": ["/oidc-callback"],
    "open-webui": ["/oauth/oidc/callback"],
    "mattermost": ["/signup/openid/complete"],
    "documenso": ["/api/auth/callback/oidc"],
    "docs": ["/oauth2/callback"],
    "akaunting": ["/oauth2/callback", "/auth/keycloak/callback"],
    "twenty": ["/oauth2/callback"],
}
# Platform secrets the hub chart syncs on azure (platformSecrets.secrets). The LiteLLM provider keys of the GCP
# default are left out: Foundry is keyless (the llm-proxy identity). mint-platform-secrets.sh reads this list.
PLATFORM_SECRETS = [
    {
        "name": "keycloak-db",
        "component": "keycloak",
        "data": [{"key": "password", "remoteKey": "DB_PASSWORD"}],
        "literals": {"username": "keycloak"},
    },
    {
        "name": "keycloak-admin",
        "component": "keycloak",
        "data": [{"key": "password", "remoteKey": "ADMIN_PASSWORD"}],
        "literals": {"username": "admin"},
    },
    {
        "name": "llm-proxy-db",
        "component": "llm-proxy",
        "data": [{"key": "password", "remoteKey": "DB_PASSWORD"}],
        "literals": {"username": "litellm"},
    },
    {
        "name": "llm-proxy-keys",
        "component": "llm-proxy",
        "data": [
            {"key": "LITELLM_MASTER_KEY", "remoteKey": "MASTER_KEY"},
            {"key": "LITELLM_SALT_KEY", "remoteKey": "SALT_KEY"},
        ],
        "literals": {},
    },
    {
        "name": "governed-gateway-tenant-tokens",
        "component": "governed-gateway",
        "data": [{"key": "tokens.json", "remoteKey": "TENANT_TOKENS"}],
        "literals": {},
    },
    {
        "name": "governed-gateway-signing-key",
        "component": "governed-gateway",
        "data": [{"key": "signing-key.pem", "remoteKey": "SIGNING_KEY"}],
        "literals": {},
    },
    {
        "name": "control-api-db",
        "component": "control-api",
        "data": [{"key": "password", "remoteKey": "DB_PASSWORD"}],
        "literals": {"username": "control_api"},
    },
    {
        "name": "control-api-hub-token",
        "component": "control-api",
        "data": [{"key": "HUB_TOKEN", "remoteKey": "HUB_TOKEN"}],
        "literals": {},
    },
]


class Ctx:
    """Derived facts every builder shares."""

    def __init__(
        self,
        outputs: dict,
        answers: dict,
        pins: dict,
        release: str,
        template_version: str,
    ):
        self.o, self.a, self.p = outputs, answers, pins
        # Top-level values outside generated blocks, and the current install-block
        # bodies. new-fleet.py fills these so a re-render can keep operator Planka
        # settings and can leave a key out of the block when the fleet owns it.
        self.hub_owned = {}
        self.hub_block = {}
        self.boards_owned = {}
        self.boards_block = {}
        # spokes/<slug>/values.yaml install blocks already on disk, and the slugs
        # whose values file exists. new-fleet.py fills these so a re-render can
        # tell a first generation from an existing spoke. Existence of the file
        # is the test: an empty install block or a file with no markers is still
        # an existing spoke.
        self.spoke_blocks = {}
        self.spoke_files = set()
        # Open Teams defaults are written only when the caller marks the render
        # as creating new spokes. Missing files alone are not that signal:
        # older drift tools render into an empty directory. new_spoke_slugs is
        # None when every missing spoke is new (--new-spokes); a set names the
        # slugs added to an existing fleet (--new-spoke).
        self.new_spokes = False
        self.new_spoke_slugs = None
        self.release = release
        self.template_version = template_version
        o = outputs
        prof = (o.get("profile") or {}).get("name")
        if answers.get("profile") and answers["profile"] != prof:
            raise InputError(
                f"answers profile {answers['profile']} differs from the Terraform profile {prof}"
            )
        self.profile = prof
        self.domain = o["dns_zone_name"]
        h = answers.get("hostnames") or {}
        for role, out in (("auth", "auth_hostname"), ("hub", "hub_hostname")):
            if h.get(role) and h[role] != o[out]:
                raise InputError(
                    f"answers hostnames.{role} {h[role]} differs from the Terraform {out} {o[out]} "
                    "(the Entra redirect URIs were registered with the Terraform value)"
                )
        self.hosts = {
            "auth": o["auth_hostname"],
            "hub": o["hub_hostname"],
            "argocd": h.get("argocd") or f"argocd.{self.domain}",
            "boards": h.get("boards") or f"boards.{self.domain}",
            "pulse": h.get("pulse") or f"hub-pulse.{self.domain}",
            "mcp": h.get("mcp") or f"mcp.{self.domain}",
        }
        self.edge = o["edge_type"]
        self.edge_cidrs = (
            [o["agc_subnet_cidr"]] if self.edge == "agc" else [o["aks_pod_cidr"]]
        )
        self.acr = o["acr_login_server"]
        self.registry = f"{self.acr}/axle/charts"
        g = answers["github"]
        self.org, self.repo = g["org"], g["fleetRepo"]
        self.repo_url = f"https://github.com/{self.org}/{self.repo}.git"
        self.revision = g.get("fleetRevision") or "main"
        self.tenants = answers.get("tenants") or []
        self.slugs = [t["slug"] for t in self.tenants]
        self.customer = answers.get("customer") or None
        self.legacy_tenant_packs = list(answers.get("legacyTenantPacks") or [])
        self.canary = answers.get("canary") or (self.slugs[0] if self.slugs else None)
        self.admin_group = answers["admin"]["group"]
        self.admin_emails = answers["admin"].get("emails") or []
        self.chat = answers["chat"]["provider"]
        self.storage = o["storage_account_name"]
        self.mysql = bool(o.get("mysql_fqdn"))
        self.api_server = [f"{o['aks_api_server_service_ip']}/32"]
        # Private-endpoint subnet (storage, vaults) + Entra ID ranges (workload identity token exchange), plan U17.
        self.azure_api_cidrs = list(o["azure_api_cidrs"] or [])
        if len(self.azure_api_cidrs) < 2:
            raise InputError(
                "output azure_api_cidrs must hold the private-endpoint subnet and the Entra ID ranges "
                "(apply terraform/azure/envs/_template of this release)"
            )
        missing_tenants = [
            s for s in self.slugs if s not in (o.get("tenant_key_vault_uris") or {})
        ]
        if missing_tenants:
            raise InputError(
                "tenant(s) "
                + ", ".join(missing_tenants)
                + " have no Key Vault in the outputs: add them to "
                "the Terraform tenant_slugs, apply, and write fleet-inputs.json again"
            )
        for chart in AXLE_CHARTS:
            if chart not in (pins["axle"].get("charts") or {}):
                raise InputError(f"the release pins carry no chart {chart}")
        self.used = set()  # outputs read, for the report

    # --- lookups that fail with the output to fix ------------------------------------------------------------

    def wib(self, ns: str, ksa: str) -> str:
        key = f"{ns}/{ksa}"
        v = (self.o.get("workload_identity_bindings") or {}).get(key)
        if not v:
            hint = ""
            if ns.startswith("spoke-") and ksa.startswith("module-"):
                hint = f" (add {ksa[len('module-') :]} to the Terraform tenant_module_names)"
            elif ksa.startswith("mcp-"):
                hint = f" (add {ksa[len('mcp-') :]} to the Terraform mcp_servers)"
            raise InputError(f"output workload_identity_bindings has no {key}{hint}")
        return v

    def image(self, name: str, required: bool = True) -> str | None:
        ref = (self.p.get("images") or {}).get(name)
        if not ref and required:
            raise InputError(f"the release pins carry no image {name}")
        return ref

    def chart(self, name: str) -> str:
        return str(self.p["axle"]["charts"][name])

    def module_version(self, name: str) -> str:
        v = (self.p.get("modules") or {}).get(name)
        if v is None:
            raise InputError(f"the release pins carry no module chart module-{name}")
        return str(v)

    def container(self, slug: str, purpose: str) -> str:
        c = ((self.o.get("tenant_container_names") or {}).get(slug) or {}).get(purpose)
        if not c:
            raise InputError(f"output tenant_container_names has no {slug}.{purpose}")
        return f"az://{self.storage}/{c}"

    def hub_container(self, purpose: str) -> str:
        c = (self.o.get("hub_container_names") or {}).get(purpose)
        if not c:
            raise InputError(f"output hub_container_names has no {purpose}")
        return f"az://{self.storage}/{c}"

    def tenant_host(self, t: dict) -> str:
        return t.get("hostname") or f"{t['slug']}.{self.domain}"

    def module_host(self, slug: str, module: str) -> str:
        return f"{slug}-{MODULE_HOST[module]}.{self.domain}"

    def db_network(self, kinds=("postgres", "mysql")) -> dict:
        cidrs, ports = [], []
        if "postgres" in kinds:
            cidrs.append(self.o["postgres_subnet_cidr"])
            ports.append(5432)
        if "mysql" in kinds and self.mysql:
            cidrs.append(self.o["mysql_subnet_cidr"])
            ports.append(3306)
        return {"cidrs": cidrs, "ports": ports}

    def edge_values(self) -> dict:
        e = {"flavor": self.edge}
        if self.edge == "agc":
            e["healthCheckCidrs"] = [self.o["agc_subnet_cidr"]]
        else:
            e["gatewayPodLabels"] = {
                "gateway.networking.k8s.io/gateway-name": "axle-edge"
            }
        return e

    def keycloak_url(self) -> str:
        return f"https://{self.hosts['auth']}"


# AKS's managed disk class (zonal LRS, WaitForFirstConsumer). The charts default to GKE's standard-rwo, which AKS does
# not have, so every PVC stayed Pending (U17: planka-data "storageclass standard-rwo not found").
AZURE_STORAGE_CLASS = "managed-csi"
# Where each module chart takes its storage class (modules/<m>/chart/values.yaml).
MODULE_STORAGE_KEY = {
    "planka": ("storage",),
    "mattermost": ("storage",),
    "open-webui": ("storage",),
    "akaunting": ("akaunting", "storage"),
    "twenty": ("twenty", "storage"),
}


def _set_storage(v: dict, path: tuple) -> None:
    for k in path:
        v = v.setdefault(k, {})
    v["className"] = AZURE_STORAGE_CLASS


def fleet_source(c: Ctx) -> dict:
    return {"repoURL": c.repo_url, "targetRevision": c.revision, "ref": "fleet"}


def chart_source(
    c: Ctx, chart: str, release: str, value_files: list[str], **helm
) -> dict:
    version = (
        c.module_version(chart[len("module-") :])
        if chart.startswith("module-")
        else c.chart(chart)
    )
    return {
        "repoURL": c.registry,
        "chart": chart,
        "targetRevision": version,
        "helm": {"releaseName": release, **helm, "valueFiles": value_files},
    }


def upstream_source(name: str, release: str, value_files: list[str]) -> dict:
    u = UPSTREAM[name]
    return {
        "repoURL": u["repo"],
        "chart": name,
        "targetRevision": u["version"],
        "helm": {"releaseName": release, "valueFiles": value_files},
    }


# ---------------------------------------------------------------------------------------------------- bootstrap


def bootstrap_applications(c: Ctx) -> dict[str, dict[str, object]]:
    v = "$fleet/bootstrap/values/"
    apps = {
        "axle-argocd-bootstrap": [
            chart_source(
                c,
                "axle-argocd-bootstrap",
                "axle-argocd-bootstrap",
                [v + "axle-argocd-bootstrap.yaml"],
            )
        ],
        "axle-platform": [
            chart_source(
                c, "axle-platform", "axle-platform", [v + "axle-platform.yaml"]
            )
        ],
        "external-secrets": [
            upstream_source(
                "external-secrets", "external-secrets", [v + "external-secrets.yaml"]
            )
        ],
        "keycloak": [upstream_source("keycloakx", "keycloak", [v + "keycloak.yaml"])],
        "llm-proxy": [
            upstream_source(
                "litellm-helm",
                "llm-proxy",
                [v + "llm-proxy.yaml", "$fleet/llm/models.yaml"],
            )
        ],
        "hub-agents": [
            chart_source(
                c,
                "axle-spoke",
                "hub-agents",
                ["$fleet/hub/agents-values.yaml", "$fleet/hub/pulse-values.yaml"],
                ignoreMissingValueFiles=True,
            )
        ],
        "hub-boards": [
            chart_source(
                c,
                "module-planka",
                "module-planka",
                [v + "hub-boards.yaml"],
                ignoreMissingValueFiles=True,
                parameters=[
                    {"name": "tenant.slug", "value": "hub"},
                    {"name": "module.enabled", "value": "true"},
                ],
            )
        ],
    }
    return {
        f"bootstrap/{name}.yaml": {"sources": {"sources": srcs + [fleet_source(c)]}}
        for name, srcs in apps.items()
    }


def argocd_bootstrap_values(c: Ctx) -> dict:
    o = c.o
    # Leader election in cert-manager's own namespace: the chart default kube-system is outside the axle-edge
    # AppProject, so the whole cert-manager sync was refused (U17).
    ec = {
        "tenantId": o["tenant_id"],
        "certManager": {
            "clientId": c.wib("cert-manager", "cert-manager"),
            "values": {"global": {"leaderElection": {"namespace": "cert-manager"}}},
        },
    }
    if c.edge == "agc":
        ec["albController"] = {
            "clientId": c.wib("azure-alb-system", "alb-controller-sa")
        }
    else:
        ec["albController"] = {"clientId": ""}
        ec["ngf"] = {"namespace": o["ngf_namespace"]}
    return {
        "cloud": {"provider": "azure"},
        "edge": {"flavor": c.edge},
        "fleet": {"repoURL": c.repo_url, "targetRevision": c.revision},
        "charts": {
            "registry": c.registry,
            "spoke": {"version": c.chart("axle-spoke")},
            "hub": {"version": c.chart("axle-hub")},
        },
        # One AppProject per spoke; equal to roster.yaml.
        "tenants": [
            {"slug": t["slug"], "description": t["displayName"]} for t in c.tenants
        ],
        "registryCredentialRefresher": {
            "azure": {
                "clientId": c.wib("argocd", "argocd-registry-refresher"),
                "tenantId": o["tenant_id"],
                "registry": c.acr,
            }
        },
        "edgeControllers": ec,
        "spokeApplicationSet": {
            "valueFiles": [
                "values.yaml",
                "modules.yaml",
                "pulse-values.yaml",
                "egress-allowlist.yaml",
            ]
        },
        "moduleApplicationSet": {
            "enabled": True,
            "versions": {
                k: str(v) for k, v in sorted((c.p.get("modules") or {}).items())
            },
        },
        "ui": {"exposeViaEdge": True, "hostname": c.hosts["argocd"]},
    }


def argocd_overrides(c: Ctx) -> dict:
    oidc = (
        "name: Keycloak\n"
        f"issuer: https://{c.hosts['auth']}/realms/hub\n"
        "clientID: argocd\n"
        "clientSecret: $oidc.keycloak.clientSecret\n"
        "requestedScopes:\n  - openid\n  - profile\n  - email\n  - groups\n"
        "requestedIDTokenClaims:\n  groups:\n    essential: true\n"
    )
    return {
        "global": {"domain": c.hosts["argocd"]},
        "configs": {
            "cm": {
                # Local admin stays on until the install workflow has copied the Keycloak client secret; set "false"
                # outside this block once an admin has signed in with SSO.
                "url": f"https://{c.hosts['argocd']}",
                "oidc.config": oidc,
            },
            "rbac": {"policy.csv": f"g, {c.admin_group}, role:admin\n"},
        },
    }


def platform_values(c: Ctx) -> dict:
    o = c.o
    edge = {
        "enabled": True,
        "flavor": c.edge,
        "domain": c.domain,
        "tenantSlugs": c.slugs,
        "certManager": {
            "acme": {"email": c.a["acme"]["email"]},
            "azureDNS": {
                "subscriptionId": o["subscription_id"],
                "resourceGroupName": o["resource_group_names"]["network"],
                "managedIdentityClientId": c.wib("cert-manager", "cert-manager"),
            },
        },
        "splitHorizon": {
            "hosts": [
                {
                    "name": c.hosts["auth"],
                    "target": "keycloak-http.platform.svc.cluster.local",
                },
                *(
                    [
                        {
                            "name": host,
                            "target": f"{EDGE_GATEWAY_NAME}-nginx.platform.svc.cluster.local",
                        }
                        for host in [
                            c.hosts["pulse"],
                            *(f"{t['slug']}-pulse.{c.domain}" for t in c.tenants),
                        ]
                    ]
                    if c.edge == "ngf"
                    else []
                ),
            ]
        },
    }
    if c.a["acme"].get("cloudflare"):
        edge["certManager"]["cloudflare"] = {
            "enabled": True,
            "dnsZones": c.a["acme"]["cloudflare"]["dnsZones"],
            "apiTokenSecretRef": {
                "name": "cert-manager-cloudflare",
                "key": "api-token",
            },
        }
    if c.a["acme"].get("siteCustomDomains"):
        edge["siteCustomDomains"] = c.a["acme"]["siteCustomDomains"]
    if c.edge == "agc":
        edge["agc"] = {"albId": o["agc_id"], "frontendName": o["agc_frontend_name"]}
        edge["healthCheckCidrs"] = [o["agc_subnet_cidr"]]
    else:
        edge["ngf"] = {
            "serviceAnnotations": o["ngf_service_annotations"],
            "controlPlaneNamespace": o["ngf_namespace"],
        }
    extra = [
        {"cidr": o["postgres_subnet_cidr"], "ports": [5432]},
        # Storage and the vaults resolve to the private-endpoint subnet (tenant_azure_api_access), which the
        # platform namespace's internet rule excludes as a private range (U17: the Control API's audit objects
        # and vault writes failed with "fetch failed" once the endpoints existed).
        {"cidr": c.azure_api_cidrs[0], "ports": [443]},
    ]
    if c.mysql:
        extra.append({"cidr": o["mysql_subnet_cidr"], "ports": [3306]})
    return {
        "cloud": {"provider": "azure"},
        "admission": {
            "imageDigest": {
                "allowedRegistries": [f"{c.acr}/axle"]
                + UPSTREAM_IMAGE_PREFIXES
                + UPSTREAM_PLATFORM_IMAGE_PREFIXES
            }
        },
        "platformNetwork": {"egress": {"extraCidrs": extra}},
        "edge": edge,
    }


def external_secrets_values(c: Ctx) -> dict:
    return {
        "serviceAccount": {
            "automount": True,
            # Workload identity of the platform ClusterSecretStore (axle-hub platformSecrets).
            "annotations": {
                "azure.workload.identity/client-id": c.wib(
                    "external-secrets", "external-secrets"
                ),
                "azure.workload.identity/tenant-id": c.o["tenant_id"],
            },
        },
        "podLabels": {"azure.workload.identity/use": "true"},
    }


def keycloak_values(c: Ctx) -> dict:
    env = (
        f"- name: KC_HOSTNAME\n  value: https://{c.hosts['auth']}\n"
        "# pgJDBC: verify the Flexible Server certificate and its name against the Terraform CA bundle.\n"
        '- name: KC_DB_URL_PROPERTIES\n  value: "?sslmode=verify-full&sslrootcert=/etc/axle/db-ca/ca.crt"\n'
        f"- name: KC_PROXY_TRUSTED_ADDRESSES\n  value: {','.join(c.edge_cidrs)}\n"
        "- name: KC_HTTPS_CERTIFICATE_FILE\n  value: /etc/axle/tls/tls.crt\n"
        "- name: KC_HTTPS_CERTIFICATE_KEY_FILE\n  value: /etc/axle/tls/tls.key\n"
        "- name: KC_HTTPS_CERTIFICATES_RELOAD_PERIOD\n  value: 1h\n"
        "- name: KC_HTTP_MANAGEMENT_SCHEME\n  value: http\n"
        "- name: KC_BOOTSTRAP_ADMIN_USERNAME\n  valueFrom:\n    secretKeyRef:\n      name: keycloak-admin\n      key: username\n"
        "- name: KC_BOOTSTRAP_ADMIN_PASSWORD\n  valueFrom:\n    secretKeyRef:\n      name: keycloak-admin\n      key: password\n"
    )
    return {
        "database": {
            "vendor": "postgres",
            "hostname": c.o["postgres_fqdn"],
            "port": 5432,
            "database": "keycloak",
            "username": "keycloak",
            "existingSecret": "keycloak-db",
            "existingSecretKey": "password",
        },
        "extraEnv": env,
        "httpRoute": {
            "enabled": True,
            "servicePort": 80,
            "parentRefs": [
                {
                    "group": "gateway.networking.k8s.io",
                    "kind": "Gateway",
                    "name": EDGE_GATEWAY_NAME,
                    "namespace": "platform",
                    "sectionName": "https",
                }
            ],
            "hostnames": [c.hosts["auth"]],
            "rules": [{"matches": [{"path": {"type": "PathPrefix", "value": "/"}}]}],
        },
    }


def llm_proxy_values(c: Ctx) -> dict:
    return {
        "db": {
            "useExisting": True,
            "deployStandalone": False,
            "endpoint": c.o["postgres_fqdn"],
            "database": "litellm",
            "url": "postgresql://$(DATABASE_USERNAME):$(DATABASE_PASSWORD)@$(DATABASE_HOST):5432/$(DATABASE_NAME)?sslmode=require",
            "secret": {
                "name": "llm-proxy-db",
                "usernameKey": "username",
                "passwordKey": "password",
            },
        },
    }


# ---------------------------------------------------------------------------------------------------- models
# The LiteLLM catalog on Foundry (plan unit A10). Inputs: Terraform foundry_deployments (name -> model, version,
# format, sku, capacity, auth), foundry_roles (role alias -> deployment name), the two endpoints and
# foundry_api_key_secret_name. Every role alias the packs and charts call resolves to an Azure deployment; nothing in
# the catalog names a non-Azure provider. A Terraform root older than A10 (foundry_deployment_names only) still
# renders, with the roles taken from the answers' llm.default / llm.embedding.

# Azure OpenAI data-plane version for azure/ entries: the first GA-track version with GPT-5.x reasoning_effort and
# `store` (LiteLLM forwards it as api-version). Change it here, not per fleet.
AZURE_API_VERSION = "2025-04-01-preview"
# Token scope of azure_ai/ (Claude, Cohere) with Entra: the Foundry models endpoint, not cognitiveservices.
AZURE_AI_SCOPE = "https://ai.azure.com/.default"
FOUNDRY_KEY_ENV = "FOUNDRY_API_KEY"

# Role alias -> request parameters and the model-matrix role tag (docs/plan/model-matrix-plan.md). Effort applies to
# GPT-5.x/6 reasoning models only; a role moved onto Claude keeps the tag and drops the effort.
ROLES = {
    "default": {"effort": "medium"},
    "coder": {"effort": "medium"},
    "vision": {"effort": "low"},
    "oss-max": {"effort": "medium"},
    "planner": {"effort": "high"},
    "reviewer": {"effort": "high"},
    "judge": {"effort": "medium"},
    "leaf": {"effort": "low"},
    "compactor": {"effort": "low"},
    "embed": {},
    "rerank": {},
    "transcribe": {},
    "tts": {},
    "image": {},
}
# Chat roles every catalog serves: a role Terraform did not map falls back to the `default` deployment, so packs and
# chart defaults never call an alias the proxy lacks.
CHAT_ROLES = (
    "default",
    "coder",
    "vision",
    "oss-max",
    "planner",
    "reviewer",
    "judge",
    "leaf",
    "compactor",
)
# Fallback rungs per alias: only to a different deployment (a rung on the same deployment shares its quota). "@fallback"
# is the deployment Terraform names as role `fallback` (profile: gpt-5.6-terra; bootstrap: gpt-4.1), served under its
# own deployment name on its own quota pool; `fallback` itself is a hint, never an alias.
FALLBACKS = {
    "default": ["@fallback", "leaf"],
    "coder": ["@fallback", "leaf"],
    "oss-max": ["@fallback", "leaf"],
    "vision": ["@fallback"],
    "planner": ["@fallback", "default"],
    "reviewer": ["@fallback", "default"],
    "judge": ["@fallback", "default"],
    "gemini-2.5-pro": ["@fallback", "default"],
}
# Names the released packs and chart defaults still call (hub and spoke-base review lanes: litellm/gemini-2.5-pro;
# axle-spoke compaction default: litellm/gemini-2.5-flash). Served by the role's Azure deployment so packs do not
# change; tagged bw_compat_for. Remove an entry once no pin names it.
COMPAT = {"gemini-2.5-pro": "reviewer", "gemini-2.5-flash": "compactor"}
# Price class per model (the matrix's L / A / B bands) and Azure list prices, USD per token: Global Standard list
# price x 1.1 for Data Zone (Microsoft quotes Data Zone on request; azure.microsoft.com, read 2026-10-26). Review them
# against the customer's price sheet; LiteLLM spend and budgets use them.
MODELS = {
    "gpt-6-sol": {
        "class": "A",
        "in": 2.2e-06,
        "cached": 1.1e-07,
        "out": 1.1e-05,
        "ctx": 922000,
        "max_out": 128000,
    },
    "gpt-5.6-sol": {
        "class": "B",
        "in": 5.5e-06,
        "cached": 5.5e-07,
        "out": 3.3e-05,
        "ctx": 922000,
        "max_out": 128000,
    },
    "gpt-5.6-terra": {
        "class": "A",
        "in": 2.2e-06,
        "cached": 2.2e-07,
        "out": 1.32e-05,
        "ctx": 922000,
        "max_out": 128000,
    },
    "gpt-5.6-luna": {
        "class": "L",
        "in": 2.2e-07,
        "cached": 2.2e-08,
        "out": 1.32e-06,
        "ctx": 922000,
        "max_out": 128000,
    },
    "gpt-4.1": {
        "class": "A",
        "in": 2.2e-06,
        "cached": 5.5e-07,
        "out": 8.8e-06,
        "ctx": 1047576,
        "max_out": 32768,
    },
    "gpt-4.1-mini": {
        "class": "L",
        "in": 4.4e-07,
        "cached": 1.1e-07,
        "out": 1.76e-06,
        "ctx": 1047576,
        "max_out": 32768,
    },
    # Context window: aggregators disagree (272K-1.05M); the smallest is declared until U17 reads the real limit.
    "gpt-5.4-mini": {
        "class": "L",
        "in": 8.25e-07,
        "cached": 8.25e-08,
        "out": 4.95e-06,
        "ctx": 272000,
        "max_out": 128000,
    },
    "claude-opus-5": {"class": "B", "in": 5.0e-06, "cached": 5.0e-07, "out": 2.5e-05},
    "text-embedding-3-large": {"in": 1.43e-07},
    "gpt-4o-transcribe": {"per_second": 0.0001},
}
ROUTER_TIERS = {
    "SIMPLE": "leaf",
    "MEDIUM": "default",
    "COMPLEX": "planner",
    "REASONING": "planner",
}


def _mode(dep: dict) -> str:
    name = str(dep.get("model_name") or "").lower()
    if dep.get("model_format") == "Cohere" or "rerank" in name:
        return "rerank"
    if "embed" in name:
        return "embedding"
    if "transcribe" in name or "whisper" in name:
        return "audio_transcription"
    if name.startswith("tts"):
        return "audio_speech"
    if "image" in name:
        return "image_generation"
    return "chat"


def foundry_inputs(c: Ctx) -> tuple[dict, dict]:
    """(deployments: name -> facts, roles: alias -> deployment name) from the outputs, or the pre-A10 names + answers."""
    o = c.o
    names = o.get("foundry_deployment_names") or {}
    deps = o.get("foundry_deployments")
    if (
        deps is None
    ):  # Terraform root before A10: format OpenAI, model = deployment name
        deps = {
            n: {"model_name": n, "model_format": "OpenAI", "auth": "entra"}
            for n in names.values()
        }
    deps = {n: dict(d) for n, d in deps.items()}
    roles = dict(o.get("foundry_roles") or {})
    llm = c.a.get("llm") or {}
    for key, role, what in (
        (llm.get("default"), "default", "llm.default"),
        (llm.get("embedding"), "embed", "llm.embedding"),
    ):
        if key is None:
            continue
        target = names.get(key, key)
        if target not in deps:
            raise InputError(
                f"answers {what} {key} is not a Foundry deployment ({', '.join(sorted(deps)) or 'none'})"
            )
        roles[role] = target
    if (
        deps and not roles
    ):  # pre-A10 root without answers: first chat deployment, first embedder
        chat = [n for n, d in deps.items() if _mode(d) == "chat"]
        emb = [n for n, d in deps.items() if _mode(d) == "embedding"]
        if chat:
            roles["default"] = chat[0]
        if emb:
            roles["embed"] = emb[0]
    missing = sorted(f"{r} -> {n}" for r, n in roles.items() if n not in deps)
    if missing:
        raise InputError(
            "output foundry_roles names deployments that foundry_deployments lacks: "
            + ", ".join(missing)
        )
    if (
        "default" in roles
    ):  # a short map (an explicit foundry_deployments, a pre-A10 root): the rest ride on default
        for r in CHAT_ROLES:
            roles.setdefault(r, roles["default"])
    return deps, roles


def _entry(
    c: Ctx,
    name: str,
    dep_name: str,
    dep: dict,
    role: str | None = None,
    info: dict | None = None,
) -> dict:
    o = c.o
    fmt, mode = dep.get("model_format") or "OpenAI", _mode(dep)
    if fmt == "OpenAI":
        params = {
            "model": f"azure/{dep_name}",
            "api_base": o["foundry_openai_endpoint"],
            "api_version": AZURE_API_VERSION,
        }
    else:
        base = o.get("foundry_services_endpoint")
        if not base:
            raise InputError(
                f"deployment {dep_name} ({fmt}) needs output foundry_services_endpoint (Terraform of this release)"
            )
        path = "providers/cohere/v2/rerank" if fmt == "Cohere" else "anthropic"
        params = {
            "model": f"azure_ai/{dep_name}",
            "api_base": base.rstrip("/") + "/" + path,
        }
    if dep.get("auth") == "key":
        params["api_key"] = f"os.environ/{FOUNDRY_KEY_ENV}"
    elif fmt != "OpenAI":
        params["azure_scope"] = AZURE_AI_SCOPE
    model = str(dep.get("model_name") or dep_name)
    if mode == "chat":
        if fmt == "OpenAI":
            params["store"] = (
                False  # no stored completions in the customer's resource (PRD F9)
            )
        effort = (ROLES.get(role or "") or {}).get("effort")
        if effort and fmt == "OpenAI" and re.match(r"gpt-(5|6)", model):
            params["reasoning_effort"] = effort
    facts = MODELS.get(model, {})
    mi = {"mode": mode}
    if "in" in facts:
        mi["input_cost_per_token"] = facts["in"]
    if "out" in facts:
        mi["output_cost_per_token"] = facts["out"]
    if "cached" in facts:
        mi["cache_read_input_token_cost"] = facts["cached"]
    if "per_second" in facts:
        mi["input_cost_per_second"] = facts["per_second"]
    if "ctx" in facts:
        mi.update(
            {
                "max_input_tokens": facts["ctx"],
                "max_output_tokens": facts["max_out"],
                "max_tokens": facts["max_out"],
            }
        )
    if role:
        mi["bw_role"] = role
    if facts.get("class"):
        mi["bw_class"] = facts["class"]
    mi["bw_deployment"] = dep_name
    mi.update(info or {})
    return {"model_name": name, "litellm_params": params, "model_info": mi}


def catalog(c: Ctx) -> tuple[list[dict], list[dict]]:
    """(model_list, fallbacks) of llm/models.yaml."""
    deps, roles = foundry_inputs(c)
    out: list[dict] = []
    names: set[str] = set()

    def add(e):
        if e["model_name"] not in names:
            names.add(e["model_name"])
            out.append(e)

    for r in [r for r in ROLES if r in roles] + sorted(
        r for r in roles if r not in ROLES and r != "fallback"
    ):
        add(_entry(c, r, roles[r], deps[roles[r]], role=r))
    if "embed" in roles and roles["embed"] != "text-embedding-3-large":
        # rag-api and the gateway memory index call the model by its name (embedding.model, memory.search.model).
        add(
            _entry(
                c,
                "text-embedding-3-large",
                roles["embed"],
                deps[roles["embed"]],
                role="embed",
            )
        )
    for compat, role in COMPAT.items():
        if role in roles:
            add(
                _entry(
                    c,
                    compat,
                    roles[role],
                    deps[roles[role]],
                    role=role,
                    info={"bw_compat_for": role},
                )
            )
    for n, d in sorted(
        deps.items()
    ):  # every deployment under its own name too (explicit picks, fallback rungs)
        add(_entry(c, n, n, d))
    if all(t in names for t in set(ROUTER_TIERS.values())):
        add(
            {
                "model_name": "auto",
                "litellm_params": {
                    "model": "auto_router/complexity_router",
                    "complexity_router_default_model": "default",
                    "complexity_router_config": {
                        "tiers": dict(ROUTER_TIERS),
                        "classifier_type": "heuristic",
                        "classification_mode": "user_turn",
                        "classifier_context_window_size": 3,
                        "session_affinity": True,
                        "session_affinity_ttl_seconds": 3600,
                        "enable_context_window_escalation": True,
                        "max_tokens_from_tier_model": False,
                    },
                },
                "model_info": {"mode": "chat", "bw_role": "auto", "bw_tier": "router"},
            }
        )
    by = {e["model_name"]: e for e in out}

    def dep_of(n):
        return (by[n]["model_info"] or {}).get("bw_deployment")

    spare = roles.get("fallback") or (
        "gpt-5.6-terra" if "gpt-5.6-terra" in deps else None
    )
    fallbacks = []
    for alias, rungs in FALLBACKS.items():
        if alias not in by:
            continue
        seen = {dep_of(alias)}
        chain = []
        for r in [spare if x == "@fallback" else x for x in rungs]:
            if r in by and dep_of(r) not in seen:
                chain.append(r)
                seen.add(dep_of(r))
        if chain:
            fallbacks.append({alias: chain})
    return out, fallbacks


def models_values(c: Ctx) -> dict:
    out, fallbacks = catalog(c)
    if (
        not out and c.profile != "ci-ephemeral"
    ):  # the install test runs without models (plan unit A16 part c)
        raise InputError(
            "output foundry_deployment_names is empty: the LiteLLM catalog needs at least one Foundry deployment"
        )
    if out and "default" not in {e["model_name"] for e in out}:
        raise InputError(
            "the Foundry catalog has no `default` role (Terraform foundry_roles / foundry_role_overrides)"
        )
    values = {"proxy_config": {"model_list": out}}
    if fallbacks:
        values["proxy_config"]["router_settings"] = {"fallbacks": fallbacks}
    return values


def model_allowlist(c: Ctx) -> dict:
    out, _ = catalog(c)
    return {"models": {"default": [e["model_name"] for e in out]}}


def role_served(c: Ctx, role: str) -> bool:
    _, roles = foundry_inputs(c)
    return role in roles


def platform_secrets(c: Ctx) -> list[dict]:
    """PLATFORM_SECRETS, plus the Foundry key in llm-proxy-keys when a deployment uses the Key Vault fallback."""
    out = [dict(s, data=list(s["data"])) for s in PLATFORM_SECRETS]
    if c.o.get("foundry_api_key_secret_name"):
        for s in out:
            if s["name"] == "llm-proxy-keys":
                s["data"].append({"key": FOUNDRY_KEY_ENV, "remoteKey": FOUNDRY_KEY_ENV})
    return out


def external_site_tls_credential(c: Ctx) -> dict | None:
    """Root owns the cert-manager credential; axle-hub's AppProject cannot write that namespace."""
    if not c.a["acme"].get("cloudflare"):
        return None
    return {
        "apiVersion": "external-secrets.io/v1",
        "kind": "ExternalSecret",
        "metadata": {
            "name": "cert-manager-cloudflare",
            "namespace": "cert-manager",
            "annotations": {"argocd.argoproj.io/sync-wave": "-2"},
        },
        "spec": {
            "refreshInterval": "1h",
            "secretStoreRef": {"kind": "ClusterSecretStore", "name": "axle-platform"},
            "target": {
                "name": "cert-manager-cloudflare",
                "creationPolicy": "Owner",
                "deletionPolicy": "Retain",
            },
            "data": [
                {
                    "secretKey": "api-token",
                    "remoteRef": {
                        "key": "platform--cert-manager--CLOUDFLARE-API-TOKEN"
                    },
                }
            ],
        },
    }


def gateway_models(c: Ctx) -> dict:
    """axle-spoke gateway values on Azure: the model menu, memory index and compaction on catalog aliases."""
    deps, roles = foundry_inputs(c)
    if not roles:
        return {}
    menu = []
    for mid, label, role in (
        ("default", "Default (Azure)", "default"),
        ("leaf", "Leaf (Azure, fast)", "leaf"),
        ("planner", "Planner (Azure)", "planner"),
        ("reviewer", "Reviewer (Azure)", "reviewer"),
        ("gemini-2.5-pro", "Review lane (Azure reviewer deployment)", "reviewer"),
        ("compactor", "Compactor (Azure)", "compactor"),
        ("gemini-2.5-flash", "Compaction (Azure compactor deployment)", "compactor"),
        ("auto", "Auto (routed within Azure)", None),
    ):
        if role is not None and role not in roles:
            continue
        if role is None and not all(t in roles for t in set(ROUTER_TIERS.values())):
            continue
        dep = roles.get(role or "default")
        facts = MODELS.get(str((deps.get(dep) or {}).get("model_name") or dep), {})
        menu.append(
            {
                "id": mid,
                "name": label,
                "reasoning": True,
                "contextWindow": facts.get("ctx", 200000),
                "maxTokens": facts.get("max_out", 64000),
            }
        )
    g = {"models": {"catalog": menu}}
    if "embed" in roles:
        g["memory"] = {"search": {"model": "text-embedding-3-large"}}
    return g


def profile_compaction(c: Ctx) -> dict:
    _, roles = foundry_inputs(c)
    if "compactor" not in roles:
        return {}
    return {
        p: {"runtime": {"compactionModel": "litellm/compactor"}}
        for p in ("lite", "standard", "regulated")
    }


def _owned(owned: dict, key: str) -> bool:
    return isinstance(owned, dict) and key in owned


def _block_value(block: dict, key: str):
    if not isinstance(block, dict) or key not in block:
        return None
    return block[key]


def hub_human_admins(c: Ctx) -> dict | None:
    """Hub-boards humanAdmins for the install block, or None when the fleet owns the key.

    enabled and humans come from the install answers. Any other field already on the
    key inside the block (apiKeys, createMissing, and the rest) is kept. A key set
    outside the block is left there so a re-render does not write a second copy.
    """
    if _owned(c.boards_owned, "humanAdmins"):
        return None
    value = {
        "enabled": bool(c.admin_emails),
        "humans": [{"email": e} for e in c.admin_emails],
    }
    previous = _block_value(c.boards_block, "humanAdmins")
    if isinstance(previous, dict):
        for key, item in previous.items():
            if key not in ("enabled", "humans"):
                value[key] = item
    return value


def hub_board_projects(c: Ctx):
    """Hub-boards projects already inside the install block, or None.

    The generator does not invent projects. A list or mapping the fleet put inside
    the block is kept. A projects key outside the block stays outside.
    """
    if _owned(c.boards_owned, "projects"):
        return None
    previous = _block_value(c.boards_block, "projects")
    if previous in (None, {}, []):
        return None
    return previous


def _preserve_publish_runner_values(
    c: Ctx, azure_values: dict, platform_secrets_values: dict
) -> None:
    """Keep operator-configured publishRunner settings inside hub/values.yaml's install block.

    Preserves a non-empty `cloud.azure.publishRunner`, appends extra namespaces from
    `platformSecrets.extraNamespaces` (such as `arc-systems` / `arc-runners`) without
    duplicates, and appends extra `platformSecrets.secrets` entries whose `name` is not
    generated by the template. Fresh fleets without these keys are untouched.
    """
    prev_cloud = _block_value(c.hub_block, "cloud")
    if isinstance(prev_cloud, dict):
        prev_azure = prev_cloud.get("azure")
        if isinstance(prev_azure, dict):
            runner = prev_azure.get("publishRunner")
            if isinstance(runner, str) and runner.strip():
                azure_values["publishRunner"] = runner.strip()

    prev_ps = _block_value(c.hub_block, "platformSecrets")
    if isinstance(prev_ps, dict):
        prev_extra = prev_ps.get("extraNamespaces")
        if isinstance(prev_extra, list):
            extra = list(platform_secrets_values["extraNamespaces"])
            for ns in prev_extra:
                if isinstance(ns, str):
                    clean = ns.strip()
                    if clean and clean not in extra:
                        extra.append(clean)
            platform_secrets_values["extraNamespaces"] = extra

        prev_secrets = prev_ps.get("secrets")
        if isinstance(prev_secrets, list):
            secrets = list(platform_secrets_values["secrets"])
            seen_names = {
                s["name"]
                for s in secrets
                if isinstance(s, dict) and isinstance(s.get("name"), str)
            }
            for entry in prev_secrets:
                if not isinstance(entry, dict):
                    continue
                name = entry.get("name")
                if isinstance(name, str) and name and name not in seen_names:
                    secrets.append(entry)
                    seen_names.add(name)
            platform_secrets_values["secrets"] = secrets


def hub_planka_values(c: Ctx) -> dict | None:
    """Hub hubPlanka for the install block, or None when the fleet owns the key.

    A new fleet gets enabled true. A mapping already inside the block is kept, so
    admin bindings and write switches survive a re-render, and an enabled value the
    fleet set is not forced back to true. A key outside the block is not copied in.
    """
    if _owned(c.hub_owned, "hubPlanka"):
        return None
    previous = _block_value(c.hub_block, "hubPlanka")
    if isinstance(previous, dict):
        value = {"enabled": True}
        value.update(previous)
        return value
    return {"enabled": True}


def hub_boards_values(c: Ctx) -> dict:
    o = c.o
    v = {
        "profile": "standard",
        "cloud": {"provider": "azure"},
        "edge": c.edge_values(),
        # Namespace `hub` (no prefix). The module KSA (server, backup/restore hooks) is identity hub-boards (hub backups
        # container only); the hooks that mint int--planka--hub--* keys run as hub-boards-secrets, the only writer of the
        # platform vault among them (plan unit A1c).
        "tenant": {
            "slug": "hub",
            "profile": "standard",
            "namespacePrefix": "",
            "hostname": c.hosts["hub"],
            "azure": {"clientId": c.wib("hub", "module-planka")},
        },
        # The identities hook mints the persona keys mcp-planka uses for tenant hub (int--planka--hub--*): one per hub
        # seat (hub_seats; the hook appends coding-agent).
        "identities": {
            "enabled": "hub" in mcp_servers(c).get("planka", []),
            "personas": hub_seats(c),
            "serviceAccount": {
                "name": "hub-boards-secrets",
                "azureClientId": c.wib("hub", "hub-boards-secrets"),
            },
        },
        # Secrets platform--hub-boards--PLANKA_* through the platform ClusterSecretStore (axle-hub platformSecrets).
        "secrets": {
            "storeKind": "ClusterSecretStore",
            "storeName": "axle-platform",
            "namePrefix": "platform--hub-boards--",
            "hubHandoff": {"enabled": False},
            "azure": {
                "vaultUrl": o["platform_key_vault_uri"],
                "tenantId": o["tenant_id"],
            },
        },
        "platform": {"namespace": "platform", "keycloak": {"url": c.keycloak_url()}},
        "storage": {"className": AZURE_STORAGE_CLASS},
        "module": {"hostname": c.hosts["boards"]},
        "database": {"host": o["postgres_fqdn"], "sslCa": o["postgres_ca_bundle"]},
        "network": {
            "database": c.db_network(("postgres",)),
            "azureApis": {"cidrs": c.azure_api_cidrs},
        },
        "sidecar": {"backupBucket": c.hub_container("backups")},
        # keycloak-client-planka is written into `hub` by the realm bootstrap (hub values hubRealm.clients).
        "sso": {
            "enabled": True,
            "realm": "hub",
            "handoffSecretName": "keycloak-client-planka",
            "ignoreRoles": False,
            "adminRoles": c.admin_group,
        },
    }
    admins = hub_human_admins(c)
    if admins is not None:
        v["humanAdmins"] = admins
    projects = hub_board_projects(c)
    if projects is not None:
        v["projects"] = projects
    # The backup and restore hooks run module-tools; the chart's registry host is a placeholder (U17: the hub-boards
    # pre-upgrade backup sat in ImagePullBackOff on registry.example.com/axle/module-tools@sha256:000...).
    tools = c.image("module-tools", required=False)
    if tools:
        v["tools"] = {"image": tools}
    return v


# ---------------------------------------------------------------------------------------------------- hub


def tenant_realm(c: Ctx, t: dict) -> dict:
    slug = t["slug"]
    pulse = f"https://{slug}-pulse.{c.domain}"
    clients = [
        {
            "clientId": "pulse",
            "audiences": ["control-api"],
            "redirectUris": [f"{pulse}/*"],
            "webOrigins": [pulse],
        },
        {"clientId": "control-api"},
    ]
    # Module clients (TENANT_SSO_CALLBACKS): the realm bootstrap hands each client secret off as Secret
    # platform/tenant--<slug>--keycloak-client-<module>; without the client the hand-off Secret never exists.
    for m, paths in TENANT_SSO_CALLBACKS.items():
        if m in (t.get("modules") or []):
            host = f"https://{c.module_host(slug, m)}"
            clients.append(
                {
                    "clientId": m,
                    "redirectUris": [host + p for p in paths],
                    "webOrigins": [host],
                }
            )
    realm = {"slug": slug, "displayName": t["displayName"], "clients": clients}
    if c.admin_emails:
        realm["groupMembers"] = {
            "pulse-admins": c.admin_emails,
            "spoke-admins": c.admin_emails,
        }
    if f"{slug}/broker" in (c.o.get("entra_application_client_ids") or {}):
        realm["identityProviders"] = [
            {
                "alias": "microsoft",
                "providerId": "microsoft",
                "tenantId": c.o["tenant_id"],
                "dedicatedApp": True,
            }
        ]
    return realm


def hub_clients(c: Ctx) -> list[dict]:
    argocd, boards, pulse = (
        f"https://{c.hosts[k]}" for k in ("argocd", "boards", "pulse")
    )
    return [
        {
            "clientId": "argocd",
            "secretName": "keycloak-client-argocd",
            "redirectUris": [f"{argocd}/auth/callback"],
            "webOrigins": [argocd],
        },
        {
            "clientId": "pulse",
            "secretName": "keycloak-client-pulse",
            "audiences": ["control-api"],
            "redirectUris": [f"{pulse}/*"],
            "webOrigins": [pulse],
        },
        {
            "clientId": "planka",
            "secretName": "keycloak-client-planka",
            "namespace": "hub",
            "redirectUris": [f"{boards}/oidc-callback"],
            "webOrigins": [boards],
        },
        {
            "clientId": "control-api",
            "secretName": "keycloak-client-control-api",
            "redirectUris": [],
            "webOrigins": [],
        },
        # The Axle MCP's token-exchange client (docs/runbooks/axle-mcp-oauth.md): a hub admin's token from the realm
        # is exchanged for one whose audience is control-api. Same entry as the GKE hub's.
        {
            "clientId": "mcp-axle",
            "secretName": "keycloak-client-mcp-axle",
            "serviceAccount": True,
            "tokenExchange": True,
            "audiences": ["control-api"],
            "redirectUris": [],
        },
    ]


# Persona ids the spoke and hub packs run by default: the governed gateway lets these through as X-Axle-Persona and the
# Planka identities hook mints their keys (coding-agent is appended there). A pack with more personas lists them in
# the fleet (adopt the block) until the release pins carry the pack roster.
DEFAULT_PERSONAS = ["main", "coding-agent"]
# Per-server env the hub chart needs on every install (charts/axle-hub mcp.servers.<name>.env). Planka: a tenant's
# boards live in spoke-<slug>; the hub's own boards (hub-boards) live in namespace hub.
MCP_SERVER_ENV = {
    "planka": {
        "PLANKA_URL_TEMPLATE": "http://planka.spoke-{slug}.svc.cluster.local:1337/api",
        "PLANKA__HUB__URL": "http://planka.hub.svc.cluster.local:1337/api",
        "MCP_PLANKA_ALLOW_WRITES": "true",
    },
}


def mcp_servers(c: Ctx) -> dict[str, list[str]]:
    """Platform MCP servers (Terraform mcp_servers, seen as their workload identities) -> tenants served: the hub
    itself plus every tenant Terraform grants the server's vault read to (mcp_server_tenants), so the fleet and the
    grants cannot disagree (U17: no server was served and the governed gateway denied every tenant)."""
    owned = (
        (c.hub_owned.get("mcp") or {}).get("servers")
        if isinstance(c.hub_owned.get("mcp"), dict)
        else None
    )
    if owned is not None:
        # The fleet owns mcp (outside the generated block, as before U17): its enabled servers and tenants decide.
        return {
            n: list(s.get("tenants") or [])
            for n, s in sorted(owned.items())
            if isinstance(s, dict) and s.get("enabled")
        }
    names = sorted(
        k.split("/", 1)[1][len("mcp-") :]
        for k in (c.o.get("workload_identity_bindings") or {})
        if k.startswith("platform/mcp-")
    )
    granted = c.o.get("mcp_server_tenants") or {}
    return {
        n: ["hub"] + sorted(t for t in granted.get(n) or [] if t in c.slugs)
        for n in names
    }


# The hub gateway's pack (PRD D9 as amended): a customer hub runs agent-packs
# `hub-customer`, three role seats (main = Hub Ops, engineering, reviewer) with no persona names. The generator takes
# it when the release pins carry it and falls back to `hub` (the seven-seat operator hub pack) for a release from
# before it, so an existing fleet keeps working until its release carries the new pack. hub_values (the Control API's
# tenant `hub`, packName) and hub_agents_values (the gateway's pack) make the same choice.
HUB_PACKS = ("hub-customer", "hub")


# Pack plugins the gateway loads (charts/axle-spoke pack.plugins; the list replaces the chart default, so it repeats it).
# control-api is the plugin behind control_api_request (and repo_* on the hub pack, lesson_file and site_preview_push on a
# tenant pack): every hub and tenant pack ships it under that id, and the chart default leaves it out, as the GKE
# fleets list it per spoke. Previously a generated fleet rendered no pack.plugins, so every hub seat and the
# spoke's main logged "allowlist contains unknown entries (control_api_request, ...)" at boot and no persona could reach
# the Control API (no hub-agent call in 24 h while hub-fleet-health ran hourly).
# artifact-outbox is not in this tuple. It is not a pack plugin. The spoke chart loads it from
# the gateway image on every spoke and unions its tools into exclusive persona allow lists at
# boot. Replacing pack.plugins cannot drop it, and a generated fleet must not grow a per-spoke
# switch for it.
PACK_PLUGINS = (
    "litellm-end-user",
    "outbound-identity-guard",
    "deployment-profile",
    "control-api",
)


def hub_pack(c: Ctx) -> tuple[str, dict | None]:
    """(pack name, pin) of the hub gateway: the first of HUB_PACKS the release pins carry, else ("hub", None)."""
    packs = c.p.get("packs") or {}
    for name in HUB_PACKS:
        if packs.get(name):
            return name, packs[name]
    return "hub", None


# The hub gateway's seats and the Control API role of each seat's hub-agent token (PRD 9.2 roles, src/scopes.js), per
# hub pack. hub-customer: main is Hub Ops (pack role admin), engineering takes the reliability role (it covers the
# pack's declared controlApiScopes for the seat) and reviewer the governance role (reviewer-seat-plan P0.5, as on the
# operator's own hub). The seats drive the governed gateway's hub personas, the hub Planka identities, the gateway's
# per-seat Planka clients (gateway.mcpPersonaClients) and Control API tokens (secrets.extra CONTROL_API_TOKEN_<SEAT>,
# env AXLE_CONTROL_API_TOKEN_<SEAT>), and the tokens the install step hub-keys.sh mints (install facts hubSeats). The
# seven-seat `hub` pack (a release from before hub-customer) keeps what the generator rendered before: main only, no
# per-seat clients or tokens.
HUB_PACK_SEATS = {
    "hub-customer": (
        ("main", "admin"),
        ("engineering", "reliability"),
        ("reviewer", "governance"),
    ),
}


# The Control API's seat per role (charts/axle-hub controlApi.hubSeats -> HUB_TRIAGE_PERSONA, HUB_DEPLOYMENT_PERSONA;
# services/control-api/src/hub-seats.js): `triage` takes ticket and blocker wakes, `deployment` runs seat activation. The
# chart defaults are the seven-seat `hub` pack's sonya-support and diego-deployment. hub-customer folds both duties into
# main (pack.yaml: support-triage and seat-activation are owned by main), so a customer hub names main for both instead of
# leaning on hub-seats.js's roster fallback. Previously nothing was rendered: the Control API ran with
# HUB_TRIAGE_PERSONA=sonya-support and HUB_DEPLOYMENT_PERSONA=diego-deployment, seats its hub gateway no longer has.
HUB_PACK_ROLE_SEATS = {
    "hub-customer": {"triage": "main", "deployment": "main"},
}


def hub_seat_roles(c: Ctx) -> list[tuple[str, str]]:
    """(seat, Control API role) of the hub pack's seats; empty for a pack the generator renders no seat tokens for."""
    return list(HUB_PACK_SEATS.get(hub_pack(c)[0], ()))


def hub_seats(c: Ctx) -> list[str]:
    """The hub gateway's OpenClaw seats (coding-agent is not one): the pack's, else main."""
    return [s for s, _ in hub_seat_roles(c)] or [
        p for p in DEFAULT_PERSONAS if p != "coding-agent"
    ]


def seat_env_key(seat: str) -> str:
    """`engineering` -> `ENGINEERING`, `sonya-support` -> `SONYA_SUPPORT` (the control-api plugin's env suffix)."""
    return seat.upper().replace("-", "_")


def _fleet_repo_parts(hub: dict) -> tuple[str, str]:
    """(org, bare repo name) from controlApi.fleet.repo, or ("", "") when it is not owner/name."""
    repo = str(((hub.get("controlApi") or {}).get("fleet") or {}).get("repo") or "")
    org, sep, name = repo.partition("/")
    if not sep or not org or not name or "/" in name:
        return "", ""
    return org, name


def _spoke_slugs(hub: dict) -> list[str]:
    """Tenant slugs on the hub, excluding the hub agents' own tenant `hub`."""
    out = []
    for tenant in (hub.get("controlApi") or {}).get("tenants") or []:
        if not isinstance(tenant, dict):
            continue
        slug = tenant.get("slug")
        if isinstance(slug, str) and slug and slug != "hub" and slug not in out:
            out.append(slug)
    return out


def _allow_listed(item: str, have: list) -> bool:
    bare = item.split("/")[-1]
    return item in have or bare in have


def apply_mcp_reads(hub: dict) -> bool:
    """Fill Axle MCP read settings a generated hub can derive. A value already set is left alone.

    Derived: controlApi.repos.allowlist (the fleet repo, plus <org>/<slug>-content per spoke),
    controlApi.sweep.tenants (hub and each spoke, mode report), controlApi.hubMemory.enabled,
    runners.tenantContentRepos (<org>/<slug>-content). Report mode does not comment, move cards,
    or wake a persona. A content repo that is not <org>/<slug>-content, MemPalace transport, and
    platformHubUrl are not derived. Returns whether `hub` changed.
    """
    if not isinstance(hub, dict):
        return False
    changed = False
    org, name = _fleet_repo_parts(hub)
    slugs = _spoke_slugs(hub)
    ca = hub.get("controlApi")
    if not isinstance(ca, dict):
        ca = {}
        hub["controlApi"] = ca
        changed = True
    repos = ca.get("repos")
    if not isinstance(repos, dict):
        repos = {}
        ca["repos"] = repos
        changed = True
    have = repos.get("allowlist")
    if not isinstance(have, list):
        have = []
        repos["allowlist"] = have
        changed = True
    want = ([name] if name else []) + [f"{org}/{slug}-content" for slug in slugs if org]
    for item in want:
        if item and not _allow_listed(item, have):
            have.append(item)
            changed = True
    sweep = ca.get("sweep")
    if not isinstance(sweep, dict):
        sweep = {}
        ca["sweep"] = sweep
        changed = True
    tenants = sweep.get("tenants")
    if not isinstance(tenants, dict):
        tenants = {}
        sweep["tenants"] = tenants
        changed = True
    for slug in ["hub", *slugs]:
        if slug not in tenants:
            tenants[slug] = {"enabled": True, "mode": "report"}
            changed = True
    memory = ca.get("hubMemory")
    if not isinstance(memory, dict):
        ca["hubMemory"] = {"enabled": True}
        changed = True
    elif "enabled" not in memory:
        memory["enabled"] = True
        changed = True
    runners = hub.get("runners")
    if not isinstance(runners, dict):
        runners = {}
        hub["runners"] = runners
        changed = True
    content = runners.get("tenantContentRepos")
    if not isinstance(content, dict):
        content = {}
        runners["tenantContentRepos"] = content
        changed = True
    if org:
        for slug in slugs:
            if slug not in content:
                content[slug] = f"{org}/{slug}-content"
                changed = True
    return changed


def fill_hub_admin_policy(text: str, *, chat: str = "", admin_email: str = "") -> str:
    """Replace the template placeholders a generated hub can derive. An edited line is left alone.

    chat.provider teams replaces `chat_provider: mattermost`. The first admin email replaces
    `hub_admin_principal: admin@example.com`. Deprecated `identity.assistant_principal` is omitted by
    default on service-client hubs (`axle-responder-<harness>`, HK-D7 v0.3 / HK-D8); if a legacy fleet
    still defines it, that line is left untouched.
    """
    out = []
    for raw in text.splitlines(keepends=True):
        nl = "\n" if raw.endswith("\n") else ""
        line = raw[:-1] if nl else raw
        if chat == "teams" and re.search(r"chat_provider:\s*mattermost\b", line):
            indent = re.match(r"\s*", line).group(0)
            line = f"{indent}chat_provider: teams  # answers chat.provider is teams"
        if admin_email and re.search(
            r"hub_admin_principal:\s*admin@example\.com\b", line
        ):
            line = re.sub(
                r"hub_admin_principal:\s*admin@example\.com\b",
                f"hub_admin_principal: {admin_email}",
                line,
            )
        out.append(line + nl)
    return "".join(out)


def runner_controller(c: Ctx) -> dict:
    """The runner controller (chart `runners.enabled`), from the install answer `runners.controller`.

    Omitted or false is written as enabled false: runners_list stays 503 and the file records that choice.
    True pins the release's runner image and allows the fleet repo. hubRunners.allowWrites stays false, so
    runners_create is not advertised. A release without a runner image cannot turn the controller on.
    """
    on = bool((c.a.get("runners") or {}).get("controller"))
    if not on:
        return {"enabled": False}
    image = c.image("runner", required=False)
    if not image:
        raise InputError(
            "answers runners.controller is true but the release pins carry no image runner: "
            "adopt a release that pins it, or set runners.controller false"
        )
    return {
        "enabled": True,
        "image": image,
        "allowedRepos": [f"{c.org}/{c.repo}"],
        # AZ01: write all eight SSF runner flags explicitly so a chart default flip
        # never enables a runner control silently on release adoption.
        "forceDraft": False,
        "policyFailClosed": False,
        "childScope": False,
        "briefIsData": False,
        "egressAllowlist": False,
        "spendCeiling": False,
        "packageMirrorOnly": False,
        "auditRecord": False,
    }


def hub_values(c: Ctx) -> dict:
    o = c.o
    teams = c.chat == "teams"
    chat = {"provider": c.chat}
    if teams:
        tm = c.a["chat"]["teams"]
        chat["teams"] = {
            k: v
            for k, v in {
                "serviceUrl": tm.get("serviceUrl"),
                "opsConversationId": tm.get("opsConversationId"),
                "alertsConversationId": tm.get("alertsConversationId"),
                "teamId": tm.get("teamId"),
                "hubHostname": c.hosts["hub"],
            }.items()
            if v
        }
        # Read-only hub_chat_* on Axle MCP (MCP_AXLE_HUB_CHAT_ENABLED, allowWrites false). Writes stay a
        # second switch. Until 2026-11-10 a generated Teams hub left tools at the chart default of that
        # release (off), so hub chat tools were withheld.
        chat["teams"]["tools"] = {"enabled": True, "allowWrites": False}
    mcp_clients = {
        k.split("/", 1)[1][len("mcp-") :]: v
        for k, v in sorted((o.get("workload_identity_bindings") or {}).items())
        if k.startswith("platform/mcp-")
    }
    servers = mcp_servers(c)
    planka = hub_planka_values(c)
    values = {
        "cloud": {
            "provider": "azure",
            "azure": {
                "tenantId": o["tenant_id"],
                "subscriptionId": o["subscription_id"],
                "platformVaultUrl": o["platform_key_vault_uri"],
                "keyVaultPrefix": o["name_prefix"],
                "externalSecretsClientId": c.wib(
                    "external-secrets", "external-secrets"
                ),
                "controlApiClientId": c.wib("platform", "control-api"),
                "mcpClientIds": mcp_clients,
                "clientIds": {
                    "llmProxy": c.wib("platform", "llm-proxy"),
                    "mailInbound": c.wib("platform", "mail-inbound"),
                    "governedGateway": c.wib("platform", "governed-gateway"),
                    "runners": c.wib("runners", "runner"),
                    "contentPublisher": (o.get("identity_client_ids") or {}).get(
                        "content-publisher", ""
                    ),
                },
            },
        },
        "edge": {"flavor": c.edge},
        "domain": c.domain,
        "admin": {"groups": [c.admin_group], "mfaRequired": False},
        # The hub agents and hub boards (namespace hub) read their secrets through the axle-platform store on every
        # install, not only with Teams (U17: "using cluster store axle-platform is not allowed from namespace hub").
        "platformSecrets": {
            "extraNamespaces": ["hub"]
            + (["cert-manager"] if c.a["acme"].get("cloudflare") else []),
            "secrets": platform_secrets(c),
        },
        "chat": {"enabled": False},
        "hubMattermost": {"enabled": False},
        # Mattermost-only (ADR-011). A Teams hub takes mentions on the hub gateway's msteams channel.
        # Enabling this with provider teams fails the chart render; the generator never does.
        "mentionRouter": {"enabled": False},
        **({"hubPlanka": planka} if planka is not None else {}),
        "keycloak": {
            "hostname": c.hosts["auth"],
            "database": {"sslCa": o["postgres_ca_bundle"]},
            "network": {"edgeCidrs": c.edge_cidrs} if c.edge == "agc" else {},
            "realmBootstrap": {
                "network": {"apiServerCidrs": c.api_server},
                "identityProviderCredentials": {"google": None},
                "hubRealm": {
                    "groups": [c.admin_group, HUB_VIEWER_GROUP],
                    "identityProviders": [
                        {
                            "alias": "microsoft",
                            "providerId": "microsoft",
                            "tenantId": o["tenant_id"],
                            "dedicatedApp": True,
                            "firstBrokerLogin": "auto-create",
                            "groupClaim": {
                                "claim": "groups",
                                "value": o["entra_hub_admins_group_object_id"],
                                "group": c.admin_group,
                            },
                        }
                    ],
                    # Confidential clients write <secretName> into platform (or `namespace`): Argo CD's copy step in
                    # the install workflow reads platform/keycloak-client-argocd.
                    "clients": hub_clients(c),
                    "browserLogin": {
                        "mode": "sso-only",
                        "identityProvider": "microsoft",
                    },
                    "exclusiveUsers": False,
                },
                "tenantRealms": [tenant_realm(c, t) for t in c.tenants],
            },
        },
        "controlApi": {
            "enabled": True,
            "image": c.image("control-api"),
            # Fleet pull requests (approved requests, pins, Teams packages, site opt-ins) through the Control API's own
            # GitHub App, platform--control-api--GITHUB_APP_* in the platform vault (a hub admin step; the install's
            # secrets step stops while it is missing).
            "fleet": {
                "enabled": True,
                "repo": f"{c.org}/{c.repo}",
                "baseBranch": c.revision,
            },
            "db": {"host": o["postgres_fqdn"], "sslCa": o["postgres_ca_bundle"]},
            "network": {"apiServerCidrs": c.api_server},
            # Tenants: <slug>-audit. The hub's own events: the hub container `audit` (no hub-audit container exists).
            "audit": {
                "bucketTemplate": f"az://{c.storage}/{{slug}}-audit",
                "hubBucket": f"az://{c.storage}/audit",
            },
            # LiteLLM management (probe gate, catalog) and tenant spend; tools/install/hub-keys.sh mints both keys.
            # syncMode auto: the allowlist reconciler keeps every tenant-* and hub-agents key on policies/model-allowlist.yaml
            # (U17: the tenant key held only `default`, so the probe gate met key_model_access_denied on the rest).
            "llmProxy": {"enabled": True, "syncMode": "auto"},
            "spend": {"enabled": True},
            "chat": chat,
            "siteEdge": (
                {"hostname": o["edge_hostname"]}
                if c.edge == "agc"
                else {"addresses": [o["edge_public_ip"]]}
            ),
            # The hub agents are tenant `hub` of the Control API (namespace hub; their token: tools/install/hub-keys.sh).
            "tenants": [
                {
                    "slug": "hub",
                    "profile": "standard",
                    "displayName": "Hub agents",
                    "packName": hub_pack(c)[0],
                    "namespace": "hub",
                }
            ]
            + [
                {
                    "slug": t["slug"],
                    "profile": t.get("profile") or "standard",
                    "displayName": t["displayName"],
                }
                for t in c.tenants
            ],
            # Tenant JWTs (platform--control-api--TENANT_JWT_SIGNING_KEY, Ed25519; the install's secrets step mints the
            # pair). Every sidecar mints its gateway's governed-MCP token here (POST /api/tenants/<slug>/mcp-token) and
            # the tenant mcp.local.json5 reaches the governed gateway only through that token, as do the project
            # sweep, fast path, runner card reports, hub Planka and the render service. Previously it was left at
            # the chart default (off): every sidecar got 503 once a minute and no governed MCP server of a tenant
            # gateway ever started.
            "tenantJwt": {"enabled": True},
            # The human principal (ADR-010, docs/architecture/axle-mcp.md): the Axle MCP exchanges a hub admin's token
            # for one with audience control-api (client mcp-axle above), and a browser token's aud is still mcp-axle.
            # The Control API accepts either (OIDC_AUDIENCE). No realms here means OIDC_ISSUERS is unset and every
            # human token is 401 "invalid token" with no reason (auth.js). The hub realm is named explicitly; the
            # issuer and keys are derived by the chart from keycloak.hostname. The answers' admin group is the
            # hub-admin role, which the realm's Entra group claim (axle-hub-admins) fills. MFA is Entra Conditional
            # Access, so the token's amr/acr are not checked. Previously nothing was rendered (every Axle
            # MCP call 401). An earlier backport listed only audience control-api; a working hub lists both,
            # which is what a token is actually checked against.
            "operator": {
                "enabled": True,
                "realms": [{"binding": "hub", "realm": "hub"}],
                "audience": ["mcp-axle", "control-api"],
                "groupRoles": {c.admin_group: "hub-admin"},
                "mfa": {"required": False},
            },
            # Read-only repository access for the hub seats (GET /api/repos/*, the control-api plugin's repo_list,
            # repo_tree, repo_read, repo_search and repo_pulls; src/repos.js) through the same GitHub App as the fleet
            # pull requests. REPOS_ORG defaults to the fleet repo's owner; the allowlist names the fleet repo, the one
            # repository that App is always installed on. apply_mcp_reads (below) also adds <org>/<slug>-content.
            # Previously the chart default (empty) applied: the Control API logged `repos:false` and
            # answered every repo_* call 503 "repository access is not configured", and hub-fleet-health ended in
            # "Repo Read failed" in 8 of about 42 hourly runs.
            "repos": {"allowlist": [c.repo]},
        },
        "governedGateway": {
            "enabled": True,
            "image": c.image("governed-gateway"),
            # The hub agents (tenant hub) and every tenant, each with the servers that serve it; a tenant not listed,
            # or a server not in its list, is denied after auth.
            # The hub's personas are its seats plus coding-agent (Control API runners); a spoke's are DEFAULT_PERSONAS.
            "tenants": {
                slug: {
                    "policySet": "default",
                    "servers": [n for n, ts in servers.items() if slug in ts],
                    "personas": hub_seats(c) + ["coding-agent"]
                    if slug == "hub"
                    else DEFAULT_PERSONAS,
                }
                for slug in ["hub"] + c.slugs
            },
            # Accept those tenant JWTs (public half platform--control-api--TENANT_JWT_PUBLIC_KEY) next to the hashed
            # tenant tokens, which only the module verify hooks and test-spoke.sh present.
            "tenantJwt": {"enabled": True},
            # Tenant-header signatures (#1210): the gateway signs X-Axle-Tenant, -Persona, -Actor and the human headers
            # with platform--governed-gateway--SIGNING_KEY (Secret governed-gateway-signing-key, PLATFORM_SECRETS), and
            # every MCP server verifies them with the public half, read from the platform vault (ExternalSecret
            # governed-gateway-public-key). The install's secrets step mints the pair, so these values carry no key.
            # Until 2026-10-30 neither was set: the gateway started with "signing":false and every MCP server with
            # verifyingGatewaySignature:false, trusting unsigned headers behind NetworkPolicy alone (earlier
            # Azure hubs).
            "signing": {"enabled": True, "publicKeyFromStore": True},
        },
    }
    if c.a["acme"].get("cloudflare"):
        values["controlApi"]["secretProvision"] = {
            "enabled": True,
            "platformNames": ["platform--cert-manager--*"],
        }
    role_seats = HUB_PACK_ROLE_SEATS.get(hub_pack(c)[0])
    if role_seats:
        values["controlApi"]["hubSeats"] = dict(role_seats)
    rs = render_service(c, values)
    if rs and "render" not in c.hub_owned:
        values["render"] = rs
    if servers and "mcp" not in c.hub_owned:
        values["mcp"] = {
            "servers": {
                n: {
                    "enabled": True,
                    "image": c.image(f"mcp-{n}"),
                    "tenants": ts,
                    **({"env": MCP_SERVER_ENV[n]} if n in MCP_SERVER_ENV else {}),
                }
                for n, ts in servers.items()
            }
        }
    # The Axle MCP (mcp.<zone>): the hub admin's path into the hub from Claude Code, Cursor or Codex, and what the
    # hub-conversation check signs in through. The chart leaves it off by default and derives the resource, the issuer
    # (the hub realm) and the Control API base from the hostname; the realm's dynamic client registration (chart
    # default on) lets Claude register itself. Until 2026-10-29 only the edge CIDRs were rendered, so a generated
    # Azure hub answered 404 on mcp.<zone> (#1168).
    values["mcpAxle"] = {
        "enabled": True,
        "hostname": c.hosts["mcp"],
        "image": c.image("mcp-axle"),
    }
    # Read-only runners on Axle MCP (list and get). Create stays off (allowWrites false) until a hub admin
    # sets it. The controller itself is the install answer runners.controller, written either way so a
    # generated hub does not leave runners.enabled at the chart default by silence. Off: runners_list is
    # advertised and returns 503. On: the controller runs against the fleet repo.
    values["hubRunners"] = {"enabled": True, "allowWrites": False}
    values["runners"] = runner_controller(c)
    if c.edge == "agc":
        values["mcpAxle"]["network"] = {"edgeCidrs": c.edge_cidrs}
    else:
        # ngf: the edge data plane is a pod in the platform namespace; the chart admits it by its Gateway label.
        # Until 2026-10-30 nothing was rendered here, the policy was skipped, and mcp.<zone> timed out (U17).
        values["mcpAxle"]["network"] = {
            "edgePodLabels": {
                "gateway.networking.k8s.io/gateway-name": EDGE_GATEWAY_NAME
            }
        }
    # Axle MCP reads that are off when these keys are absent (repos 503, sweep 503, hub memory 503,
    # site review "no content repository"). Derived here so a new hub does not need them typed by hand
    # inside the generated block. apply-pins calls the same function for a hub rendered before this.
    apply_mcp_reads(values)
    _preserve_publish_runner_values(
        c, values["cloud"]["azure"], values["platformSecrets"]
    )
    return values


def render_service(c: Ctx, values: dict) -> dict | None:
    """The in-cluster render service (diagram_render, html_render; GCP runs it on Cloud Run instead), or None. It needs the
    release's render image and the Control API's tenant JWTs (it verifies the render tokens the Control API signs), and
    reads their public half, platform--control-api--TENANT_JWT_PUBLIC_KEY, from the platform vault: the install mints
    the pair after these values are written. Gotenberg (html_render) runs from the release's render-gotenberg mirror;
    a release without it renders Mermaid only (/v1/html answers 503 engine_unavailable)."""
    if not ((values.get("controlApi") or {}).get("tenantJwt") or {}).get("enabled"):
        return None
    image = c.image("render", required=False)
    if not image:
        return None
    gotenberg = c.image("render-gotenberg", required=False)
    return {
        "enabled": True,
        "image": image,
        "jwtPublicKeyFromStore": True,
        "gotenberg": {"image": gotenberg} if gotenberg else {"enabled": False},
    }


def mcp_module_notes(c: Ctx) -> list[str]:
    """Tenants that run a module whose platform MCP server does not serve them yet (no mcp_server_tenants grant): their
    agents get no tools for it, and the module's verify hook fails its tool check."""
    servers = mcp_servers(c)
    want = {
        n: sorted(
            set(servers[n][1:])
            | {t["slug"] for t in c.tenants if n in (t.get("modules") or [])}
        )
        for n in servers
    }
    missing = {n: ts for n, ts in want.items() if set(ts) - set(servers[n])}
    if not missing:
        return []
    hcl = ", ".join(
        f"{n} = [{', '.join(chr(34) + t + chr(34) for t in ts)}]"
        for n, ts in missing.items()
    )
    return [
        "tenants run modules whose MCP server does not serve them ("
        + "; ".join(
            f"{n}: {', '.join(sorted(set(ts) - set(servers[n])))}"
            for n, ts in missing.items()
        )
        + f"): set mcp_server_tenants = {{ {hcl} }} in terraform/azure/envs/_template, apply, write fleet-inputs.json "
        "again and re-run the generator"
    ]


def mcp_tenant_grants(
    hub: dict, granted: dict, slugs: list[str]
) -> tuple[list[str], list[str]]:
    """(errors, notes) of the fleet's MCP tenancy against Terraform (plan unit A1c). The generator renders
    mcp.servers from the grants (mcp_servers); a fleet that keeps mcp outside the generated block owns
    mcp.servers.<name>.tenants instead, and this checks it. On azure each listed tenant's
    SecretStore reads that tenant's vault as mcp-<name>, which Terraform grants from mcp_server_tenants only. A tenant
    without the grant is an error that prints the whole map to set; a grant the hub no longer lists is a note."""
    servers = ((hub or {}).get("mcp") or {}).get("servers") or {}
    want = {}
    for name, s in sorted(servers.items()):
        if not isinstance(s, dict) or not s.get("enabled"):
            continue
        # The hub's own credentials (slug hub) live in the platform vault, which every mcp-<name> already reads.
        tenants = sorted({t for t in s.get("tenants") or [] if t != "hub"})
        if tenants:
            want[name] = tenants
    granted = {k: sorted(set(v or [])) for k, v in (granted or {}).items()}
    errors, notes = [], []
    unknown = sorted(
        {f"{n}: {t}" for n, ts in want.items() for t in ts if t not in slugs}
    )
    if unknown:
        errors.append(
            "hub/values.yaml mcp.servers lists tenants this installation does not have ("
            + "; ".join(unknown)
            + "): add them to the answers' tenants and the Terraform tenant_slugs, or remove them"
        )
    missing = sorted(
        f"{n}: {t}" for n, ts in want.items() for t in ts if t not in granted.get(n, [])
    )
    if missing and not unknown:
        hcl = ", ".join(
            f"{n} = [{', '.join(chr(34) + t + chr(34) for t in ts)}]"
            for n, ts in want.items()
        )
        errors.append(
            "hub/values.yaml mcp.servers serves tenants whose vaults Terraform does not grant ("
            + "; ".join(missing)
            + f"): set mcp_server_tenants = {{ {hcl} }} in terraform/azure/envs/_template, apply, and write "
            "fleet-inputs.json again"
        )
    stale = sorted(
        f"{n}: {t}" for n, ts in granted.items() for t in ts if t not in want.get(n, [])
    )
    if stale:
        notes.append(
            "Terraform mcp_server_tenants still grants vaults the hub values no longer serve ("
            + "; ".join(stale)
            + "): remove them from mcp_server_tenants and apply"
        )
    return errors, notes


def planka_expected_personas(spoke_modules: list[dict]) -> list[str]:
    """Return deduplicated Planka identities when the spoke enables identities (always including coding-agent)."""
    for entry in spoke_modules or []:
        if not isinstance(entry, dict) or entry.get("name") != "planka":
            continue
        if entry.get("enabled") is False:
            return []
        vals = entry.get("values") or {}
        if (vals.get("module") or {}).get("enabled") is False:
            return []
        ident = vals.get("identities") or {}
        if not ident.get("enabled"):
            return []
        raw = [str(p) for p in (ident.get("personas") or []) if p]
        raw.append("coding-agent")
        return list(dict.fromkeys(raw))
    return []


def planka_persona_secret_names(
    slug: str, personas: list[str], *, azure_vault: bool = False
) -> list[str]:
    """Derive Planka persona API key secret container names from enabled identities (including coding-agent)."""
    ordered = list(
        dict.fromkeys([str(p) for p in (personas or []) if p] + ["coding-agent"])
    )
    if azure_vault:
        prefix = f"int--planka--{slug}--" if slug == "hub" else "int--planka--"
        return [f"{prefix}{p.upper().replace('_', '-')}-API-KEY" for p in ordered]
    return [
        f"int--planka--{slug}--{p.upper().replace('-', '_')}_API_KEY" for p in ordered
    ]


def validate_planka_client_coverage(
    hub: dict,
    spoke_modules_by_slug: dict[str, list[dict]],
    spoke_values_by_slug: dict[str, dict],
) -> list[str]:
    """Validate that hub mcp.servers.planka, governedGateway.tenants, and spoke gateway.mcpPersonaClients
    cover every enabled Planka identity across all spokes."""
    errors: list[str] = []
    planka_srv = ((hub or {}).get("mcp") or {}).get("servers", {}).get("planka") or {}
    planka_srv_on = bool(planka_srv.get("enabled"))
    planka_srv_tenants = set(planka_srv.get("tenants") or [])
    gg_tenants = ((hub or {}).get("governedGateway") or {}).get("tenants") or {}

    for slug in sorted(spoke_modules_by_slug):
        expected = planka_expected_personas(spoke_modules_by_slug.get(slug) or [])
        if not expected:
            continue
        if not planka_srv_on or slug not in planka_srv_tenants:
            errors.append(
                f"spokes/{slug}/modules.yaml enables Planka identities ({', '.join(expected)}), "
                f"but hub/values.yaml mcp.servers.planka does not serve '{slug}'"
            )
        gg = gg_tenants.get(slug) or {}
        if "planka" not in (gg.get("servers") or []):
            errors.append(
                f"spokes/{slug}/modules.yaml enables Planka identities, "
                f"but hub/values.yaml governedGateway.tenants.{slug}.servers omits 'planka'"
            )
        gg_personas = set(gg.get("personas") or [])
        missing_gg = [p for p in expected if p not in gg_personas]
        if missing_gg:
            errors.append(
                f"hub/values.yaml governedGateway.tenants.{slug}.personas omits enabled Planka identities: "
                + ", ".join(missing_gg)
            )
        vals = spoke_values_by_slug.get(slug) or {}
        pc = ((vals.get("gateway") or {}).get("mcpPersonaClients")) or {}
        primary = [p for p in expected if p != "coding-agent"]
        if primary:
            if not pc.get("enabled") or "planka" not in (pc.get("servers") or []):
                errors.append(
                    f"spokes/{slug}/values.yaml gateway.mcpPersonaClients must enable 'planka' for personas: "
                    + ", ".join(primary)
                )
            else:
                pc_personas = set(pc.get("personas") or [])
                missing_pc = [p for p in primary if p not in pc_personas]
                if missing_pc:
                    errors.append(
                        f"spokes/{slug}/values.yaml gateway.mcpPersonaClients.personas omits Planka identities: "
                        + ", ".join(missing_pc)
                    )
                extra_pc = sorted(p for p in pc_personas if p not in gg_personas)
                if extra_pc:
                    errors.append(
                        f"spokes/{slug}/values.yaml gateway.mcpPersonaClients.personas ({', '.join(extra_pc)}) "
                        f"are not covered by hub/values.yaml governedGateway.tenants.{slug}.personas"
                    )
    return errors


# Hub on Teams (plan unit A11, PRD D9; docs/templates/fleet/hub/agents-values-teams.yaml is the hand-written form, chart
# proof charts/axle-spoke/tests/test_hub_teams_values.sh): answers chat.provider teams puts the Control API's hub chat on
# the ops and alerts channels (hub_values) and gives the hub gateway the msteams channel on the hub hostname
# (/api/messages, port 3978), the hub bot credential platform--hub-msteams--* synced into gateway-tokens as
# HUB_MSTEAMS_* (the chart's hub-only {key, name} entries), the flat msteams account and the msteams -> main binding,
# the Bot Framework egress class, and the ops channel link as the pack's HUB_CHAT_URL. Until 2026-10-29 only the
# Control API half was rendered, so a Teams hub answered 404 on /api/messages. The hub pack must list msteams in
# channels.supported (hub 0.3.29 or later; hub-customer from 0.1.0).
HUB_TEAMS_SECRET_KEYS = (
    "HUB_MSTEAMS_APP_ID",
    "HUB_MSTEAMS_APP_PASSWORD",
    "HUB_MSTEAMS_TENANT_ID",
)


def hub_teams(c: Ctx) -> bool:
    if c.chat != "teams":
        return False
    if not (c.o.get("hub_teams_manifest_inputs") or {}).get("botId"):
        raise InputError(
            "answers chat.provider is teams but output hub_teams_manifest_inputs has no bot: set "
            "hub_teams_bot_enabled = true in terraform.tfvars and apply"
        )
    return True


def hub_ops_channel_url(c: Ctx) -> str:
    """The ops channel link in the shape of Teams' "Copy link to channel", from the answers' ids: the hub pack's
    HUB_CHAT_URL (hub-fleet-comms names the hub chat targets through it)."""
    tm = c.a["chat"]["teams"]
    return (
        f"https://teams.microsoft.com/l/channel/{quote(tm['opsConversationId'], safe='')}/ops"
        f"?groupId={tm.get('teamId', '')}&tenantId={c.o['tenant_id']}"
    )


def _apply_hub_mempalace_default(gateway: dict) -> None:
    """Default hub MemPalace to HTTP without overwriting explicit settings."""
    memory = gateway.setdefault("memory", {})
    existing = memory.get("mempalace")
    if isinstance(existing, dict):
        existing.setdefault("enabled", True)
        existing.setdefault("transport", "http")
    elif existing is None:
        memory["mempalace"] = {"enabled": True, "transport": "http"}


def hub_agents_values(c: Ctx) -> dict:
    o = c.o
    values = {
        "slug": "hub",
        "profile": "standard",
        "hub": {
            "enabled": True,
            "secretPrefix": "platform--hub-agents--",
            "clusterSecretStore": "axle-platform",
        },
        "cloud": {"provider": "azure"},
        "tenant": {
            "slug": "hub",
            "profile": "standard",
            "displayName": "Hub agents",
            "hostname": c.hosts["hub"],
            "azure": {
                "clientId": c.wib("hub", "gateway"),
                "pulseClientId": c.wib("hub", "pulse"),
            },
        },
        "secrets": {
            "azure": {
                "vaultUrl": o["platform_key_vault_uri"],
                "tenantId": o["tenant_id"],
                "clientId": c.wib("external-secrets", "external-secrets"),
            }
        },
        "edge": c.edge_values(),
        "gateway": {"trustedProxies": c.edge_cidrs},
        "network": {
            "database": c.db_network(("postgres",)),
            "azureApis": {"cidrs": c.azure_api_cidrs},
            "apiServer": {"cidrs": c.api_server, "kubeApiserverEntity": True},
        },
        "platform": {"keycloak": {"url": c.keycloak_url()}},
        "sidecar": {"backupBucket": c.hub_container("backups")},
        "images": spoke_images(c),
        "storage": {"className": AZURE_STORAGE_CLASS},
    }
    if isinstance(c.release, str) and SIGNED_ADOPTION_RELEASE_RE.match(c.release):
        values["signedAdoptionRelease"] = c.release
    _azure_models(c, values)
    # Default new hubs to HTTP MemPalace (single writer, enables hub_memory_search); hub-keys.sh mints the bearer
    # idempotently. Set after _azure_models so gateway.update(g) does not overwrite gateway.memory, while preserving
    # any explicit mempalace settings.
    _apply_hub_mempalace_default(values["gateway"])
    teams = hub_teams(c)
    if teams:
        values["secrets"]["extra"] = [
            {"key": k, "name": "platform--hub-msteams--" + k[len("HUB_MSTEAMS_") :]}
            for k in HUB_TEAMS_SECRET_KEYS
        ]
        values["gateway"]["channels"] = {"msteams": {"enabled": True}}
        values["gateway"]["baseConfigOverrides"] = {
            # Flat single-account shape (OpenClaw 2026.9.5 has no msteams.accounts). An @mention of the hub bot in a
            # channel wakes main in a thread; the Azure Bot is single tenant, so "*" means the customer's own tenant.
            "channels": {
                "msteams": {
                    "requireMention": True,
                    "replyStyle": "thread",
                    "dmPolicy": "open",
                    "allowFrom": ["*"],
                    "groupPolicy": "open",
                    "groupAllowFrom": ["*"],
                    "appId": "${HUB_MSTEAMS_APP_ID}",
                    "appPassword": "${HUB_MSTEAMS_APP_PASSWORD}",
                    "tenantId": "${HUB_MSTEAMS_TENANT_ID}",
                }
            },
            "bindings": [
                {"type": "route", "agentId": "main", "match": {"channel": "msteams"}}
            ],
        }
        values["gateway"]["extraEnv"] = [
            {
                "name": k,
                "valueFrom": {"secretKeyRef": {"name": "gateway-tokens", "key": k}},
            }
            for k in HUB_TEAMS_SECRET_KEYS
        ]
    # The hub's own Squid (as on the GKE hub): the chart points HTTP(S)_PROXY at a platform egress proxy that an
    # Azure install does not deploy. Every hub needs the proxy, including chat.provider none, or hub agents cannot
    # reach GitHub (#1206). The Teams class is only added when chat is Teams. controlApi lets the proxy pass plain
    # HTTP to the Control API host.
    allowlist = [
        {"class": "source-control", "hosts": [".github.com", ".githubusercontent.com"]}
    ]
    if teams:
        allowlist.append(
            {"class": "microsoft-teams", "hosts": list(TEAMS_EGRESS_HOSTS)}
        )
    values["egress"] = {
        "proxy": {"enabled": True, "controlApi": True},
        "allowlist": allowlist,
    }
    seats = [s for s, _ in hub_seat_roles(c)]
    if seats:
        # One Control API hub-agent token per seat (platform--hub-agents--CONTROL_API_TOKEN_<SEAT>, minted by the
        # install step hub-keys.sh), read by the pack's control-api plugin as AXLE_CONTROL_API_TOKEN_<SEAT>. optional:
        # the gateway is Recreate, so a token not minted yet (a hub that moves to the pack before hub-keys.sh runs
        # again) leaves that seat without Control API tools instead of holding the pod in CreateContainerConfigError.
        keys = [f"CONTROL_API_TOKEN_{seat_env_key(s)}" for s in seats]
        values["secrets"]["extra"] = keys + values["secrets"].get("extra", [])
        values["gateway"]["extraEnv"] = [
            {
                "name": f"AXLE_{k}",
                "valueFrom": {
                    "secretKeyRef": {
                        "name": "gateway-tokens",
                        "key": k,
                        "optional": True,
                    }
                },
            }
            for k in keys
        ] + values["gateway"].get("extraEnv", [])
        # Per-seat Planka clients planka-<seat> through the sidecar's JWT proxy (plan C13): the pack grants each seat
        # planka-<self>/* only, and the governed gateway admits the seats listed in hub/values.yaml
        # governedGateway.tenants.hub.personas.
        if "hub" in mcp_servers(c).get("planka", []):
            values["gateway"]["mcpPersonaClients"] = {
                "enabled": True,
                "servers": ["planka"],
                "personas": seats,
            }
    name, pack = hub_pack(c)
    if pack:
        values["pack"] = {
            "name": name,
            "version": str(pack["version"]),
            "image": pack["image"],
            "plugins": list(PACK_PLUGINS),
        }
        if name == "hub-customer":
            # A pack switch on an existing hub must refresh the three seats' tools, skills and spawn targets.
            # The overlay otherwise keeps the previous hub pack's policy indefinitely after the image changes.
            values["pack"]["refreshPersonaPolicy"] = True
        placeholders = hub_pack_placeholders(c, teams)
        if placeholders:
            values["pack"]["placeholders"] = placeholders
    return values


# Operator facts for the hub pack's {KEY} placeholders (compose-config fills them when it seeds a seat's workspace on
# first boot). hub-customer declares HUB_OPERATOR, HUB_CHAT_URL, AXLE_REPO, FLEET_REPO, PACKS_REPO and DOCS_REPO; the
# `hub` pack the same set plus GCP wording the generator does not set. HUB_OPERATOR defaults to the GitHub org,
# FLEET_REPO is this fleet, HUB_CHAT_URL the Teams ops channel; the upstream repositories come from the answers'
# hubPack block (the generator names no operator of its own). A key nothing provides is left out and stays {KEY}.
def hub_pack_placeholders(c: Ctx, teams: bool) -> dict[str, str]:
    g, hp = c.a["github"], c.a.get("hubPack") or {}
    values = {
        "HUB_OPERATOR": hp.get("operator") or c.org,
        "HUB_CHAT_URL": hub_ops_channel_url(c) if teams else None,
        "AXLE_REPO": hp.get("axleRepo"),
        "FLEET_REPO": f"{c.org}/{c.repo}",
        "PACKS_REPO": hp.get("packsRepo")
        or (f"{c.org}/{g['packsRepo']}" if g.get("packsRepo") else None),
        "DOCS_REPO": hp.get("docsRepo"),
    }
    return {k: v for k, v in values.items() if v}


# Hub Pulse maps Keycloak groups to its roles (services/pulse/lib/auth.ts): the hub realm's admin group is the answers'
# admin group (Entra hub admins land in it through the groups-claim mapper, hub_realm_spec), and the viewer group is a
# second hub realm group. The chart's defaults are the tenant realm names (pulse-admins / pulse-viewers), which the hub
# realm never holds, so without these two keys every hub admin signs in as a viewer. The Integrations
# tab (Teams package download, runbook step 3) is behind FEATURE_INTEGRATIONS and off by default.
HUB_VIEWER_GROUP = "hub-viewers"


# Hub console pages (services/pulse/lib/nav.ts). They are not spoke modules: putting them on .Values.modules
# would make the spoke chart treat them as module installs. The chart reads pulse.config.modules when profile is hub.
# `queue` and `projects` stay opt-in per fleet; new hubs start with fleet, spend and hub-admin.
HUB_PULSE_MODULES = ["fleet", "spend", "hub-admin"]

# Default Hub dataset producers (hub Pulse plan 4.5, HP05): hourly snapshots of the Control API fleet status and
# 30-day fleet spend read models backing the built-in ops/fleet-health and finance/cost-command Hub dashboards.
# Column lists must equal docs/templates/datasets/{fleet-health,fleet-spend}/manifest.json; tests/test_new_fleet.py
# pins them to those manifests so the vendored generator stays self-contained without drifting.
HUB_DATASET_PRODUCERS = (
    {
        "name": "fleet-health",
        "kind": "rows",
        "schedule": "22 * * * *",
        "source": {"controlApi": {"path": "/api/fleet/status?shape=rows"}},
        "manifest": {
            "schema": "pulse.dataset.v1",
            "name": "fleet-health",
            "title": "Fleet health: tenants and hub components",
            "source": "Hourly copy of Control API GET /api/fleet/status?shape=rows (one row per tenant and one per hub component)",
            "format": "parquet",
            "refresh": {"cadence": "hourly"},
            "publicSafe": False,
            "columns": (
                (
                    "kind",
                    "varchar",
                    "tenant or hub: one row per tenant, one per hub component",
                ),
                (
                    "slug",
                    "varchar",
                    "Tenant slug on tenant rows; null on hub rows",
                ),
                (
                    "component",
                    "varchar",
                    "Hub component (Argo Application no spoke claims) on hub rows; null on tenant rows",
                ),
                (
                    "profile",
                    "varchar",
                    "Tenant profile from the registry; null on hub rows",
                ),
                (
                    "status",
                    "varchar",
                    "Registry status of the tenant (active, suspended, ...); null on hub rows",
                ),
                (
                    "pack_name",
                    "varchar",
                    "Agent pack the tenant runs, from telemetry",
                ),
                (
                    "pack_version",
                    "varchar",
                    "Pack version reported by telemetry",
                ),
                (
                    "pack_desired",
                    "varchar",
                    "Pack version the tenant should run (registry or overlay)",
                ),
                (
                    "pack_pin",
                    "varchar",
                    "Pack pin from the fleet versions file",
                ),
                (
                    "pack_drift",
                    "boolean",
                    "True when the running pack differs from the pin; null when either side is unknown",
                ),
                (
                    "chart_version",
                    "varchar",
                    "Spoke chart version Argo deployed",
                ),
                (
                    "chart_pin",
                    "varchar",
                    "Spoke chart pin from the fleet versions file",
                ),
                (
                    "chart_drift",
                    "boolean",
                    "True when the deployed chart differs from the pin; null when either side is unknown",
                ),
                (
                    "openclaw_version",
                    "varchar",
                    "Gateway (OpenClaw) version reported by telemetry",
                ),
                (
                    "sidecar_version",
                    "varchar",
                    "Sidecar version reported by telemetry",
                ),
                (
                    "telemetry_at",
                    "timestamp",
                    "When the latest telemetry heartbeat arrived; null when none",
                ),
                (
                    "telemetry_age_seconds",
                    "bigint",
                    "Seconds between telemetry_at and the snapshot; null when no telemetry",
                ),
                (
                    "health",
                    "varchar",
                    "Overall health the read model derives (ok, degraded, down, unknown)",
                ),
                (
                    "drift",
                    "boolean",
                    "Sidecar drift or expected-hash drift reported by telemetry",
                ),
                (
                    "drift_layers",
                    "varchar",
                    "Comma-separated layers that drifted; null when none",
                ),
                (
                    "argo_apps",
                    "integer",
                    "Argo Applications counted for the tenant or component",
                ),
                (
                    "argo_sync",
                    "varchar",
                    "Worst Argo sync status across those Applications (Synced, OutOfSync, Unknown)",
                ),
                (
                    "argo_health",
                    "varchar",
                    "Worst Argo health across those Applications (Healthy, Progressing, Degraded, Missing, Unknown)",
                ),
                (
                    "argo_error",
                    "varchar",
                    "First Argo condition or operation error, truncated; null when none",
                ),
                (
                    "probe_ok",
                    "boolean",
                    "Readiness probe result for hub components (llm-proxy readiness and similar); null when not probed",
                ),
                (
                    "snapshot_at",
                    "timestamp",
                    "When the Control API built this snapshot",
                ),
            ),
        },
    },
    {
        "name": "fleet-spend",
        "kind": "rows",
        "schedule": "27 * * * *",
        "source": {"controlApi": {"path": "/api/fleet/spend?since=30d&shape=rows"}},
        "manifest": {
            "schema": "pulse.dataset.v1",
            "name": "fleet-spend",
            "title": "Fleet spend: tenant x day x key x model x persona",
            "source": "Hourly copy of Control API GET /api/fleet/spend?since=30d&shape=rows (30-day spend by tenant, day, key, model, persona)",
            "format": "parquet",
            "refresh": {"cadence": "hourly"},
            "publicSafe": False,
            "columns": (
                (
                    "tenant",
                    "varchar",
                    "Tenant slug; the hub, or unattributed for spend outside the registry",
                ),
                (
                    "day",
                    "date",
                    "UTC day of the spend",
                ),
                (
                    "key_alias",
                    "varchar",
                    "LLM proxy virtual key alias (never a key value)",
                ),
                (
                    "model",
                    "varchar",
                    "Model name as the proxy logged it; (all) for spend the proxy did not break down by model",
                ),
                (
                    "persona",
                    "varchar",
                    "Persona id from the request tag, or unattributed (always unattributed when read from the daily aggregates)",
                ),
                (
                    "spend_usd",
                    "double",
                    "Spend in USD for this tenant, day, key, model and persona",
                ),
                (
                    "requests",
                    "bigint",
                    "Requests the proxy counted",
                ),
                (
                    "tokens",
                    "bigint",
                    "Total tokens (prompt plus completion)",
                ),
                (
                    "budget_usd",
                    "double",
                    "Tenant monthly budget in USD (fleet budgets, else registry); null when none",
                ),
                (
                    "budget_duration",
                    "varchar",
                    "Budget period of the tenant's LLM proxy team (30d, 1mo, ...); null when none",
                ),
                (
                    "soft_alert_pct",
                    "double",
                    "Soft alert line as a percentage of the budget; null when none",
                ),
                (
                    "hard_stop",
                    "boolean",
                    "True when the tenant team or one of its keys is at or over its cap; null when unknown",
                ),
                (
                    "snapshot_at",
                    "timestamp",
                    "When the Control API built this snapshot",
                ),
            ),
        },
    },
)


def _hub_dataset_producers() -> list[dict]:
    out = []
    for p in HUB_DATASET_PRODUCERS:
        m = p["manifest"]
        out.append(
            {
                "name": p["name"],
                "kind": p["kind"],
                "schedule": p["schedule"],
                "source": {"controlApi": dict(p["source"]["controlApi"])},
                "manifest": {
                    "schema": m["schema"],
                    "name": m["name"],
                    "title": m["title"],
                    "source": m["source"],
                    "format": m["format"],
                    "refresh": dict(m["refresh"]),
                    "publicSafe": m["publicSafe"],
                    "columns": [
                        {"name": col, "type": typ, "description": desc}
                        for col, typ, desc in m["columns"]
                    ],
                },
            }
        )
    return out


def hub_pulse_values(c: Ctx) -> dict:
    # profile hub: /fleet, /spend and the hub Admin page (#1188); `queue` and `projects` are opt-in. The chart default
    # is spoke, which 404s those routes. No docsBucket: the hub container `docs` is the hub gateway's, and the hub
    # Pulse identity holds Blob Data Contributor on `dashboards` and `datasets` only. Wiki stays off in hub mode either
    # way. serviceUrls ids must not be keycloak, control_api, auth or pulse_public (they overwrite Pulse's own env).
    # tenantLinks are {slug} templates, not link-outs.
    return {
        "pulse": {
            "enabled": True,
            "profile": "hub",
            "hostname": c.hosts["pulse"],
            "identity": {"enabled": True},
            "secrets": {"controlApiRemoteKey": "CONTROL_API_TOKEN_PULSE"},
            "config": {
                "realm": "hub",
                "adminGroup": c.admin_group,
                "viewerGroup": HUB_VIEWER_GROUP,
                "featureFlags": {
                    "integrations": True,
                    "dashboards": True,
                    "dashboardsV2": True,
                },
                "modules": list(HUB_PULSE_MODULES),
                "serviceUrls": {
                    "boards": f"https://{c.hosts['boards']}",
                    "identity": f"{c.keycloak_url()}/admin",
                    "argo": f"https://{c.hosts['argocd']}",
                },
                "tenantLinks": {
                    "pulse": f"https://{{slug}}-pulse.{c.domain}",
                    "boards": f"https://{{slug}}-boards.{c.domain}",
                },
                "dashboardsBucket": c.hub_container("dashboards"),
                "datasetsBucket": c.hub_container("datasets"),
            },
        },
        "datasets": {
            "producers": _hub_dataset_producers(),
        },
    }


def spoke_images(c: Ctx) -> dict:
    imgs = {
        "gateway": c.image("gateway"),
        "sidecar": c.image("sidecar"),
        "pulse": c.image("pulse-spoke"),
    }
    for key, name in (("browser", "browser"), ("ragMcp", "rag-mcp")):
        ref = c.image(name, required=False)
        if ref:
            imgs[key] = ref
    return imgs


# ---------------------------------------------------------------------------------------------------- spokes

# A tenant answered teams: true (the bot Terraform creates from entra_tenants.<slug>.teams_bot): the @openclaw/msteams
# channel on the gateway, the three bot credentials synced from the tenant vault into gateway-tokens and exposed as the
# ${TENANT_MSTEAMS_*} the overlay's flat msteams account names (docs/plan/msteams-bots-plan.md 4.2 step 3), and the
# Bot Framework hosts in the egress allowlist (spoke_egress_teams). The account and the routes stay in the overlay.
TEAMS_SECRET_KEYS = (
    "TENANT_MSTEAMS_APP_ID",
    "TENANT_MSTEAMS_APP_PASSWORD",
    "TENANT_MSTEAMS_TENANT_ID",
)
# JWKS and token service (login.botframework.com), the connector API replies go to (smba.trafficmanager.net); without
# them the bot validates nothing and stays silent (legacy incident 2026-09-14). login.microsoftonline.com is in the
# template's microsoft-graph class.
TEAMS_EGRESS_HOSTS = [".botframework.com", "smba.trafficmanager.net"]
# Spoke-base triad (packs/spoke-base/defaults/agents.local.json5). The chart unions this floor with
# specialists main creates, so a new seat still needs no fleet pull request.
SPOKE_CORE_SEATS = ("main", "engineering", "reviewer")
# Open DM/group defaults for a Teams spoke. "*" on a SingleTenant bot admits every
# user in that bot's Entra directory, not just one spoke's users.
TEAMS_ACCESS_POLICY_KEYS = ("dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom")
TEAMS_OPEN_ACCESS_POLICY = {
    "dmPolicy": "open",
    "allowFrom": ["*"],
    "groupPolicy": "open",
    "groupAllowFrom": ["*"],
}


def spoke_teams(c: Ctx, t: dict) -> bool:
    if not t.get("teams"):
        return False
    if t["slug"] not in (c.o.get("teams_manifest_inputs") or {}):
        raise InputError(
            f"tenant {t['slug']} answers teams: true but output teams_manifest_inputs has no bot for it: "
            f"set entra_tenants.{t['slug']}.teams_bot = true in terraform.tfvars and apply"
        )
    return True


def spoke_teams_access_policy(c: Ctx, slug: str) -> dict:
    """DM/group policy keys for a Teams spoke.

    Open defaults are written only when the caller marks the spoke as new
    (`new-fleet.py --new-spokes` for a new fleet, or `--new-spoke <slug>`
    when adding that spoke to an existing fleet) and the spoke values file
    does not already exist. With no explicit new-spoke signal, the open
    defaults are left out. An existing spoke keeps whatever access keys its
    generated block already has. That leaves a restrictive flat overlay,
    including a converted spoke's pairing or allowlist policy, in force:
    sibling keys beside the overlay $include win, so writing open defaults
    on re-render or adoption would widen access.
    """
    previous = c.spoke_blocks.get(slug) or {}

    def mapping(value, path):
        if value in (None, {}):
            return {}
        if not isinstance(value, dict):
            raise InputError(
                f"spokes/{slug}/values.yaml: {path} is not a mapping; "
                "set the Teams DM and group policy explicitly"
            )
        return value

    gateway = mapping(previous.get("gateway"), "gateway")
    overrides = mapping(
        gateway.get("baseConfigOverrides"), "gateway.baseConfigOverrides"
    )
    channels = mapping(
        overrides.get("channels"), "gateway.baseConfigOverrides.channels"
    )
    prev_ms = mapping(
        channels.get("msteams"),
        "gateway.baseConfigOverrides.channels.msteams",
    )
    kept = {k: prev_ms[k] for k in TEAMS_ACCESS_POLICY_KEYS if k in prev_ms}
    if kept:
        return kept
    marked_new = c.new_spokes and (
        c.new_spoke_slugs is None or slug in c.new_spoke_slugs
    )
    if slug in c.spoke_files or not marked_new:
        return {}
    return {
        "dmPolicy": TEAMS_OPEN_ACCESS_POLICY["dmPolicy"],
        "allowFrom": list(TEAMS_OPEN_ACCESS_POLICY["allowFrom"]),
        "groupPolicy": TEAMS_OPEN_ACCESS_POLICY["groupPolicy"],
        "groupAllowFrom": list(TEAMS_OPEN_ACCESS_POLICY["groupAllowFrom"]),
    }


def spoke_media_fallback(c: Ctx, slug: str) -> bool:
    """Channel-image fallback is on only when both tenant-wide bot reads are requested."""
    flags = (c.o.get("entra_spoke_bot_read_flags") or {}).get(slug) or {}
    return bool(flags.get("bot_files_read_all_enabled")) and bool(
        flags.get("bot_chat_read_all_enabled")
    )


def spoke_egress_teams(c: Ctx, t: dict) -> list[dict] | None:
    """The egress-allowlist.yaml block `teams` (items appended to egress.allowlist); None renders it empty."""
    return (
        [{"class": "microsoft-teams", "hosts": list(TEAMS_EGRESS_HOSTS)}]
        if spoke_teams(c, t)
        else None
    )


def spoke_values(c: Ctx, t: dict) -> dict:
    o, slug = c.o, t["slug"]
    ns = f"spoke-{slug}"
    values = {
        "slug": slug,
        "profile": t.get("profile") or "standard",
        "chartVersion": c.chart("axle-spoke"),
        **(
            {"signedAdoptionRelease": c.release}
            if isinstance(c.release, str)
            and SIGNED_ADOPTION_RELEASE_RE.match(c.release)
            else {}
        ),
        "cloud": {"provider": "azure"},
        "tenant": {
            "displayName": t["displayName"],
            "hostname": c.tenant_host(t),
            "azure": {
                "clientId": c.wib(ns, "sidecar"),
                "pulseClientId": c.wib(ns, "pulse"),
            },
        },
        "secrets": {
            "azure": {
                "vaultUrl": o["tenant_key_vault_uris"][slug],
                "tenantId": o["tenant_id"],
                "clientId": c.wib(ns, "external-secrets"),
            }
        },
        "edge": c.edge_values(),
        "gateway": {"trustedProxies": c.edge_cidrs},
        "network": {
            "database": c.db_network(),
            "azureApis": {"cidrs": c.azure_api_cidrs},
            "apiServer": {"cidrs": c.api_server, "kubeApiserverEntity": True},
        },
        "platform": {"keycloak": {"url": c.keycloak_url()}},
        "sidecar": {"enabled": True, "backupBucket": c.container(slug, "backups")},
        "images": spoke_images(c),
        "storage": {"className": AZURE_STORAGE_CLASS},
        "budgets": {
            "monthlyUsd": t.get("monthlyUsd", 200),
            "softAlertPercent": 80,
            "hardStop": False,
            "maxPersonas": 5,
        },
    }
    if spoke_teams(c, t):
        values["secrets"]["extra"] = list(TEAMS_SECRET_KEYS)
        values["gateway"]["channels"] = {"msteams": {"enabled": True}}
        values["gateway"]["extraEnv"] = [
            {
                "name": k,
                "valueFrom": {"secretKeyRef": {"name": "gateway-tokens", "key": k}},
            }
            for k in TEAMS_SECRET_KEYS
        ]
        # Channel images can arrive as SharePoint references with no bytes (#1234).
        # The fallback stays off unless both tenant-wide bot reads are on for this spoke.
        # An @mention of the spoke bot in a channel wakes main in a thread. Bindings stay
        # in the overlay. Open DM/group defaults are written only on first generation:
        # "*" on a SingleTenant bot admits every user in that bot's Entra directory, not
        # just one spoke's users, matching the hub policy. Tighten with
        # msteams.accounts.default in accounts.local.json5 (allowlist plus the Entra
        # object ids). Flat overlay keys cannot tighten once the base defaults are set.
        msteams = {
            "graphMediaFallback": spoke_media_fallback(c, slug),
            "requireMention": True,
            "replyStyle": "thread",
        }
        msteams.update(spoke_teams_access_policy(c, slug))
        values["gateway"]["baseConfigOverrides"] = {"channels": {"msteams": msteams}}
    if slug in mcp_servers(c).get("planka", []):
        # The tenant pack grants main planka-main/*. The client is the sidecar JWT proxy (#1223).
        values["gateway"]["mcpPersonaClients"] = {
            "enabled": True,
            "servers": ["planka"],
            "personas": ["main"],
        }
    _azure_models(c, values)
    values["gateway"]["agents"] = {
        "agentToAgent": {"enabled": True, "allow": list(SPOKE_CORE_SEATS)},
        "sessionsVisibility": "all",
    }
    if "rag-api" in (t.get("modules") or []):
        # The tenant's document search (docs/runbooks/agent-memory.md section 4): mcp.servers.rag through the rag-mcp
        # shim baked into the gateway image, RAG_URL http://rag-api.spoke-<slug>.svc:8100 and tenant--RAG-API-TOKEN
        # (the token the module already reads) in gateway-tokens. Previously nothing was rendered: when a spoke runs
        # rag-api and its indexer, the pack grants main rag__rag_search, and the gateway logged it as an unknown tool.
        values["gateway"].setdefault("memory", {})["rag"] = {"enabled": True}
    # The tenant's own pack (agent-packs tenants/<slug> or tenants/<customer>/<slug>, named tenant-<slug> as on
    # the GKE fleet) when the release carries one, else spoke-base (U17: a tenant with its own pack in the
    # release was rendered on spoke-base).
    packs = c.p.get("packs") or {}
    pack_key = tenant_pack_key(c, slug, packs)
    name, pack = (
        (f"tenant-{slug}", packs[pack_key])
        if pack_key
        else ("spoke-base", packs.get("spoke-base"))
    )
    if pack:
        values["pack"] = {
            "name": name,
            "version": str(pack["version"]),
            "image": pack["image"],
            "plugins": list(PACK_PLUGINS),
        }
    return values


def _azure_models(c: Ctx, values: dict) -> None:
    """Gateway model menu, memory index and compaction model on the Azure catalog's aliases (plan unit A10): the
    chart defaults name Vertex models (text-embedding-005, gemini-2.5-flash) the Azure proxy does not serve."""
    g = gateway_models(c)
    if g:
        values["gateway"].update(g)
    prof = profile_compaction(c)
    if prof:
        values["profiles"] = prof


# Pulse console link-outs (pulse.config.serviceUrls -> <ID>_URL, services/pulse/lib/nav.ts) for the tenant's modules
# with a web surface. The ids are the console's: boards, crm, books, chat and threads are the primary menu (unset, they
# render "not enabled"), esign and docs land under Other. Only boards was rendered before, so spoke Pulse showed
# CRM and Books as not enabled while both modules ran. site links the production host (www.<tenant
# host>, modules/site _site.tpl), not the dev preview.
PULSE_SERVICE_IDS = {
    "planka": "boards",
    "twenty": "crm",
    "akaunting": "books",
    "open-webui": "chat",
    "mattermost": "threads",
    "documenso": "esign",
    "docs": "docs",
}


def spoke_pulse_values(c: Ctx, t: dict) -> dict:
    slug = t["slug"]
    mods = t.get("modules") or []
    urls = {
        sid: f"https://{c.module_host(slug, m)}"
        for m, sid in PULSE_SERVICE_IDS.items()
        if m in mods
    }
    if "site" in mods:
        urls["site"] = f"https://www.{c.tenant_host(t)}"
    cfg = {"realm": f"client-{slug}"}
    if spoke_teams(c, t):
        # Admin -> Integrations: the Teams package download (runbook step 3) is behind FEATURE_INTEGRATIONS.
        cfg["featureFlags"] = {"integrations": True}
    cfg.update(
        {
            "dashboardsBucket": c.container(slug, "dashboards"),
            "datasetsBucket": c.container(slug, "datasets"),
            "docsBucket": c.container(slug, "docs"),
        }
    )
    if urls:
        cfg["serviceUrls"] = urls
    return {
        "pulse": {
            "enabled": True,
            "hostname": f"{slug}-pulse.{c.domain}",
            "config": cfg,
        }
    }


def module_entry(c: Ctx, t: dict, m: str) -> dict:
    o, slug = c.o, t["slug"]
    ns = f"spoke-{slug}"
    v = {
        "tenant": {"azure": {"clientId": c.wib(ns, f"module-{m}")}},
        "secrets": {"azure": {"tenantId": o["tenant_id"]}},
        "network": {"azureApis": {"cidrs": c.azure_api_cidrs}},
    }
    if m in MODULE_HOST:
        v["module"] = {"hostname": c.module_host(slug, m)}
    db = MODULE_DB.get(m)
    if db == "postgres":
        v["database"] = {"host": o["postgres_fqdn"], "sslCa": o["postgres_ca_bundle"]}
        v["network"]["database"] = c.db_network(("postgres",))
    elif db == "mysql":
        if not c.mysql:
            raise InputError(
                f"tenant {slug} opts into akaunting, but mysql_fqdn is null (set mysql_enabled in Terraform)"
            )
        v["database"] = {"host": o["mysql_fqdn"], "sslCa": o["mysql_ca_bundle"]}
        v["network"]["database"] = c.db_network(("mysql",))
    tools = c.image("module-tools", required=False)
    if tools:
        v["tools"] = {"image": tools}
    own = c.image(m, required=False)
    if own and m in ("rag-api", "akaunting"):
        v["image"] = own
    if m == "rag-api":
        # The indexer, connectors and eval CronJobs run rag-indexer, the parse sidecar runs parse; the charts' registry
        # host is a placeholder the admission policy rejects (U17: "eval=registry.example.com/axle/rag-indexer@...").
        for key, name in (("indexerImage", "rag-indexer"), ("parseImage", "parse")):
            ref = c.image(name, required=False)
            if ref:
                v[key] = ref
    if m == "twenty" and f"{slug}/twenty" in (
        o.get("entra_application_client_ids") or {}
    ):
        host = c.module_host(slug, "twenty")
        v["twenty"] = {
            "auth": {"microsoft": {"enabled": True}},
            "extraEnv": [
                {
                    "name": "AUTH_MICROSOFT_APIS_CALLBACK_URL",
                    "value": f"https://{host}/auth/microsoft-apis/get-access-token",
                }
            ],
        }
    if m == "rag-api":
        # text-embedding-3-large shortened to 1,536 dimensions keeps vector(1536) and its HNSW index (A12 decision);
        # rerank goes to the Cohere deployment when Terraform deploys one, else hybrid search alone (A10b decides).
        v["embedding"] = {
            "model": "text-embedding-3-large",
            "dimensions": 1536,
            "sendDimensions": True,
        }
        v["rerank"] = {
            "provider": "litellm" if role_served(c, "rerank") else "none",
            "model": "rerank",
        }
        if role_served(c, "leaf"):
            v["eval"] = {"seedModel": "leaf"}
        v["indexer"] = {"bucket": c.container(slug, "docs")}
    if m == "planka" and slug in mcp_servers(c).get("planka", []):
        # mcp-planka serves this tenant: the identities hook mints the persona keys it reads (int--planka--<slug>--*).
        v["identities"] = {
            "enabled": True,
            "personas": [p for p in DEFAULT_PERSONAS if p != "coding-agent"],
        }
    if m == "planka" and c.admin_emails:
        # Match tenant_realm's spoke-admins membership. Otherwise the tenant's declared
        # administrators sign in as ordinary Planka users with no shared projects.
        v["humanAdmins"] = {
            "enabled": True,
            "humans": [{"email": e} for e in c.admin_emails],
        }
    if m in ("docs", "site"):
        v[m] = {"bucket": c.container(slug, "docs")}
    # site and docs: the builder image comes from the release like every other image; the charts' registry host is a
    # placeholder the admission policy rejects (U17: "build=registry.example.com/axle/site-builder@...").
    builder = c.image(f"{m}-builder", required=False) if m in ("docs", "site") else None
    if builder:
        v["builder"] = {"image": builder}
    if m in MODULE_STORAGE_KEY:
        _set_storage(v, MODULE_STORAGE_KEY[m])
    return {"name": m, "enabled": True, "values": v}


def spoke_modules(c: Ctx, t: dict) -> dict:
    return {"modules": [module_entry(c, t, m) for m in (t.get("modules") or [])]}


# ---------------------------------------------------------------------------------------------------- repo files


def legacy_pack_bound(c: Ctx, slug: str, packs: dict) -> bool:
    """True when a legacy tenants/<slug> pack is explicitly bound to this fleet's customer."""
    customer = getattr(c, "customer", None)
    if not customer:
        return True
    allow = set(getattr(c, "legacy_tenant_packs", None) or [])
    if slug in allow or f"tenants/{slug}" in allow:
        return True
    entry = packs.get(f"tenants/{slug}") or {}
    return entry.get("customer") == customer


def tenant_pack_key(c: Ctx, slug: str, packs: dict) -> str | None:
    """Pin key of this fleet's pack for <slug>, or None when the release has none.

    With a customer id, tenants/<customer>/<slug> wins. A legacy tenants/<slug> key is used only when
    that pack is explicitly bound to this customer (pin customer or legacyTenantPacks). Otherwise the
    spoke stays on spoke-base. Without a customer id, only the two-segment legacy key is selected.
    """
    customer = getattr(c, "customer", None)
    if customer:
        qualified = f"tenants/{customer}/{slug}"
        if qualified in packs:
            return qualified
        legacy = f"tenants/{slug}"
        if legacy in packs and legacy_pack_bound(c, slug, packs):
            return legacy
        return None
    legacy = f"tenants/{slug}"
    if legacy in packs:
        return legacy
    return None


def own_pack(c: Ctx, name: str) -> bool:
    """A shared pack, or the tenant pack of one of this fleet's tenants: what
    tools/release/import-release.sh --tenants copies, so versions.yaml lists exactly the imported packs. A template's
    release-pins.yaml names every tenant pack of the release; another customer's never reaches the fleet.

    Without a customer id, only two-segment tenants/<slug> names match. With a customer id,
    tenants/<customer>/<slug> matches that customer and slug; a legacy tenants/<slug> pack matches
    only when it is explicitly bound to this customer and no customer-qualified pack exists."""
    if not name.startswith("tenants/"):
        return True
    customer = getattr(c, "customer", None)
    packs = (getattr(c, "p", None) or {}).get("packs") or {}
    parts = name.split("/")
    if not customer:
        return len(parts) == 2 and parts[1] in c.slugs
    if len(parts) == 3:
        return parts[1] == customer and parts[2] in c.slugs
    if len(parts) == 2:
        slug = parts[1]
        if slug not in c.slugs:
            return False
        if f"tenants/{customer}/{slug}" in packs:
            return False
        return legacy_pack_bound(c, slug, packs)
    return False


def versions(c: Ctx) -> dict:
    p = c.p
    return {
        "release": c.release,
        "axle": {
            "registry": c.registry,
            "charts": {k: str(v) for k, v in p["axle"]["charts"].items()},
        },
        "modules": {k: str(v) for k, v in (p.get("modules") or {}).items()},
        "images": dict(p.get("images") or {}),
        "packs": {
            k: {"version": str(v["version"]), "image": v["image"]}
            for k, v in (p.get("packs") or {}).items()
            if own_pack(c, k)
        },
        "upstream": {k: u["version"] for k, u in UPSTREAM.items()},
    }


def roster(c: Ctx) -> dict:
    order = ([c.canary] if c.canary else []) + [s for s in c.slugs if s != c.canary]
    return {"canary": c.canary, "order": order}


def merge_classes(c: Ctx) -> dict:
    fleet = f"{c.org}/{c.repo}"
    a_paths = ["docs/**", "README.md"] + ([f"spokes/{c.canary}/**"] if c.canary else [])
    repos = {
        fleet: {
            "core": [
                "policies/**",
                "bootstrap/**",
                ".github/**",
                "tools/**",
                ".axle-fleet.yaml",
                "CODEOWNERS",
            ],
            "b": [
                "spokes/**",
                "versions.yaml",
                "roster.yaml",
                "hub/**",
                "llm/models.yaml",
                "policies/model-allowlist.yaml",
            ],
            "a": a_paths,
        }
    }
    depth0 = [
        {
            "pattern": "model-catalog-add",
            "repos": [fleet],
            "paths": ["llm/models.yaml", "policies/model-allowlist.yaml"],
            "hunk": "^\\+",
        },
        {
            "pattern": "fleet-pin-bump",
            "repos": [fleet],
            "paths": ["spokes/*/values.yaml", "hub/values.yaml", "versions.yaml"],
            "hunk": "^[+-]\\s*(chartVersion|version|image|digest|tag):\\s*\\S+\\s*$",
        },
        {
            "pattern": "status-note",
            "repos": [fleet],
            "paths": ["docs/status/**"],
            "hunk": "^\\+",
        },
    ]
    packs = c.a["github"].get("packsRepo")
    if packs:
        pr = f"{c.org}/{packs}"
        repos[pr] = {
            "core": [".github/**", "validate-pack.py", "ci/**"],
            "b": ["*/pack.yaml", "*/agents.local.json5*", "*/tools/**"],
            "a": [
                "**/skills/**",
                "**/fixtures/*.eval.yaml",
                "*/personas/**",
                "*/defaults/**",
                "docs/**",
                "**/README.md",
            ],
        }
        depth0.append(
            {
                "pattern": "tool-grant",
                "repos": [pr],
                "paths": ["tenants/*/pack.yaml", "tenants/*/*/pack.yaml"],
                "label": "tool-grant",
                "class": "a",
                "kind": "pack-allow",
                "lines": {
                    "allow": "^\\+\\s+-\\s+([a-z0-9][a-z0-9-]*)/(?:\\*|[a-z0-9_-]+)\\s*$",
                    "version": "^([-+])\\s*version:\\s*(\\d+\\.\\d+\\.\\d+)\\s*$",
                    "note": "^\\+\\s*#\\s*(\\d+\\.\\d+\\.\\d+):\\s*tool-grant\\s+([a-z0-9][a-z0-9-]*)\\s+for\\s+([a-z0-9][a-z0-9-]*)\\s*$",
                },
                "hunk": "^(?:\\+\\s+-\\s+[a-z0-9][a-z0-9-]*/(?:\\*|[a-z0-9_-]+)|\\+\\s*#\\s*\\d+\\.\\d+\\.\\d+:\\s*tool-grant\\s+\\S+\\s+for\\s+\\S+|[-+]\\s*version:\\s*\\d+\\.\\d+\\.\\d+)\\s*$",
            }
        )
    depth0.append(
        {
            "pattern": "tool-grant",
            "repos": [fleet],
            "paths": ["spokes/*/values.yaml"],
            "label": "tool-grant",
            "class": "a",
            "kind": "spoke-pin",
            "lines": {
                "version": "^([-+])\\s*version:\\s*(\\d+\\.\\d+\\.\\d+)\\s*$",
                "image": "^([-+])\\s*image:\\s*(\\S*/packs/\\S*@sha256:[0-9a-f]{64})\\s*$",
            },
            "hunk": "^[+-]\\s*(version|image):\\s*\\S+\\s*$",
        }
    )
    return {"repos": repos, "depth0": depth0}


def delegation_pulls(c: Ctx) -> dict:
    pulls = []
    if c.a["github"].get("packsRepo"):
        pulls.append(
            {
                "repo": f"{c.org}/{c.a['github']['packsRepo']}",
                "paths": ["tenants/*/pack.yaml", "tenants/*/*/pack.yaml"],
            }
        )
    pulls.append({"repo": f"{c.org}/{c.repo}", "paths": ["spokes/*/values.yaml"]})
    return {"pulls": pulls}


def fleet_meta(c: Ctx, hashes: dict, blocks: list[str]) -> dict:
    return {
        "generated": {
            "generator": GENERATOR_VERSION,
            "release": c.release,
            "templateVersion": c.template_version,
            "github": {
                k: v
                for k, v in c.a["github"].items()
                if k in ("org", "fleetRepo", "packsRepo")
            },
            "provider": "azure",
            "profile": c.profile,
            "tenants": c.slugs,
            **({"customer": c.customer} if c.customer else {}),
            **(
                {"legacyTenantPacks": c.legacy_tenant_packs}
                if c.customer and c.legacy_tenant_packs
                else {}
            ),
            "inputs": hashes,
            # What .github/workflows/install.yml and adopt-release.yml address (ids and names, no secret).
            "install": install_facts(c),
            "blocks": blocks,
        }
    }


def install_facts(c: Ctx) -> dict:
    o = c.o
    ids = o.get("identity_client_ids") or {}
    return {
        "tenantId": o["tenant_id"],
        "subscriptionId": o["subscription_id"],
        "namePrefix": o["name_prefix"],
        "resourceGroup": o["resource_group_names"]["platform"],
        "clusterName": o["cluster_name"],
        "acrLoginServer": c.acr,
        "platformVault": o["platform_key_vault_name"],
        "adminVault": o["admin_key_vault_name"],
        "postgresFqdn": o["postgres_fqdn"],
        "postgresAdminLogin": o["postgres_admin_login"],
        "edgeFlavor": c.edge,
        "installerClientId": ids.get("installer", ""),
        "releaseImporterClientId": ids.get("release-importer", ""),
        # tools/install/hub-keys.sh mints one Control API hub-agent token per seat (<seat>:<role>).
        "hubSeats": [f"{s}:{r}" for s, r in hub_seat_roles(c)],
    }


def placeholders(c: Ctx) -> dict[str, str]:
    owners = c.a["github"].get("codeowners") or [f"@{c.org}/hub-admins"]
    return {
        "FLEET_REPO_URL": c.repo_url,
        "FLEET_REVISION": c.revision,
        "GITHUB_ORG": c.org,
        "FLEET_REPO": c.repo,
        "CHARTS_REGISTRY": c.registry,
        "ACR_LOGIN_SERVER": c.acr,
        "DOMAIN": c.domain,
        "RELEASE": c.release,
        "CODEOWNERS": " ".join(owners),
    }


def input_hashes(outputs: dict, answers: dict, pins: dict) -> dict:
    return {
        "outputs": canonical_sha256(outputs),
        "answers": canonical_sha256(answers),
        "pins": canonical_sha256(pins),
    }


def _normalize_graph_app(key: str, raw: dict) -> dict:
    app: dict = {
        "key": str(raw.get("key") or key),
        "displayName": str(raw.get("displayName") or key),
        "appId": str(raw.get("appId") or ""),
        "servicePrincipalObjectId": str(raw.get("servicePrincipalObjectId") or ""),
        "applicationRoles": [
            {"name": str(r["name"]), "id": str(r["id"])}
            for r in (raw.get("applicationRoles") or [])
            if isinstance(r, dict) and r.get("name") and r.get("id")
        ],
        "delegatedScopes": [
            {"name": str(s["name"]), "id": str(s["id"])}
            for s in (raw.get("delegatedScopes") or [])
            if isinstance(s, dict) and s.get("name") and s.get("id")
        ],
        "followUps": [
            {"kind": str(f["kind"]), "name": str(f["name"])}
            for f in (raw.get("followUps") or [])
            if isinstance(f, dict) and f.get("kind") and f.get("name")
        ],
    }
    tenant = raw.get("tenant")
    if isinstance(tenant, str) and tenant:
        app["tenant"] = tenant
    return app


def _graph_permissions_doc(c: Ctx, tenant_slug: str | None) -> dict:
    gp = c.o.get("graph_permissions")
    if not isinstance(gp, dict):
        return {
            "schemaVersion": 1,
            "tenantId": c.o["tenant_id"],
            "adminConsentEnabled": False,
            "apps": [],
        }
    apps_map = gp.get("apps") or {}
    items = []
    for key in sorted(apps_map):
        raw = apps_map[key]
        if not isinstance(raw, dict):
            continue
        if tenant_slug is not None and raw.get("tenant") != tenant_slug:
            continue
        items.append(_normalize_graph_app(key, raw))
    return {
        "schemaVersion": 1,
        "tenantId": str(gp.get("tenantId") or c.o["tenant_id"]),
        "adminConsentEnabled": bool(gp.get("adminConsentEnabled", False)),
        "apps": items,
    }


def hub_graph_permissions(c: Ctx) -> dict:
    """Deployment Microsoft Graph permissions for HubPulse Admin > Integrations (no secrets)."""
    return _graph_permissions_doc(c, None)


def spoke_graph_permissions(c: Ctx, t: dict) -> dict:
    """Spoke Microsoft Graph permissions for Spoke Pulse Admin > Integrations (no secrets)."""
    return _graph_permissions_doc(c, t["slug"])
