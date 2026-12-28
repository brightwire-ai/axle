#!/usr/bin/env python3
"""egress-allowlist guard: reject overlapping Squid dstdomain entries and run `squid -k parse`.

Squid refuses to start when a single `dstdomain` ACL contains an entry together with a leading-dot
parent that covers it — for example `auth.example.com` next to `.example.com`, `example.com` next to
`.example.com`, or `.sub.example.com` next to `.example.com` ("ERROR: '...' is a subdomain of '...'").

This guard provides two layers of validation for fleet repositories:

1. Static whole-tree validation (default, PyYAML only): merges each spoke's Helm value files
   (`spokes/<slug>/{values,modules,pulse-values,egress-allowlist}.yaml`) and hub agents
   (`hub/{agents-values,pulse-values}.yaml`), includes chart-injected Azure hosts
   (`login.microsoftonline.com` and `platform.keycloak.url` host when `cloud.provider` is `azure`),
   and fails on malformed entries, empty allowlists when `egress.proxy.enabled: true`, or any
   overlapping `dstdomain` pair (naming both entries).

2. Live `squid -k parse` validation (`--squid-parse`): renders `squid.conf` matching
   `charts/axle-spoke/templates/egress-proxy.yaml` and runs `squid -k parse` using the proxy's
   pinned Squid container image (`--squid-runner docker`, default when Docker is available) or a
   local `squid` binary (`--squid-runner local` / `--squid-bin`). When `--base` and `--head` are
   passed, `squid -k parse` runs only for spokes (and hub agents) whose egress proxy files changed.

Only PyYAML is required for static checks.
Run: python3 ci/egress_allowlist_guard.py [--root .] [--base <ref> --head <ref>] [--squid-parse]
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import yaml

# Must match charts/axle-spoke/values.yaml egress.proxy.image (verified by tools/fleet/tests/test_egress_allowlist_drift.py).
DEFAULT_SQUID_IMAGE = "docker.io/ubuntu/squid@sha256:8a3baed477e2c282ab8aa5edad442f69873246964f225c5c2ae8364b6610963c"
DEFAULT_PROXY_PORT = 3128
DEFAULT_PROXY_PORTS = (80, 443)
DEFAULT_DENIED_CIDRS = (
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "100.64.0.0/10",
    "169.254.0.0/16",
    "127.0.0.0/8",
)
DEFAULT_KEYCLOAK_URL = "https://auth.example.com"
DEFAULT_CONTROL_API_URL = "http://control-api.platform.svc.cluster.local:8080"
DEFAULT_CONTROL_API_PORT = 8080
DEFAULT_BROWSER_PROXY_PORT = 3129
DEFAULT_BROWSER_WEB_ACCESS = "allowlist"
DEFAULT_NAMESPACE_PREFIX = "spoke-"

SPOKE_VALUE_FILES = (
    "values.yaml",
    "modules.yaml",
    "pulse-values.yaml",
    "egress-allowlist.yaml",
)
HUB_VALUE_FILES = ("hub/agents-values.yaml", "hub/pulse-values.yaml")
SPOKE_EGRESS_RE = re.compile(
    r"^spokes/([^/]+)/(egress-allowlist|values|modules|pulse-values)\.yaml$"
)
SQUID_ERR_RE = re.compile(r"(?:^|\|\s+)(?:ERROR|FATAL):")
IMAGE_REF_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[0-9a-f]{64}$")
BROWSE_ALLOWLIST_HOST_RE = re.compile(
    r"^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\Z"
)


def _has_unsafe_token_chars(value: str) -> bool:
    """Return True if `value` contains whitespace or ASCII control characters."""
    return any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def _is_valid_port(value: Any) -> bool:
    return (
        isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= 65535
    )


def is_valid_squid_image(image: Any) -> bool:
    return (
        isinstance(image, str)
        and not _has_unsafe_token_chars(image)
        and bool(IMAGE_REF_RE.fullmatch(image))
    )


def deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    """Merge two YAML mappings with Helm's `-f` semantics (dicts merge recursively; lists/scalars replace)."""
    out = dict(base)
    for k, v in override.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def is_covered_by(child: str, parent: str) -> bool:
    """Return True if Squid `dstdomain` leading-dot entry `parent` covers `child`.

    In Squid's `dstdomain` ACL (src/acl/DomainData.cc), a leading-dot entry `.example.com`
    matches the apex `example.com`, any exact subdomain `auth.example.com`, and any nested
    leading-dot subdomain `.sub.example.com`.
    """
    c = child.lower()
    p = parent.lower()
    if not p.startswith(".") or len(p) <= 1 or c == p:
        return False
    base = p[1:]
    target = c[1:] if c.startswith(".") else c
    return target == base or target.endswith("." + base)


def find_dstdomain_overlaps(
    entries: list[tuple[str, str]],
) -> list[tuple[str, str, str, str]]:
    """Return `(child, child_source, parent, parent_source)` for every overlapping pair."""
    overlaps: list[tuple[str, str, str, str]] = []
    seen: set[tuple[str, str]] = set()
    for i, (a, src_a) in enumerate(entries):
        for b, src_b in entries[i + 1 :]:
            if is_covered_by(a, b):
                key = (a.lower(), b.lower())
                if key not in seen:
                    seen.add(key)
                    overlaps.append((a, src_a, b, src_b))
            elif is_covered_by(b, a):
                key = (b.lower(), a.lower())
                if key not in seen:
                    seen.add(key)
                    overlaps.append((b, src_b, a, src_a))
    return overlaps


def _cloud_provider(values: dict[str, Any]) -> str:
    cloud = values.get("cloud") or {}
    secrets = values.get("secrets") or {}
    provider = (
        (cloud.get("provider") if isinstance(cloud, dict) else None)
        or (secrets.get("provider") if isinstance(secrets, dict) else None)
        or "gcp"
    )
    return str(provider)


def _edge_flavor(values: dict[str, Any], provider: str) -> str:
    edge = values.get("edge") or {}
    flavor = edge.get("flavor") if isinstance(edge, dict) else None
    return str(flavor) if flavor else ("agc" if provider == "azure" else "gke")


def _url_hostname(url: Any) -> str:
    if not isinstance(url, str) or not url.strip():
        return ""
    return urlparse(url).hostname or ""


def collect_effective_hosts(
    values: dict[str, Any], where: str
) -> tuple[list[tuple[str, str]], list[str]]:
    """Extract and validate `(host, source)` entries that enter `acl allowlist dstdomain`."""
    errs: list[str] = []
    egress = values.get("egress")
    if egress is None:
        egress = {}
    elif not isinstance(egress, dict):
        return [], [f"{where}: egress must be a mapping"]

    raw_allowlist = egress.get("allowlist")
    entries: list[tuple[str, str]] = []
    if raw_allowlist is not None:
        if not isinstance(raw_allowlist, list):
            return [], [f"{where}: egress.allowlist must be a list of host classes"]
        for idx, item in enumerate(raw_allowlist):
            if not isinstance(item, dict):
                errs.append(f"{where}: egress.allowlist[{idx}] must be a mapping")
                continue
            cls = item.get("class")
            src = f"class {cls}" if cls else f"egress.allowlist[{idx}]"
            hosts = item.get("hosts")
            if hosts is None:
                continue
            if not isinstance(hosts, list):
                errs.append(f"{where}: {src} hosts must be a list")
                continue
            for h_idx, host in enumerate(hosts):
                if not isinstance(host, str) or not host.strip():
                    errs.append(
                        f"{where}: {src} hosts[{h_idx}] must be a non-empty hostname string"
                    )
                    continue
                if _has_unsafe_token_chars(host):
                    errs.append(
                        f"{where}: {src} host {host!r} contains whitespace or control characters (not a valid Squid dstdomain)"
                    )
                    continue
                if host == ".":
                    errs.append(
                        f"{where}: {src} host '.' is not a valid Squid dstdomain"
                    )
                    continue
                entries.append((host, src))

    if _cloud_provider(values) == "azure":
        entries.append(("login.microsoftonline.com", "chart-injected azure host"))
        platform = values.get("platform") or {}
        kc = platform.get("keycloak") if isinstance(platform, dict) else None
        kc_url = (
            kc.get("url", DEFAULT_KEYCLOAK_URL)
            if isinstance(kc, dict)
            else DEFAULT_KEYCLOAK_URL
        )
        kc_host = _url_hostname(kc_url)
        if kc_host:
            entries.append((kc_host, "chart-injected azure keycloak host"))

    # Deduplicate exact identical strings in order (matches Helm's `$hosts | uniq`).
    deduped: list[tuple[str, str]] = []
    seen_exact: set[str] = set()
    for host, src in entries:
        if host not in seen_exact:
            seen_exact.add(host)
            deduped.append((host, src))
    return deduped, errs


def check_values(values: dict[str, Any], where: str) -> list[str]:
    """Run static validation on merged spoke or hub values."""
    if not isinstance(values, dict):
        return [f"{where}: document must be a mapping"]

    egress = values.get("egress")
    if egress is not None and not isinstance(egress, dict):
        return [f"{where}: egress must be a mapping"]
    egress = egress or {}
    px = egress.get("proxy")
    if px is not None and not isinstance(px, dict):
        return [f"{where}: egress.proxy must be a mapping"]
    px = px or {}

    entries, errs = collect_effective_hosts(values, where)
    seen_lower: dict[str, tuple[str, str]] = {}
    for host, src in entries:
        low = host.lower()
        if low in seen_lower:
            prev_host, prev_src = seen_lower[low]
            errs.append(
                f"{where}: egress allowlist contains case-only duplicate entries {prev_host!r} ({prev_src}) "
                f"and {host!r} ({src}); Squid dstdomain matching is case-insensitive — keep one lowercase entry"
            )
        else:
            seen_lower[low] = (host, src)

    for child, child_src, parent, parent_src in find_dstdomain_overlaps(entries):
        errs.append(
            f"{where}: egress allowlist entry {child!r} ({child_src}) is covered by leading-dot "
            f"parent {parent!r} ({parent_src}); Squid rejects overlapping dstdomain entries in the "
            f"same ACL (ERROR: '{child}' is a subdomain of '{parent}') — remove {child!r} or narrow {parent!r}"
        )

    if px.get("image") is not None and not is_valid_squid_image(px.get("image")):
        errs.append(
            f"{where}: egress.proxy.image must be a digest-pinned image reference (@sha256:<64 hex>) "
            f"with no leading '-' or whitespace, got {px.get('image')!r}"
        )
    if px.get("port") is not None and not _is_valid_port(px.get("port")):
        errs.append(
            f"{where}: egress.proxy.port must be an integer between 1 and 65535, got {px.get('port')!r}"
        )
    if px.get("ports") is not None:
        if not isinstance(px.get("ports"), list):
            errs.append(f"{where}: egress.proxy.ports must be a list")
        else:
            for idx, p in enumerate(px["ports"]):
                if not _is_valid_port(p):
                    errs.append(
                        f"{where}: egress.proxy.ports[{idx}] must be an integer between 1 and 65535, got {p!r}"
                    )
    if px.get("deniedCidrs") is not None:
        if not isinstance(px.get("deniedCidrs"), list):
            errs.append(f"{where}: egress.proxy.deniedCidrs must be a list")
        else:
            for idx, cidr in enumerate(px["deniedCidrs"]):
                if (
                    not isinstance(cidr, str)
                    or not cidr
                    or _has_unsafe_token_chars(cidr)
                ):
                    errs.append(
                        f"{where}: egress.proxy.deniedCidrs[{idx}] must be a non-empty string with no whitespace or control characters"
                    )

    tenant = values.get("tenant")
    if isinstance(tenant, dict) and tenant.get("namespacePrefix") is not None:
        ns_prefix = tenant.get("namespacePrefix")
        if not isinstance(ns_prefix, str) or _has_unsafe_token_chars(ns_prefix):
            errs.append(
                f"{where}: tenant.namespacePrefix must be a string with no whitespace or control characters"
            )

    gw = values.get("gateway")
    bw = gw.get("browser") if isinstance(gw, dict) else None
    if isinstance(bw, dict) and bw.get("proxyPort") is not None:
        if not _is_valid_port(bw.get("proxyPort")):
            errs.append(
                f"{where}: gateway.browser.proxyPort must be an integer between 1 and 65535, got {bw.get('proxyPort')!r}"
            )
    if isinstance(bw, dict) and bw.get("browseAllowlist") is not None:
        browse_extra = bw.get("browseAllowlist")
        if not isinstance(browse_extra, list):
            errs.append(
                f"{where}: gateway.browser.browseAllowlist must be a list of exact hostnames"
            )
        else:
            for idx, host in enumerate(browse_extra):
                if not isinstance(host, str) or not BROWSE_ALLOWLIST_HOST_RE.match(
                    host
                ):
                    errs.append(
                        f"{where}: gateway.browser.browseAllowlist[{idx}] ({host!r}) must be an exact hostname (no wildcards, no IP literals)"
                    )

    pulse = values.get("pulse")
    if isinstance(pulse, dict) and pulse.get("hostname") is not None:
        phost = pulse.get("hostname")
        if not isinstance(phost, str) or _has_unsafe_token_chars(phost):
            errs.append(
                f"{where}: pulse.hostname must be a string with no whitespace or control characters"
            )

    platform = values.get("platform")
    ctrl = platform.get("controlApi") if isinstance(platform, dict) else None
    if isinstance(ctrl, dict) and ctrl.get("port") is not None:
        if not _is_valid_port(ctrl.get("port")):
            errs.append(
                f"{where}: platform.controlApi.port must be an integer between 1 and 65535, got {ctrl.get('port')!r}"
            )

    if px.get("enabled") is True:
        if not entries and not errs:
            errs.append(
                f"{where}: egress.proxy.enabled needs at least one host in egress.allowlist"
            )
        if px.get("controlApi") is True:
            ctrl_url = (
                ctrl.get("url", DEFAULT_CONTROL_API_URL)
                if isinstance(ctrl, dict)
                else DEFAULT_CONTROL_API_URL
            )
            ctrl_host = _url_hostname(ctrl_url)
            if not ctrl_host or _has_unsafe_token_chars(ctrl_host):
                errs.append(
                    f"{where}: egress.proxy.controlApi requires platform.controlApi.url to include a valid host"
                )
    return errs


def squid_image_for(values: dict[str, Any], override: str | None = None) -> str:
    if override is not None:
        if not is_valid_squid_image(override):
            raise ValueError(
                f"invalid --squid-image {override!r}: must be digest-pinned (@sha256:<64 hex>) with no leading '-' or whitespace"
            )
        return override
    egress = values.get("egress") or {}
    px = egress.get("proxy") if isinstance(egress, dict) else None
    img = px.get("image") if isinstance(px, dict) else None
    if img is None:
        return DEFAULT_SQUID_IMAGE
    if not is_valid_squid_image(img):
        raise ValueError(
            f"invalid egress.proxy.image {img!r}: must be digest-pinned (@sha256:<64 hex>) with no leading '-' or whitespace"
        )
    return img


def render_squid_conf(values: dict[str, Any], slug: str, hub: bool = False) -> str:
    """Render `squid.conf` byte-identical to `charts/axle-spoke/templates/egress-proxy.yaml`."""
    egress = values.get("egress") or {}
    if not isinstance(egress, dict):
        raise ValueError("egress must be a mapping")
    px = egress.get("proxy") or {}
    if not isinstance(px, dict):
        raise ValueError("egress.proxy must be a mapping")
    tenant = values.get("tenant") if isinstance(values.get("tenant"), dict) else {}
    hub_cfg = values.get("hub") if isinstance(values.get("hub"), dict) else {}
    is_hub = hub or bool(hub_cfg.get("enabled"))
    ns_prefix = tenant.get("namespacePrefix", DEFAULT_NAMESPACE_PREFIX)
    if not isinstance(ns_prefix, str) or _has_unsafe_token_chars(ns_prefix):
        raise ValueError(
            "tenant.namespacePrefix must be a string with no whitespace or control characters"
        )
    if not isinstance(slug, str) or not slug or _has_unsafe_token_chars(slug):
        raise ValueError(
            "tenant slug must be a non-empty string with no whitespace or control characters"
        )
    ns = slug if is_hub else f"{ns_prefix}{slug}"

    provider = _cloud_provider(values)
    flavor = _edge_flavor(values, provider)
    entries, errs = collect_effective_hosts(values, f"spokes/{slug}")
    if errs:
        raise ValueError("; ".join(errs))
    hosts = [h for h, _ in entries]
    if not hosts:
        raise ValueError(
            "egress.proxy.enabled needs at least one host in egress.allowlist "
            "(fleet spokes/<slug>/egress-allowlist.yaml)"
        )

    platform = values.get("platform") or {}
    kc = (platform.get("keycloak") or {}) if isinstance(platform, dict) else {}
    kc_host = ""
    if provider == "azure":
        kc_host = _url_hostname(kc.get("url", DEFAULT_KEYCLOAK_URL))
        if kc_host and _has_unsafe_token_chars(kc_host):
            raise ValueError(
                "platform.keycloak.url host contains whitespace or control characters"
            )
    kc_in_cluster_raw = kc.get("inCluster")
    kc_in_cluster = bool(
        kc_host
        and ((provider == "azure") if kc_in_cluster_raw is None else kc_in_cluster_raw)
    )

    gw = values.get("gateway") or {}
    bw = (gw.get("browser") or {}) if isinstance(gw, dict) else {}
    images = values.get("images") or {}
    browser = bool(
        bw.get("enabled", True)
        and px.get("enabled", False)
        and (images.get("browser") if isinstance(images, dict) else "")
    )

    pulse = values.get("pulse") or {}
    pulse_enabled = bool(pulse.get("enabled")) if isinstance(pulse, dict) else False
    raw_pulse_host = pulse.get("hostname") if isinstance(pulse, dict) else None
    if raw_pulse_host is not None and (
        not isinstance(raw_pulse_host, str) or _has_unsafe_token_chars(raw_pulse_host)
    ):
        raise ValueError(
            "pulse.hostname must be a string with no whitespace or control characters"
        )
    pulse_host = raw_pulse_host or ""
    pulse_in_cluster_raw = pulse.get("inCluster") if isinstance(pulse, dict) else None
    pulse_in_cluster = bool(
        browser
        and pulse_enabled
        and pulse_host
        and (
            (provider == "azure" and flavor == "ngf")
            if pulse_in_cluster_raw is None
            else pulse_in_cluster_raw
        )
    )

    port = px["port"] if px.get("port") is not None else DEFAULT_PROXY_PORT
    if not _is_valid_port(port):
        raise ValueError(f"egress.proxy.port must be an integer 1..65535, got {port!r}")
    ports = px["ports"] if px.get("ports") is not None else list(DEFAULT_PROXY_PORTS)
    if not isinstance(ports, list) or not all(_is_valid_port(p) for p in ports):
        raise ValueError("egress.proxy.ports must be a list of integers 1..65535")
    denied_cidrs = (
        px["deniedCidrs"]
        if px.get("deniedCidrs") is not None
        else list(DEFAULT_DENIED_CIDRS)
    )
    if not isinstance(denied_cidrs, list) or not all(
        isinstance(c, str) and bool(c) and not _has_unsafe_token_chars(c)
        for c in denied_cidrs
    ):
        raise ValueError(
            "egress.proxy.deniedCidrs must be a list of non-empty strings with no whitespace or control characters"
        )

    lines = [
        "# Generated by axle-spoke from egress.allowlist; edit the fleet allowlist, not this file.",
        f"http_port {port}",
    ]
    if browser:
        browse_port = (
            bw["proxyPort"]
            if bw.get("proxyPort") is not None
            else DEFAULT_BROWSER_PROXY_PORT
        )
        if not _is_valid_port(browse_port):
            raise ValueError(
                f"gateway.browser.proxyPort must be an integer 1..65535, got {browse_port!r}"
            )
        lines.append(f"http_port {browse_port} name=browse")
    lines.extend(
        [
            "pid_filename /tmp/squid.pid",
            "coredump_dir /tmp",
            "netdb_filename none",
            "pinger_enable off",
            "cache deny all",
            "cache_mem 8 MB",
            "access_log stdio:/dev/stdout",
            "cache_log /dev/stderr",
            "cache_store_log none",
            "logfile_rotate 0",
            "shutdown_lifetime 3 seconds",
            f"visible_hostname egress-proxy.{ns}",
            "forwarded_for delete",
            "via off",
            "acl ssl_ports port 443",
            f"acl safe_ports port {' '.join(str(p) for p in ports)}",
            "acl CONNECT method CONNECT",
            f"acl denied_dst dst {' '.join(str(c) for c in denied_cidrs)}",
        ]
    )
    for host in hosts:
        lines.append(f"acl allowlist dstdomain {host}")

    if px.get("controlApi"):
        ctrl = (platform.get("controlApi") or {}) if isinstance(platform, dict) else {}
        ctrl_host = _url_hostname(ctrl.get("url", DEFAULT_CONTROL_API_URL))
        if not ctrl_host or _has_unsafe_token_chars(ctrl_host):
            raise ValueError(
                "egress.proxy.controlApi requires platform.controlApi.url to include a valid host"
            )
        ctrl_port = (
            ctrl["port"] if ctrl.get("port") is not None else DEFAULT_CONTROL_API_PORT
        )
        if not _is_valid_port(ctrl_port):
            raise ValueError(
                f"platform.controlApi.port must be an integer 1..65535, got {ctrl_port!r}"
            )
        lines.extend(
            [
                f"acl ctrlapi_host dstdomain {ctrl_host}",
                f"acl ctrlapi_port port {ctrl_port}",
                f"acl main_port localport {port}",
                "http_access allow !CONNECT main_port ctrlapi_host ctrlapi_port",
            ]
        )

    lines.extend(
        [
            "http_access deny !safe_ports",
            "http_access deny CONNECT !ssl_ports",
        ]
    )

    if kc_in_cluster:
        lines.extend(
            [
                "# Keycloak's public hostname resolves to its in-cluster Service (split-horizon DNS): CONNECT on 443 only.",
                f"acl keycloak_in_cluster dstdomain {kc_host}",
                "http_access allow CONNECT keycloak_in_cluster",
            ]
        )
    if browser:
        lines.append("acl browse_port myportname browse")
    if pulse_in_cluster:
        lines.extend(
            [
                "# Pulse's public hostname resolves to the in-cluster NGF edge Service (split-horizon DNS): browse CONNECT on 443 only.",
                f"acl pulse_in_cluster dstdomain {pulse_host}",
                "http_access allow browse_port CONNECT pulse_in_cluster",
            ]
        )

    lines.append("http_access deny denied_dst")

    raw_browse_extra = bw.get("browseAllowlist")
    if raw_browse_extra is None:
        raw_browse_extra = []
    if not isinstance(raw_browse_extra, list):
        raise ValueError(
            "gateway.browser.browseAllowlist must be a list of exact hostnames"
        )
    browse_extra: list[str] = []
    for host in raw_browse_extra:
        if not isinstance(host, str) or not BROWSE_ALLOWLIST_HOST_RE.match(host):
            raise ValueError(
                f"gateway.browser.browseAllowlist: {host!r} must be an exact hostname (no wildcards, no IP literals)"
            )
        if host not in browse_extra:
            browse_extra.append(host)

    web_access = bw.get("webAccess") or DEFAULT_BROWSER_WEB_ACCESS
    if browser and web_access == "open":
        lines.append("http_access allow browse_port")
    elif browser and ((pulse_enabled and pulse_host) or browse_extra):
        if pulse_enabled and pulse_host:
            lines.extend(
                [
                    "# Allowlist mode: the browse port still reaches this tenant's own Pulse host (and nothing else beyond the",
                    "# allowlist and browseAllowlist), so the hub-admin Pulse render (MS11, control-api pulserender.js) can load it.",
                    f"acl own_pulse dstdomain {pulse_host}",
                    "http_access allow browse_port own_pulse",
                ]
            )
        if browse_extra:
            lines.append(
                "# browseAllowlist is the browse port only. The gateway proxy port stays on egress.allowlist."
            )
            for host in browse_extra:
                lines.append(f"acl browse_extra dstdomain {host}")
            lines.append("http_access allow browse_port browse_extra")

    lines.extend(
        [
            "http_access allow allowlist",
            "http_access deny all",
        ]
    )
    return "\n".join(lines) + "\n"


def _resolve_runner(runner: str, squid_bin: str | None) -> tuple[str, str | None]:
    if runner == "local" or (runner == "auto" and squid_bin):
        exe = squid_bin or shutil.which("squid")
        return "local", exe
    if runner == "docker":
        return "docker", shutil.which("docker")
    # auto without explicit --squid-bin: prefer docker (exact proxy image), then local squid.
    docker_exe = shutil.which("docker")
    if docker_exe:
        return "docker", docker_exe
    return "local", shutil.which("squid")


def run_squid_parse(
    conf_text: str,
    image: str,
    where: str,
    runner: str = "auto",
    squid_bin: str | None = None,
) -> list[str]:
    """Validate rendered `squid.conf` via `squid -k parse` (Docker proxy image or local binary)."""
    mode, exe = _resolve_runner(runner, squid_bin)
    if mode == "docker" and not is_valid_squid_image(image):
        return [
            f"{where}: invalid Squid image {image!r}: must be digest-pinned (@sha256:<64 hex>) with no leading '-' or whitespace"
        ]
    if not exe:
        if runner == "docker":
            return [
                f"{where}: squid -k parse requested with --squid-runner docker, but 'docker' is not on PATH"
            ]
        if runner == "local":
            return [
                f"{where}: squid -k parse requested with --squid-runner local, but 'squid' binary was not found"
            ]
        return [
            f"{where}: squid -k parse requested, but neither 'docker' nor 'squid' is available on PATH"
        ]

    with tempfile.TemporaryDirectory(prefix="axle-squid-parse-") as td:
        os.chmod(td, 0o755)
        conf_path = Path(td) / "squid.conf"
        conf_path.write_text(conf_text, encoding="utf-8")
        os.chmod(conf_path, 0o644)

        if mode == "docker":
            cmd = [
                "docker",
                "run",
                "--rm",
                "--network=none",
                "--user",
                "1000:1000",
                "--read-only",
                "--tmpfs",
                "/tmp:rw,mode=1777",
                "--tmpfs",
                "/run:rw,mode=1777",
                "--tmpfs",
                "/dev/shm:rw,mode=1777",
                "--entrypoint",
                "squid",
                "-v",
                f"{td}:/etc/squid-axle:ro",
                image,
                "-k",
                "parse",
                "-f",
                "/etc/squid-axle/squid.conf",
            ]
        else:
            cmd = [exe, "-k", "parse", "-f", str(conf_path)]

        proc = subprocess.run(cmd, capture_output=True, text=True)

    combined = "\n".join(
        part for part in (proc.stdout.strip(), proc.stderr.strip()) if part
    )
    err_lines = [
        line.strip() for line in combined.splitlines() if SQUID_ERR_RE.search(line)
    ]
    if proc.returncode != 0 or err_lines:
        detail_lines = err_lines or [
            line.strip() for line in combined.splitlines() if line.strip()
        ]
        summary = " | ".join(detail_lines[-8:]) if detail_lines else "no output"
        return [
            f"{where}: squid -k parse failed (exit {proc.returncode}, runner={mode}): {summary}"
        ]
    return []


def _parse_yaml_mapping(raw: str | None, path: str) -> tuple[dict[str, Any], list[str]]:
    if raw is None or not raw.strip():
        return {}, []
    try:
        doc = yaml.safe_load(raw)
    except yaml.YAMLError as exc:
        return {}, [f"{path}: not valid YAML ({exc})"]
    if doc is None:
        return {}, []
    if not isinstance(doc, dict):
        return {}, [f"{path}: must be a YAML mapping"]
    return doc, []


def _load_target_from_fs(
    root: Path, rel_files: tuple[str, ...]
) -> tuple[dict[str, Any], list[str], bool]:
    merged: dict[str, Any] = {}
    errs: list[str] = []
    found_any = False
    for rel in rel_files:
        p = root / rel
        if not p.is_file():
            continue
        found_any = True
        doc, file_errs = _parse_yaml_mapping(p.read_text(encoding="utf-8"), rel)
        errs.extend(file_errs)
        merged = deep_merge(merged, doc)
    return merged, errs, found_any


def _git(root: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(root), *args],
        check=True,
        capture_output=True,
        text=True,
    ).stdout


def _git_show(root: Path, ref: str, rel_path: str) -> str | None:
    proc = subprocess.run(
        ["git", "-C", str(root), "show", f"{ref}:{rel_path}"],
        capture_output=True,
        text=True,
    )
    return proc.stdout if proc.returncode == 0 else None


def _load_target_from_git(
    root: Path, ref: str, rel_files: tuple[str, ...]
) -> tuple[dict[str, Any], list[str], bool]:
    merged: dict[str, Any] = {}
    errs: list[str] = []
    found_any = False
    for rel in rel_files:
        raw = _git_show(root, ref, rel)
        if raw is None:
            continue
        found_any = True
        doc, file_errs = _parse_yaml_mapping(raw, rel)
        errs.extend(file_errs)
        merged = deep_merge(merged, doc)
    return merged, errs, found_any


def _should_squid_parse(
    values: dict[str, Any], allowlist_changed: bool = False
) -> bool:
    egress = values.get("egress") or {}
    if not isinstance(egress, dict):
        return False
    px = egress.get("proxy") or {}
    enabled = px.get("enabled") if isinstance(px, dict) else None
    if enabled is False:
        return False
    if enabled is True:
        return True
    if allowlist_changed:
        entries, errs = collect_effective_hosts(values, "egress")
        return not errs and bool(entries)
    return False


def _validate_target(
    slug: str,
    is_hub: bool,
    values: dict[str, Any],
    load_errs: list[str],
    where: str,
    squid_parse: bool,
    allowlist_changed: bool,
    runner: str,
    squid_image: str | None,
    squid_bin: str | None,
) -> tuple[list[str], bool]:
    errs = list(load_errs)
    if errs:
        return errs, False
    static_errs = check_values(values, where)
    errs.extend(static_errs)
    if errs or not squid_parse or not _should_squid_parse(values, allowlist_changed):
        return errs, False
    try:
        conf = render_squid_conf(values, slug=slug, hub=is_hub)
        image = squid_image_for(values, override=squid_image)
    except ValueError as exc:
        return [f"{where}: {exc}"], False
    parse_errs = run_squid_parse(
        conf,
        image=image,
        where=where,
        runner=runner,
        squid_bin=squid_bin,
    )
    return parse_errs, True


def check_tree(
    root: Path,
    squid_parse: bool = False,
    runner: str = "auto",
    squid_image: str | None = None,
    squid_bin: str | None = None,
) -> list[str]:
    """Validate every spoke and hub agents egress allowlist under `root`."""
    errs: list[str] = []
    spokes_dir = root / "spokes"
    if spokes_dir.is_dir():
        for d in sorted(spokes_dir.iterdir()):
            if not d.is_dir():
                continue
            slug = d.name
            rel_files = tuple(f"spokes/{slug}/{f}" for f in SPOKE_VALUE_FILES)
            values, load_errs, found = _load_target_from_fs(root, rel_files)
            if not found:
                continue
            where = (
                f"spokes/{slug}/egress-allowlist.yaml"
                if (d / "egress-allowlist.yaml").is_file()
                else f"spokes/{slug}/values.yaml"
            )
            t_errs, _ = _validate_target(
                slug=slug,
                is_hub=False,
                values=values,
                load_errs=load_errs,
                where=where,
                squid_parse=squid_parse,
                allowlist_changed=(d / "egress-allowlist.yaml").is_file(),
                runner=runner,
                squid_image=squid_image,
                squid_bin=squid_bin,
            )
            errs.extend(t_errs)

    hub_values, hub_errs, hub_found = _load_target_from_fs(root, HUB_VALUE_FILES)
    if hub_found:
        t_errs, _ = _validate_target(
            slug="hub",
            is_hub=True,
            values=hub_values,
            load_errs=hub_errs,
            where="hub/agents-values.yaml",
            squid_parse=squid_parse,
            allowlist_changed=False,
            runner=runner,
            squid_image=squid_image,
            squid_bin=squid_bin,
        )
        errs.extend(t_errs)
    return errs


def changed_targets(root: Path, base: str, head: str) -> list[tuple[str, bool, bool]]:
    """Return sorted `(slug, is_hub, allowlist_file_changed)` for egress files changed in `base..head`."""
    changed = _git(
        root, "diff", "--name-only", "--diff-filter=AMR", base, head
    ).splitlines()
    spokes: dict[str, bool] = {}
    hub_changed = False
    for path in changed:
        m = SPOKE_EGRESS_RE.match(path)
        if m:
            slug, kind = m.group(1), m.group(2)
            spokes[slug] = spokes.get(slug, False) or (kind == "egress-allowlist")
        elif path in HUB_VALUE_FILES:
            hub_changed = True
    out: list[tuple[str, bool, bool]] = [
        (slug, False, allow_changed) for slug, allow_changed in sorted(spokes.items())
    ]
    if hub_changed:
        out.append(("hub", True, False))
    return out


def check_changed(
    root: Path,
    base: str,
    head: str,
    squid_parse: bool = True,
    runner: str = "auto",
    squid_image: str | None = None,
    squid_bin: str | None = None,
) -> tuple[list[str], int]:
    """Validate only targets whose egress files changed between `base` and `head`."""
    errs: list[str] = []
    parsed_count = 0
    for slug, is_hub, allow_changed in changed_targets(root, base, head):
        if is_hub:
            rel_files = HUB_VALUE_FILES
            where = "hub/agents-values.yaml"
        else:
            rel_files = tuple(f"spokes/{slug}/{f}" for f in SPOKE_VALUE_FILES)
            where = (
                f"spokes/{slug}/egress-allowlist.yaml"
                if allow_changed
                else f"spokes/{slug}/values.yaml"
            )
        values, load_errs, found = _load_target_from_git(root, head, rel_files)
        if not found:
            continue
        t_errs, ran_parse = _validate_target(
            slug=slug,
            is_hub=is_hub,
            values=values,
            load_errs=load_errs,
            where=where,
            squid_parse=squid_parse,
            allowlist_changed=allow_changed,
            runner=runner,
            squid_image=squid_image,
            squid_bin=squid_bin,
        )
        errs.extend(t_errs)
        if ran_parse:
            parsed_count += 1
    return errs, parsed_count


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    ap.add_argument("--root", default=".", help="fleet repository root")
    ap.add_argument(
        "--base",
        help="git base ref; when paired with --head, validate only changed egress targets",
    )
    ap.add_argument(
        "--head",
        help="git head ref; when paired with --base, validate only changed egress targets",
    )
    ap.add_argument(
        "--squid-parse",
        action="store_true",
        help="render squid.conf and run `squid -k parse` on checked targets",
    )
    ap.add_argument(
        "--squid-runner",
        choices=("auto", "docker", "local"),
        default="auto",
        help="how to run `squid -k parse` (default: auto = docker proxy image if available, else local squid)",
    )
    ap.add_argument(
        "--squid-image",
        help="override the Squid container image used with --squid-runner docker",
    )
    ap.add_argument(
        "--squid-bin",
        help="path to a local squid executable (implies local runner under auto)",
    )
    args = ap.parse_args(argv)
    if bool(args.base) != bool(args.head):
        ap.error("--base and --head must be passed together")

    root = Path(args.root)
    if args.base and args.head:
        errs, parsed = check_changed(
            root,
            args.base,
            args.head,
            squid_parse=args.squid_parse,
            runner=args.squid_runner,
            squid_image=args.squid_image,
            squid_bin=args.squid_bin,
        )
        for e in errs:
            print(f"::error::{e}")
        if errs:
            return 1
        if args.squid_parse:
            if parsed == 0:
                print(
                    "egress allowlist squid -k parse: no egress proxy configs changed"
                )
            else:
                print(
                    f"egress allowlist squid -k parse ok ({parsed} config(s) verified)"
                )
        else:
            print("egress allowlist ok")
        return 0

    errs = check_tree(
        root,
        squid_parse=args.squid_parse,
        runner=args.squid_runner,
        squid_image=args.squid_image,
        squid_bin=args.squid_bin,
    )
    for e in errs:
        print(f"::error::{e}")
    if errs:
        return 1
    print("egress allowlist ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
