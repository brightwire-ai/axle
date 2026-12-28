#!/usr/bin/env python3
"""Validate policies/hub-admin.yaml against hub-admin-policy.v1 (axle PRD hub-admin-kit F7).

The schema is ci/hub-admin-policy.v1.json, a copy of the axle repo's schemas/hub-admin-policy.v1.json. This guard
implements the JSON Schema subset that schema uses (type, const, enum, pattern, lengths, minimum/maximum,
required, properties, additionalProperties, propertyNames, items, uniqueItems, minItems, oneOf, local $ref) so
it needs only PyYAML. oneOf must match exactly one alternative. An unknown key, a wrong type, or a bad value
fails. A missing file passes: the policy is optional until the hub enables the kit. `rice` is review order
only; `alters_merge_policy` cannot be true, and this guard does not read merge classes.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys

import yaml

POLICY = "policies/hub-admin.yaml"
SCHEMA = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "hub-admin-policy.v1.json"
)


class StrictLoader(yaml.SafeLoader):
    """Duplicate keys fail; dates and times stay strings (the schema types them as strings)."""


StrictLoader.yaml_implicit_resolvers = {
    k: [(tag, regexp) for tag, regexp in v if tag != "tag:yaml.org,2002:timestamp"]
    for k, v in yaml.SafeLoader.yaml_implicit_resolvers.items()
}


def _no_duplicates(loader, node, deep=False):
    seen = set()
    for key_node, _ in node.value:
        key = loader.construct_object(key_node, deep=deep)
        if key in seen:
            raise yaml.constructor.ConstructorError(
                None, None, f"duplicate key {key!r}", key_node.start_mark
            )
        seen.add(key)
    return loader.construct_mapping(node, deep=deep)


StrictLoader.add_constructor(
    yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _no_duplicates
)

TYPES = {
    "object": lambda v: isinstance(v, dict),
    "array": lambda v: isinstance(v, list),
    "string": lambda v: isinstance(v, str),
    "number": lambda v: isinstance(v, (int, float)) and not isinstance(v, bool),
    "integer": lambda v: isinstance(v, int) and not isinstance(v, bool),
    "boolean": lambda v: isinstance(v, bool),
}


def validate(
    schema: dict, value, root: dict | None = None, path: str = ""
) -> list[str]:
    root = root or schema
    at = path or "(top)"
    if "$ref" in schema:
        return validate(root["$defs"][schema["$ref"].split("/")[-1]], value, root, path)
    if "type" in schema and not TYPES[schema["type"]](value):
        return [f"{at}: must be {schema['type']}"]
    if "oneOf" in schema:
        matches = [validate(sub, value, root, path) for sub in schema["oneOf"]]
        passed = sum(1 for errs in matches if not errs)
        if passed != 1:
            return [
                f"{at}: must match exactly one allowed shape",
                *[e for errs in matches for e in errs],
            ]
    errors: list[str] = []
    if "const" in schema and value != schema["const"]:
        errors.append(f"{at}: must be {json.dumps(schema['const'])}")
    if "enum" in schema and value not in schema["enum"]:
        errors.append(f"{at}: must be one of {', '.join(map(str, schema['enum']))}")
    if isinstance(value, str):
        if "pattern" in schema and not re.search(schema["pattern"], value):
            errors.append(f"{at}: does not match {schema['pattern']}")
        if len(value) < schema.get("minLength", 0):
            errors.append(f"{at}: too short")
        if "maxLength" in schema and len(value) > schema["maxLength"]:
            errors.append(f"{at}: too long")
    if TYPES["number"](value):
        if "minimum" in schema and value < schema["minimum"]:
            errors.append(f"{at}: below {schema['minimum']}")
        if "maximum" in schema and value > schema["maximum"]:
            errors.append(f"{at}: above {schema['maximum']}")
    if isinstance(value, list):
        if schema.get("uniqueItems") and len(
            {json.dumps(v, sort_keys=True) for v in value}
        ) != len(value):
            errors.append(f"{at}: items must be unique")
        if "minItems" in schema and len(value) < schema["minItems"]:
            errors.append(f"{at}: too few items")
        if "items" in schema:
            for i, item in enumerate(value):
                errors += validate(schema["items"], item, root, f"{path}[{i}]")
    if isinstance(value, dict):
        for key in schema.get("required", []):
            if key not in value:
                errors.append(f"{at}: {key} is required")
        props = schema.get("properties", {})
        extra = schema.get("additionalProperties", True)
        for key, child in value.items():
            sub = f"{path}.{key}" if path else str(key)
            if "propertyNames" in schema:
                errors += validate(schema["propertyNames"], key, root, f"{sub} (name)")
            if key in props:
                errors += validate(props[key], child, root, sub)
            elif extra is False:
                errors.append(f"{at}: unknown key {key}")
            elif isinstance(extra, dict):
                errors += validate(extra, child, root, sub)
    return errors


MIN_PLAN_TTL_SECONDS = 60
MAX_PLAN_TTL_SECONDS = 259200  # 72h security floor (PRD 7.3, 8.2)
DEFAULT_COOLDOWN_SECONDS = 1800
PROTECTED_EFFECTS = frozenset(
    {
        "request-approve",
        "request-reject",
        "breakglass",
        "terraform-apply",
        "irreversible-delete",
        "iam-change",
        "role-change",
        "network-change",
        "firewall-change",
        "data-restore",
        "site-publish",
    }
)
# Vetted kit actions whose risk=low and idempotency=natural (eligible for auto_run / routines.authority).
AUTO_RUN_ELIGIBLE_ACTIONS = frozenset({"argocd-hard-refresh", "force-sync"})
# Restricted action class. Never auto_run. A human hub admin approves. Default overlay allow list is empty.
RESTRICTED_NEVER_AUTO = frozenset({"cloud-power-pause", "cloud-power-resume"})


def _parse_duration_seconds(value: object) -> int | None:
    if not isinstance(value, str):
        return None
    m = re.match(r"^([1-9][0-9]*)([mhd])$", value.strip())
    if not m:
        return None
    mult = {"m": 60, "h": 3600, "d": 86400}[m.group(2)]
    return int(m.group(1)) * mult


def _has_non_empty_targets(entry: object) -> bool:
    if not isinstance(entry, dict):
        return False
    return any(isinstance(v, list) and len(v) > 0 for v in entry.values())


def check_security_floor(doc: dict) -> list[str]:
    """Enforce non-removable security-floor invariants (PRD hub-admin-assistant-kit 8.2, A8)."""
    if not isinstance(doc, dict):
        return []
    errors: list[str] = []

    plans = doc.get("plans")
    if isinstance(plans, dict):
        ttl_secs = plans.get("ttl_seconds")
        ttl_str = plans.get("ttl")
        parsed_ttl = _parse_duration_seconds(ttl_str) if ttl_str is not None else None
        if ttl_str is not None and parsed_ttl is None:
            errors.append(f"plans.ttl: invalid duration {ttl_str!r}")
        if ttl_secs is not None and parsed_ttl is not None and ttl_secs != parsed_ttl:
            errors.append("plans: ttl and ttl_seconds disagree")
        effective_ttl = parsed_ttl if parsed_ttl is not None else ttl_secs
        if effective_ttl is not None and (
            not isinstance(effective_ttl, int)
            or effective_ttl < MIN_PLAN_TTL_SECONDS
            or effective_ttl > MAX_PLAN_TTL_SECONDS
        ):
            errors.append(
                f"plans.ttl: {effective_ttl}s violates security floor bounds "
                f"({MIN_PLAN_TTL_SECONDS}s..{MAX_PLAN_TTL_SECONDS}s / 72h)"
            )

    actions = doc.get("actions") if isinstance(doc.get("actions"), dict) else {}
    cooldown = actions.get("cooldown_seconds", DEFAULT_COOLDOWN_SECONDS)
    if "cooldown" in actions:
        parsed_cd = _parse_duration_seconds(actions["cooldown"])
        if parsed_cd is None:
            errors.append(f"actions.cooldown: invalid duration {actions['cooldown']!r}")
        else:
            cooldown = parsed_cd

    for aid in actions.get("allow", []) or []:
        if aid in PROTECTED_EFFECTS:
            errors.append(
                f"actions.allow: {aid} is a protected_effect and cannot be enabled by overlay"
            )

    targets = actions.get("targets") if isinstance(actions.get("targets"), dict) else {}

    def _check_auto(source: str, aid: str) -> None:
        if aid in RESTRICTED_NEVER_AUTO:
            errors.append(
                f"{source}: {aid} is in a restricted action class and cannot auto-run"
            )
            return
        if aid in PROTECTED_EFFECTS:
            errors.append(f"{source}: {aid} is a protected_effect and cannot auto-run")
            return
        if aid not in AUTO_RUN_ELIGIBLE_ACTIONS:
            errors.append(
                f"{source}: {aid} does not satisfy security floor (must be low-risk, natural-idempotency)"
            )
            return
        if not _has_non_empty_targets(targets.get(aid)):
            errors.append(
                f"{source}: {aid} requires explicit actions.targets.{aid} constraints"
            )
        if not isinstance(cooldown, int) or cooldown <= 0:
            errors.append(
                f"{source}: {aid} requires a positive actions.cooldown_seconds"
            )

    for aid in actions.get("auto_run", []) or []:
        _check_auto("actions.auto_run", aid)

    routines = doc.get("routines") if isinstance(doc.get("routines"), dict) else {}
    authority = (
        routines.get("authority") if isinstance(routines.get("authority"), dict) else {}
    )
    for routine_name, action_ids in authority.items():
        for aid in action_ids or []:
            _check_auto(f"routines.authority.{routine_name}", aid)

    assistant_merge = (
        doc.get("assistant_merge")
        if isinstance(doc.get("assistant_merge"), dict)
        else {}
    )
    if "core" in assistant_merge and assistant_merge["core"] != "never":
        errors.append(
            f"assistant_merge.core: {assistant_merge['core']!r} violates security floor (must be 'never')"
        )
    for pat in assistant_merge.get("protected_paths", []) or []:
        if isinstance(pat, str) and pat.strip().startswith("!"):
            errors.append(
                f"assistant_merge.protected_paths: negated pattern {pat!r} cannot remove security-floor paths"
            )

    return errors


def check(root: str) -> list[str]:
    path = os.path.join(root, POLICY)
    if not os.path.exists(path):
        return []
    with open(SCHEMA, encoding="utf-8") as fh:
        schema = json.load(fh)
    try:
        with open(path, encoding="utf-8") as fh:
            doc = yaml.load(fh, Loader=StrictLoader)  # noqa: S506 - StrictLoader is a SafeLoader
    except yaml.YAMLError as exc:
        return [f"{POLICY}: not valid YAML: {exc}"]
    errors = validate(schema, doc)
    if not errors:
        errors = check_security_floor(doc)
    return [f"{POLICY}: {e}" for e in errors]


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--root", default=".")
    args = ap.parse_args(argv)
    errors = check(args.root)
    for e in errors:
        print(f"::error::{e}")
    if errors:
        return 1
    print(
        "hub admin policy ok"
        if os.path.exists(os.path.join(args.root, POLICY))
        else "no policies/hub-admin.yaml"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
