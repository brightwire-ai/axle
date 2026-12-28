#!/usr/bin/env python3
"""Validate the split LiteLLM catalog and depth-0 additive model PRs.

llm/models.yaml holds proxy_config.model_list and, optionally, proxy_config.router_settings.fallbacks (the catalog's
fallback chains, plan unit A10): every alias and rung must be a catalog entry. A fallback change is never additive.

The merge classifier's `model-catalog-add` hunk is additions-only. This check
also verifies the YAML meaning: an additive PR may only introduce catalog
entries for an existing provider and add those names to the default tier.
Existing entries, provider credentials and tier members must stay unchanged.
Other edits remain class B and receive human review.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys

import yaml

CATALOG = "llm/models.yaml"
OLD_VALUES = "bootstrap/values/llm-proxy.yaml"
ALLOWLIST = "policies/model-allowlist.yaml"
APPLICATION = "bootstrap/llm-proxy.yaml"
PATHS = {CATALOG, ALLOWLIST}
MODEL_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$")


class UniqueLoader(yaml.SafeLoader):
    pass


def unique_mapping(loader, node):
    out = {}
    for key_node, value_node in node.value:
        key = loader.construct_object(key_node)
        if key in out:
            raise ValueError(f"duplicate YAML key {key!r}")
        out[key] = loader.construct_object(value_node)
    return out


UniqueLoader.add_constructor(
    yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, unique_mapping
)


def parse(raw: str | None, path: str) -> dict:
    if raw is None:
        return {}
    doc = yaml.load(raw, Loader=UniqueLoader)
    if not isinstance(doc, dict):
        raise ValueError(f"{path} must be a YAML mapping")
    return doc


def models(doc: dict, path: str) -> list[dict]:
    entries = doc.get("proxy_config", {}).get("model_list")
    if not isinstance(entries, list) or not entries:
        raise ValueError(f"{path} must contain a nonempty proxy_config.model_list")
    seen = set()
    for entry in entries:
        if not isinstance(entry, dict) or not MODEL_NAME.fullmatch(
            str(entry.get("model_name", ""))
        ):
            raise ValueError(f"{path} contains an invalid model entry")
        name = entry["model_name"]
        if name in seen:
            raise ValueError(f"{path} contains duplicate model_name {name}")
        seen.add(name)
    return entries


def tier(doc: dict) -> list[str]:
    entries = doc.get("models", {}).get("default")
    if (
        not isinstance(entries, list)
        or not entries
        or not all(isinstance(x, str) and MODEL_NAME.fullmatch(x) for x in entries)
    ):
        raise ValueError(
            "policies/model-allowlist.yaml must contain a nonempty models.default list"
        )
    if len(entries) != len(set(entries)):
        raise ValueError("models.default contains duplicates")
    return entries


def fallbacks(doc: dict, names: dict) -> list:
    rs = doc["proxy_config"].get("router_settings")
    if rs is None:
        return []
    if not isinstance(rs, dict) or set(rs) - {"fallbacks"}:
        raise ValueError(
            "llm/models.yaml router_settings may carry only fallbacks (the rest is bootstrap/values/llm-proxy.yaml)"
        )
    chains = rs.get("fallbacks") or []
    if not isinstance(chains, list):
        raise ValueError(
            "router_settings.fallbacks must be a list of {alias: [rung, ...]}"
        )
    for chain in chains:
        if not isinstance(chain, dict) or len(chain) != 1:
            raise ValueError(
                "each router_settings.fallbacks item is one {alias: [rung, ...]} mapping"
            )
        ((alias, rungs),) = chain.items()
        if not isinstance(rungs, list) or not rungs:
            raise ValueError(f"fallback chain of {alias} must be a nonempty list")
        unknown = [n for n in [alias, *rungs] if n not in names]
        if unknown:
            raise ValueError(
                f"fallback chain of {alias} names models outside the catalog: {', '.join(map(str, unknown))}"
            )
    return chains


def additions_only(diff: str) -> bool:
    return all(
        not line.startswith("-")
        for line in diff.splitlines()
        if line.startswith(("+", "-")) and not line.startswith(("+++", "---"))
    )


def validate(
    base: dict[str, str | None],
    head: dict[str, str | None],
    changed: set[str],
    diff: str,
) -> str:
    if not (changed & (PATHS | {OLD_VALUES, APPLICATION})):
        return "no model catalog change"
    current = parse(head.get(CATALOG), CATALOG)
    if set(current) != {"proxy_config"} or not {"model_list"} <= set(
        current["proxy_config"]
    ) <= {"model_list", "router_settings"}:
        raise ValueError(
            "llm/models.yaml may contain only proxy_config.model_list and proxy_config.router_settings.fallbacks"
        )
    after = models(current, CATALOG)
    names = {m["model_name"]: m for m in after}
    fallbacks_after = fallbacks(current, names)
    allowed_after = tier(parse(head.get(ALLOWLIST), ALLOWLIST))
    for name in allowed_after:
        item = names.get(name)
        if item and item.get("model_info", {}).get("tenant_visible") is False:
            raise ValueError(f"tenant-hidden model {name} is in models.default")
    app = parse(head.get(APPLICATION), APPLICATION)
    files = (
        app.get("spec", {})
        .get("sources", [{}])[0]
        .get("helm", {})
        .get("valueFiles", [])
    )
    if (
        "$fleet/bootstrap/values/llm-proxy.yaml" not in files
        or "$fleet/llm/models.yaml" not in files
    ):
        raise ValueError("llm-proxy Application must load both values files")
    old_current = parse(head.get(OLD_VALUES), OLD_VALUES)
    if "model_list" in old_current.get("proxy_config", {}):
        raise ValueError("model_list must have one owner: llm/models.yaml")

    if base.get(CATALOG) is None:
        # Migration: preserve the full parsed catalog when moving it into its own file.
        before = models(parse(base.get(OLD_VALUES), OLD_VALUES), OLD_VALUES)
        if after != before:
            raise ValueError(
                "catalog split changed model entries; split first, edit in a later PR"
            )
        return f"catalog split preserved {len(after)} models"

    base_doc = parse(base.get(CATALOG), CATALOG)
    before = models(base_doc, CATALOG)
    allowed_before = tier(parse(base.get(ALLOWLIST), ALLOWLIST))
    if fallbacks_after != (
        base_doc.get("proxy_config", {}).get("router_settings") or {}
    ).get("fallbacks", []):
        return "catalog shape valid; fallback changes require class B review"
    if not additions_only(diff):
        return "catalog shape valid; edits require class B review"

    # Every existing model and tier member must survive byte-equivalent YAML parsing.
    if [
        m for m in after if m["model_name"] in {x["model_name"] for x in before}
    ] != before:
        raise ValueError("additive catalog PR changed an existing model")
    if [
        name for name in allowed_after if name in set(allowed_before)
    ] != allowed_before:
        raise ValueError("additive catalog PR changed existing allowlist members")
    known_providers: dict[str, set[str | None]] = {}
    provider_fields: dict[str, dict[str, set[str]]] = {}
    for item in before:
        params = item.get("litellm_params", {})
        upstream = params.get("model", "")
        if isinstance(upstream, str) and "/" in upstream:
            provider = upstream.split("/", 1)[0]
            known_providers.setdefault(provider, set()).add(params.get("api_key"))
            for key, value in params.items():
                if key not in {"model", "api_key"}:
                    provider_fields.setdefault(provider, {}).setdefault(key, set()).add(
                        str(value)
                    )
    new_items = [
        m for m in after if m["model_name"] not in {x["model_name"] for x in before}
    ]
    for item in new_items:
        params = item.get("litellm_params", {})
        upstream = params.get("model", "")
        if not isinstance(upstream, str) or "/" not in upstream:
            raise ValueError(
                f"new model {item['model_name']} needs a provider/model upstream"
            )
        provider = upstream.split("/", 1)[0]
        if provider not in known_providers:
            raise ValueError(f"new provider {provider} needs a core-path review")
        if params.get("api_key") not in known_providers[provider]:
            raise ValueError(
                f"new model {item['model_name']} changed the provider credential reference"
            )
        for key, value in params.items():
            if key not in {"model", "api_key"} and str(
                value
            ) not in provider_fields.get(provider, {}).get(key, set()):
                raise ValueError(
                    f"new model {item['model_name']} changed provider parameter {key}"
                )
    for name in set(allowed_after) - set(allowed_before):
        if name not in names:
            raise ValueError(f"new allowlist alias {name} has no catalog entry")
    return f"additive catalog change: {len(new_items)} model(s), {len(allowed_after) - len(allowed_before)} tier entry/entries"


def git(*args: str) -> str:
    return subprocess.run(
        ["git", *args], check=True, text=True, capture_output=True
    ).stdout


def show(ref: str, path: str) -> str | None:
    proc = subprocess.run(
        ["git", "show", f"{ref}:{path}"], text=True, capture_output=True
    )
    return proc.stdout if proc.returncode == 0 else None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True)
    parser.add_argument("--head", required=True)
    args = parser.parse_args()
    changed = set(git("diff", "--name-only", args.base, args.head).splitlines())
    paths = PATHS | {OLD_VALUES, APPLICATION}
    base = {p: show(args.base, p) for p in paths}
    head = {p: show(args.head, p) for p in paths}
    diff = git("diff", "--unified=0", args.base, args.head, "--", CATALOG, ALLOWLIST)
    try:
        print("model-catalog-guard:", validate(base, head, changed, diff))
        return 0
    except (ValueError, TypeError, yaml.YAMLError) as exc:
        print(f"::error::{exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
