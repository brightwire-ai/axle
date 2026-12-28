#!/usr/bin/env python3
"""Sanitized Terraform plan summary for .github/workflows/terraform.yml.

Reads `terraform show -json` and prints resource addresses plus add, change, destroy, and
replace counts. Values (before, after, after_unknown, outputs) are never printed.

Exit 3 with --refuse-destroys when any resource is destroyed or replaced.
"""

import argparse
import json
import sys

MARKER = "<!-- terraform-plan-summary -->"
ACTIONS = ("add", "change", "destroy", "replace")


def classify(actions):
    acts = set(actions or [])
    if not acts or acts <= {"no-op", "read"}:
        return None
    if "delete" in acts and "create" in acts:
        return "replace"
    if "delete" in acts:
        return "destroy"
    if "create" in acts:
        return "add"
    if "update" in acts:
        return "change"
    return "change"


def safe_address(address):
    if (
        not isinstance(address, str)
        or not address
        or any(c in address for c in "\n\r`")
    ):
        raise SystemExit("plan contains a resource address that cannot be shown")
    return address


def summarize(plan):
    buckets = {name: [] for name in ACTIONS}
    for change in plan.get("resource_changes") or []:
        if not isinstance(change, dict):
            continue
        kind = classify((change.get("change") or {}).get("actions"))
        if kind is None:
            continue
        buckets[kind].append(safe_address(change.get("address")))
    for name in ACTIONS:
        buckets[name] = sorted(set(buckets[name]))
    return buckets


def render(buckets):
    lines = [
        MARKER,
        "## Terraform plan",
        "",
        "| | |",
        "|---|---|",
    ]
    for name in ACTIONS:
        lines.append(f"| {name} | {len(buckets[name])} |")
    lines.append("")
    for name in ACTIONS:
        if not buckets[name]:
            continue
        lines.append(f"### {name}")
        lines.append("")
        for address in buckets[name]:
            lines.append(f"- `{address}`")
        lines.append("")
    lines.append("Addresses and counts only.")
    lines.append("")
    return "\n".join(lines)


def main(argv):
    parser = argparse.ArgumentParser(
        description="Print a Terraform plan summary without values."
    )
    parser.add_argument("plan_json")
    parser.add_argument("--refuse-destroys", action="store_true")
    args = parser.parse_args(argv)
    try:
        with open(args.plan_json, encoding="utf-8") as fh:
            plan = json.load(fh)
    except (OSError, json.JSONDecodeError):
        raise SystemExit("could not read the plan JSON") from None
    if not isinstance(plan, dict):
        raise SystemExit("plan JSON must be an object")
    buckets = summarize(plan)
    sys.stdout.write(render(buckets))
    if args.refuse_destroys and (buckets["destroy"] or buckets["replace"]):
        print(
            "plan destroys or replaces resources; re-dispatch with allow_destroy=true",
            file=sys.stderr,
        )
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
