#!/usr/bin/env python3
"""Refuse a runner brief that grants fleet-topology paths without human_review_card.

Card C72. The paths are the ones a Human Review card must precede:

  - bootstrap/**
  - roster.yaml
  - versions.yaml tenant lists (the tenants list only; chart, pack and module pins are not)
  - hub/values.yaml tenant or canary sections (controlApi.tenants, tenantRealms,
    governedGateway.tenants, mcp.servers.*.tenants, and a canary entry in those sections).
    A pin scalar on an existing tenant (packVersion, pack.image, pack.version) is not.
    Granting hub/values.yaml with no narrower key includes those sections.

A brief grants a path by listing it under ## OWNS or as a task op "path". human_review_card
must be a link (http(s) URL, card:<id>, or a numeric card id). The fixture is
spoke-base/fixtures/topology-brief.lint.yaml; this script fails if a forbid case is
allowed or an allow case is refused, and if a required case id is missing.

    python3 tools/lint-topology-brief.py
"""

from __future__ import annotations

import os
import re
import sys

import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIXTURE = os.path.join(ROOT, "spoke-base", "fixtures", "topology-brief.lint.yaml")

# Each family the rule names has at least one forbid case, plus one allow that
# carries human_review_card, plus the pin exceptions that must stay allowed.
REQUIRED_IDS = (
    "bootstrap-glob",
    "bootstrap-file",
    "roster",
    "versions-tenant-list",
    "hub-values-whole-file",
    "hub-values-tenants",
    "hub-values-tenant-realms",
    "hub-values-gateway-tenants",
    "hub-values-mcp-tenants",
    "hub-values-canary",
    "protected-with-card",
    "versions-pack-pin",
    "hub-values-pack-pin",
    "constraint-not-a-grant",
    "empty-card-field",
)

PIN_RE = re.compile(r"packversion|pack\.image|pack\.version")
CARD_VALUE_RE = re.compile(
    r"https?://\S+|card:[A-Za-z0-9._-]+|\b\d{6,}\b",
    re.IGNORECASE,
)
EMPTY_VALUES = {
    "",
    "null",
    "none",
    "~",
    "n/a",
    "na",
    "todo",
    "tbd",
    "yes",
    "true",
    "false",
    "pending",
    "chat",
}
PATH_KEY_RE = re.compile(r'"path"\s*:\s*"([^"]+)"')
FIELD_RE = re.compile(r"(?i)human_review_card\s*[:=]\s*([^\n]*)")


def normalize(grant: str) -> str:
    g = grant.strip().strip("`\"'")
    if g.lower().startswith("fleet:"):
        g = g.split(":", 1)[1].strip()
    return g


def grants_protected(grant: str) -> bool:
    """True when this OWNS line or task path is one of the C72 paths."""
    g = normalize(grant)
    if not g or g.startswith("#"):
        return False
    path, _, rest = g.partition(" ")
    if "#" in path and not rest:
        path, rest = path.split("#", 1)
    path = path.strip("`")
    rest = rest.strip().strip("`")
    plow = path.lower().lstrip("./")
    rlow = rest.lower()
    compact = rlow.replace(" ", "")

    if plow == "bootstrap" or plow.startswith("bootstrap/") or plow == "bootstrap/**":
        return True
    if plow == "roster.yaml":
        return True
    if plow == "versions.yaml":
        if not rlow or "tenant" not in rlow:
            return False
        return True
    if plow == "hub/values.yaml":
        if not rlow:
            return True
        if (
            PIN_RE.search(compact)
            and "tenantrealms" not in compact
            and "canary" not in compact
        ):
            return False
        if "canary" in compact:
            return True
        if any(
            m in compact
            for m in (
                "controlapi.tenants",
                "tenantrealms",
                "governedgateway.tenants",
            )
        ):
            return True
        if "mcp.servers" in compact and "tenants" in compact:
            return True
        if compact == "tenants" or ".tenants" in compact or compact.endswith("tenants"):
            return True
        return False
    return False


def grants(brief: str) -> list[str]:
    """Paths the brief grants: ## OWNS lines, plus task op path strings."""
    found: list[str] = []
    in_owns = False
    for line in brief.splitlines():
        if re.match(r"^##\s+OWNS\b", line, re.IGNORECASE):
            in_owns = True
            continue
        if in_owns and line.startswith("## "):
            in_owns = False
        if not in_owns:
            continue
        s = line.strip()
        s = re.sub(r"^[-*]\s+", "", s)
        s = re.sub(r"^\d+\.\s+", "", s)
        if s:
            found.append(s)
    found.extend(PATH_KEY_RE.findall(brief))
    return found


def has_human_review_card(brief: str) -> bool:
    values = [m.group(1).strip().strip("\"'`") for m in FIELD_RE.finditer(brief)]
    for value in values:
        if value.lower() in EMPTY_VALUES:
            continue
        if CARD_VALUE_RE.search(value):
            return True
    return False


def verdict(brief: str) -> str:
    """allow, or forbid when a granted path is protected and the card link is missing."""
    protected = [g for g in grants(brief) if grants_protected(g)]
    if protected and not has_human_review_card(brief):
        return "forbid"
    return "allow"


def main() -> int:
    if not os.path.isfile(FIXTURE):
        print(f"lint-topology-brief: missing fixture {FIXTURE}", file=sys.stderr)
        return 1
    fx = yaml.safe_load(open(FIXTURE, encoding="utf-8")) or {}
    cases = fx.get("cases") or []
    ids = [c.get("id") for c in cases]
    failures = []
    for req in REQUIRED_IDS:
        if req not in ids:
            failures.append(f"fixture missing required case {req}")
    for case in cases:
        cid = case.get("id", "?")
        brief = case.get("brief")
        expect = case.get("expect")
        if not isinstance(brief, str) or not brief.strip():
            failures.append(f"{cid}: brief missing")
            continue
        if expect not in ("allow", "forbid"):
            failures.append(f"{cid}: expect must be allow or forbid")
            continue
        got = verdict(brief)
        if got != expect:
            why = [g for g in grants(brief) if grants_protected(g)]
            failures.append(
                f"{cid}: expected {expect}, got {got}"
                f" (protected={why or 'none'}, human_review_card={has_human_review_card(brief)})"
            )
    if failures:
        print("\n".join(f"lint-topology-brief: {f}" for f in failures), file=sys.stderr)
        return 1
    print(f"lint-topology-brief: {len(cases)} brief(s) ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
