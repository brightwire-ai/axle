"""What the suite knows about an installation, read from the fleet checkout (--fleet). The tool carries no tenant
data: tenants, hostnames, realms, brokers, the chat provider, the edge flavour, the registry allowlist and the
image pins all come from here.

Files read (all optional except hub/values.yaml): hub/values.yaml, hub/agents-values.yaml, hub/pulse-values.yaml,
llm/models.yaml (catalog modes and router tiers), roster.yaml, spokes/<slug>/{values,modules,pulse-values}.yaml, bootstrap/values/axle-platform.yaml,
bootstrap/values/*.yaml (image pins only), release-pins.yaml (tools/release/import-release.sh --pins), versions.yaml.
Chart defaults that a fleet may override are restated here with their chart path.
"""

import os
import re

from . import yamlite

DIGEST_REF = re.compile(
    r"^(?P<repo>[a-z0-9][a-z0-9._-]*(?::[0-9]+)?/[A-Za-z0-9._/-]+?)(?::[A-Za-z0-9._-]+)?@(?P<digest>sha256:[0-9a-f]{64})$"
)
HOST_RE = re.compile(
    r"^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$"
)
SLUG_RE = re.compile(r"^[a-z][a-z0-9-]{1,30}[a-z0-9]$")


class FleetError(Exception):
    pass


def _get(d, path, default=None):
    cur = d
    for p in path.split("."):
        if not isinstance(cur, dict) or p not in cur:
            return default
        cur = cur[p]
    return default if cur is None else cur


def object_url(u):
    """A fleet bucket value as an object URL: gs:// or az:// kept, a bare bucket name is gs://<name>."""
    u = str(u or "").strip().rstrip("/")
    return "" if not u else u if "://" in u else f"gs://{u}"


class Fleet:
    def __init__(self, root):
        self.root = os.path.abspath(root)
        if not os.path.isfile(self.path("hub/values.yaml")):
            raise FleetError(
                f"{self.root} is not a fleet checkout (no hub/values.yaml)"
            )
        self.hub = self._load("hub/values.yaml")
        self.hub_agents = self._load("hub/agents-values.yaml")
        self.hub_pulse = self._load("hub/pulse-values.yaml")
        self.roster = self._load("roster.yaml")
        self.catalog = self._load("llm/models.yaml")
        self.platform = self._load("bootstrap/values/axle-platform.yaml")
        self.versions = self._load("versions.yaml")
        self.release_pins = self._load("release-pins.yaml")
        self.spokes = {}
        sdir = self.path("spokes")
        for slug in sorted(os.listdir(sdir)) if os.path.isdir(sdir) else []:
            if not SLUG_RE.match(slug) or not os.path.isdir(os.path.join(sdir, slug)):
                continue
            mods = self._load(f"spokes/{slug}/modules.yaml")
            self.spokes[slug] = {
                "values": self._load(f"spokes/{slug}/values.yaml"),
                "modules": [
                    m for m in (mods.get("modules") or []) if isinstance(m, dict)
                ],
                "pulse": self._load(f"spokes/{slug}/pulse-values.yaml"),
            }

    def path(self, rel):
        return os.path.join(self.root, rel)

    def _load(self, rel):
        p = self.path(rel)
        if not os.path.isfile(p):
            return {}
        try:
            v = yamlite.load_file(p)
        except yamlite.YamlError as e:
            raise FleetError(f"{rel}: {e}") from e
        return v if isinstance(v, dict) else {}

    # ---- model catalog (llm/models.yaml, plan unit A10) ---------------------------------------------------------
    def model_entries(self):
        return {
            str(m["model_name"]): m
            for m in (_get(self.catalog, "proxy_config.model_list") or [])
            if isinstance(m, dict) and m.get("model_name")
        }

    def model_mode(self, name):
        """chat, embedding, rerank, audio_transcription, ... from model_info.mode; None when the fleet does not say."""
        e = self.model_entries().get(name)
        return _get(e, "model_info.mode") if e else None

    def router_tiers(self, name):
        """The aliases a complexity-router entry routes to ([] when the entry is not a router)."""
        e = self.model_entries().get(name) or {}
        tiers = _get(e, "litellm_params.complexity_router_config.tiers") or {}
        return (
            sorted({str(v) for v in tiers.values()}) if isinstance(tiers, dict) else []
        )

    # ---- installation ---------------------------------------------------------------------------------------
    @property
    def provider(self):
        return (
            _get(self.platform, "cloud.provider")
            or _get(self.hub, "cloud.provider")
            or ""
        )

    @property
    def domain(self):
        return _get(self.hub, "domain") or _get(self.platform, "edge.domain") or ""

    @property
    def edge_flavor(self):
        f = _get(self.platform, "edge.flavor") or _get(self.hub, "edge.flavor")
        if f:
            return f
        return "agc" if self.provider == "azure" else "gke"

    @property
    def chat_provider(self):
        """Hub chat transport (axle-hub controlApi.chat.provider, plan unit A11); the default is mattermost."""
        return _get(self.hub, "controlApi.chat.provider") or "mattermost"

    # chart axle-platform tenant.*
    @property
    def ns_prefix(self):
        return _get(self.platform, "tenant.namespacePrefix", "spoke-")

    @property
    def tenant_label(self):
        return _get(self.platform, "tenant.tenantLabelKey", "axle.dev/tenant")

    @property
    def profile_label(self):
        return _get(self.platform, "tenant.profileLabelKey", "axle.dev/profile")

    @property
    def managed_by(self):
        return (
            _get(self.platform, "tenant.managedByLabelKey", "axle.dev/managed-by"),
            _get(self.platform, "tenant.managedByValue", "argo"),
        )

    @property
    def profiles(self):
        return list(
            _get(self.platform, "tenant.profiles", ["lite", "standard", "regulated"])
        )

    @property
    def allowed_registries(self):
        return [
            str(r).rstrip("/")
            for r in (
                _get(self.platform, "admission.imageDigest.allowedRegistries") or []
            )
        ]

    @property
    def platform_store(self):
        """The platform ClusterSecretStore (axle-hub platformSecrets.storeName)."""
        return _get(self.hub, "platformSecrets.storeName", "axle-platform")

    def namespace(self, slug):
        return f"{self.ns_prefix}{slug}"

    def tenants(self):
        """Spokes in roster order, then any spoke directory the roster does not list."""
        order = [s for s in (self.roster.get("order") or []) if isinstance(s, str)]
        return [s for s in order if s in self.spokes] + [
            s for s in self.spokes if s not in order
        ]

    @property
    def canary(self):
        c = self.roster.get("canary")
        return c if c in self.spokes else (self.tenants() or [None])[0]

    def spoke_backups_url(self, slug):
        return object_url(
            _get(self.spokes.get(slug, {}).get("values", {}), "sidecar.backupBucket")
        )

    @property
    def hub_backups_url(self):
        return object_url(_get(self.hub_agents, "sidecar.backupBucket"))

    @property
    def hub_namespace(self):
        """axle-spoke in hub mode deploys into a namespace named after its slug (axle-spoke.namespace)."""
        return self.hub_agents.get("slug") or "hub"

    # ---- edge ---------------------------------------------------------------------------------------------------
    def hostnames(self):
        """Every public hostname the fleet declares: (hostname, where). Keys `hostname` and `hubHostname` anywhere
        in the hub, platform and spoke values, enabled modules' module.hostname, edge.externalHostnames.
        legacyHostnames, controlApi.siteEdge (the custom-domain CNAME target) and disabled modules are left out."""
        out = {}

        def walk(node, where):
            if isinstance(node, dict):
                if node.get("enabled") is False:
                    return
                for k, v in node.items():
                    # siteEdge.hostname is the AGC frontend FQDN customers point custom site domains at (a CNAME
                    # target, not a served host: its TLS handshake is reset; EC, C1).
                    if k in ("legacyHostnames", "database", "db", "siteEdge"):
                        continue
                    if (
                        k in ("hostname", "hubHostname")
                        and isinstance(v, str)
                        and HOST_RE.match(v.lower())
                    ):
                        out.setdefault(v.lower(), f"{where}.{k}")
                    else:
                        walk(v, f"{where}.{k}")
            elif isinstance(node, list):
                for i, v in enumerate(node):
                    walk(v, f"{where}[{i}]")

        walk(self.hub, "hub/values.yaml")
        walk(self.hub_pulse, "hub/pulse-values.yaml")
        walk(self.hub_agents, "hub/agents-values.yaml")
        for h in _get(self.platform, "edge.externalHostnames") or []:
            name = h.get("hostname") if isinstance(h, dict) else h
            if isinstance(name, str) and HOST_RE.match(name.lower()):
                out.setdefault(
                    name.lower(),
                    "bootstrap/values/axle-platform.yaml edge.externalHostnames",
                )
        for slug, s in self.spokes.items():
            walk(s["values"], f"spokes/{slug}/values.yaml")
            walk(s["pulse"], f"spokes/{slug}/pulse-values.yaml")
            for m in s["modules"]:
                if m.get("enabled", True) is False:
                    continue
                walk(
                    m.get("values") or {}, f"spokes/{slug}/modules.yaml {m.get('name')}"
                )
        return sorted(out.items())

    # ---- keycloak -----------------------------------------------------------------------------------------------
    @property
    def keycloak_host(self):
        return _get(self.hub, "keycloak.hostname") or (
            f"auth.{self.domain}" if self.domain else ""
        )

    @property
    def realm_prefix(self):
        return _get(self.hub, "keycloak.realmBootstrap.tenantRealmPrefix", "client-")

    def realms(self):
        """{realm: [expected broker aliases]}: the hub realm and one realm per tenantRealms entry."""
        rb = _get(self.hub, "keycloak.realmBootstrap") or {}

        def brokers(r):
            return sorted(
                i.get("alias") or i.get("providerId")
                for i in (r.get("identityProviders") or [])
                if isinstance(i, dict)
                and i.get("enabled", True) is not False
                and (i.get("alias") or i.get("providerId"))
            )

        out = {}
        if rb.get("hubRealm") is not None or rb:
            out["hub"] = brokers(rb.get("hubRealm") or {})
        for t in rb.get("tenantRealms") or []:
            if isinstance(t, dict) and t.get("slug"):
                out[f"{self.realm_prefix}{t['slug']}"] = brokers(t)
        return out

    # ---- release pins -------------------------------------------------------------------------------------------
    def pinned_images(self):
        """{repository: {digest: [where]}} for every `<repo>[:tag]@sha256:...` string in the fleet values,
        bootstrap values and release-pins.yaml."""
        out = {}

        def walk(node, where):
            if isinstance(node, dict):
                for k, v in node.items():
                    walk(v, f"{where}.{k}")
            elif isinstance(node, list):
                for i, v in enumerate(node):
                    walk(v, f"{where}[{i}]")
            elif isinstance(node, str):
                m = DIGEST_REF.match(node.strip())
                if m:
                    out.setdefault(m["repo"], {}).setdefault(m["digest"], []).append(
                        where
                    )

        walk(self.hub, "hub/values.yaml")
        walk(self.hub_agents, "hub/agents-values.yaml")
        walk(self.hub_pulse, "hub/pulse-values.yaml")
        walk(self.release_pins, "release-pins.yaml")
        bdir = self.path("bootstrap/values")
        for f in sorted(os.listdir(bdir)) if os.path.isdir(bdir) else []:
            if f.endswith(".yaml"):
                walk(self._load(f"bootstrap/values/{f}"), f"bootstrap/values/{f}")
        for slug, s in self.spokes.items():
            walk(s["values"], f"spokes/{slug}/values.yaml")
            walk(s["pulse"], f"spokes/{slug}/pulse-values.yaml")
            walk(
                {m.get("name", "?"): m for m in s["modules"]},
                f"spokes/{slug}/modules.yaml",
            )
        return out
