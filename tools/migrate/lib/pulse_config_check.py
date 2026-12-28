#!/usr/bin/env python3
"""Compare a spoke or hub pulse-config ConfigMap with the fleet values (#1237).

Spoke: PULSE_MODULES is the enabled module names from spokes/<slug>/modules.yaml,
sorted, because the chart sorts them. Each module with a console id must have its
<ID>_URL. site maps to SITE_URL.

Hub: PULSE_MODE matches pulse.profile (spoke when the key is absent) and
PULSE_DOCS_BUCKET is unset.

Read-only. Prints one line and exits 1 on a mismatch.
"""

from __future__ import annotations

import argparse
import json
import sys

# Keep aligned with tools/fleet/fleetlib/render.py PULSE_SERVICE_IDS and
# charts/axle-spoke/templates/pulse.yaml. Each module maps to one or more
# accepted <ID>_URL keys (documenso accepts both SIGN_URL and legacy ESIGN_URL).
CONSOLE_URLS: dict[str, tuple[str, ...]] = {
    "planka": ("BOARDS_URL",),
    "twenty": ("CRM_URL",),
    "akaunting": ("BOOKS_URL",),
    "open-webui": ("CHAT_URL",),
    "mattermost": ("THREADS_URL",),
    "documenso": ("SIGN_URL", "ESIGN_URL"),
    "docs": ("DOCS_URL",),
    "site": ("SITE_URL",),
}


def load_yaml(path: str) -> dict:
    import yaml

    with open(path, encoding="utf-8") as f:
        return yaml.safe_load(f) or {}


def cm_data(path: str) -> dict:
    with open(path, encoding="utf-8") as f:
        doc = json.load(f)
    if isinstance(doc, dict) and "data" in doc and isinstance(doc["data"], dict):
        return doc["data"]
    if isinstance(doc, dict):
        return doc
    raise SystemExit("pulse-config: ConfigMap JSON has no data")


def enabled_modules(doc: dict) -> list[str]:
    names = []
    for entry in doc.get("modules") or []:
        if not isinstance(entry, dict) or not entry.get("name"):
            continue
        if (
            entry.get("enabled") is False
            or str(entry.get("state") or "") == "uninstall"
        ):
            continue
        names.append(str(entry["name"]))
    return names


def disabled_modules(doc: dict) -> set[str]:
    names: set[str] = set()
    for entry in doc.get("modules") or []:
        if not isinstance(entry, dict) or not entry.get("name"):
            continue
        if (
            entry.get("enabled") is False
            or str(entry.get("state") or "") == "uninstall"
        ):
            names.add(str(entry["name"]))
    return names


def check_spoke(modules_doc: dict, data: dict) -> list[str]:
    errors = []
    expected = sorted(enabled_modules(modules_doc))
    disabled = disabled_modules(modules_doc)
    got = [p for p in (data.get("PULSE_MODULES") or "").split(",") if p]
    if got != expected:
        errors.append(
            f"PULSE_MODULES is {got or ['(empty)']}, fleet enabled modules sorted are {expected or ['(none)']}"
        )
    expected_set = set(expected)
    for name in expected:
        keys = CONSOLE_URLS.get(name)
        if keys and not any((data.get(k) or "").strip() for k in keys):
            errors.append(f"{name} is enabled and {' or '.join(keys)} is unset")
    for name, keys in CONSOLE_URLS.items():
        if name in expected_set:
            continue
        # An external site may be linked via serviceUrls.site when the site module is absent;
        # still fail when site is explicitly disabled or uninstalling.
        if name == "site" and name not in disabled:
            continue
        for key in keys:
            if (data.get(key) or "").strip():
                errors.append(f"{key} is set but module {name} is not enabled")
    return errors


def check_hub(values: dict, data: dict) -> list[str]:
    errors = []
    pulse = (values.get("pulse") or {}) if isinstance(values, dict) else {}
    profile = pulse.get("profile") or "spoke"
    mode = data.get("PULSE_MODE") or ""
    if mode != profile:
        errors.append(
            f"PULSE_MODE is {mode or '(unset)'}, fleet pulse.profile is {profile}"
        )
    if (data.get("PULSE_DOCS_BUCKET") or "").strip():
        errors.append("PULSE_DOCS_BUCKET is set on the hub")
    return errors


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    sub = ap.add_subparsers(dest="kind", required=True)
    spoke = sub.add_parser("spoke")
    spoke.add_argument("--modules", required=True)
    spoke.add_argument("--cm", required=True)
    hub = sub.add_parser("hub")
    hub.add_argument("--values", required=True)
    hub.add_argument("--cm", required=True)
    args = ap.parse_args(argv)
    data = cm_data(args.cm)
    if args.kind == "spoke":
        errors = check_spoke(load_yaml(args.modules), data)
    else:
        errors = check_hub(load_yaml(args.values), data)
    if errors:
        print("pulse-config: " + "; ".join(errors), file=sys.stderr)
        return 1
    print("pulse-config ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
