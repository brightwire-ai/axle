#!/usr/bin/env python3
"""foundry-quota.py --plan <plan.json> [--usages-file <usages.json>] [--report <file.md>]

Foundry quota preflight (plan unit A10): run it on the plan before `terraform apply -target=module.foundry`, so a model
with no quota stops the install here, named, instead of as InsufficientQuota halfway through the apply:

  terraform plan -target=module.foundry -out foundry.tfplan
  terraform show -json foundry.tfplan > foundry-plan.json
  python3 tools/azure/foundry-quota.py --plan foundry-plan.json

Reads every azurerm_cognitive_deployment the plan keeps or creates (deployment name, model, format, type, capacity) and
the subscription's quota in the plan's location from the Cognitive Services usages API (`az rest`, api-version
2024-10-01; --usages-file reads a saved answer instead). A quota row is <OpenAI|AIServices>.<deployment type>.<model>;
model names are compared without case, punctuation or a trailing ".0" (OpenAI.Standard.gpt4.1 is gpt-4.1).

  FAIL  the quota limit is 0, or below the deployment's own capacity: request it at https://aka.ms/oai/stuquotarequest
  WARN  capacity above what is left (limit - in use; this subscription's existing deployments count as in use), or no
        quota row for the model (the apply decides)
  ok    enough quota

Exit 1 when any line is FAIL. Needs az (signed in, Cognitive Services Usages Reader or Reader on the subscription)
unless --usages-file is given. python3 stdlib only; prints no secret.

--commands reads the same plan and prints, for every deployment the plan creates, the customer admin's
`az cognitiveservices account deployment create` line (version upgrade and RAI policy included, so a later
import shows no change) and the operator's `terraform import` line. It does not call az. The 715-123420 detour
is: send the ADMIN lines, then run the IMPORT lines.
"""

from __future__ import annotations

import argparse
import json
import re
import shlex
import subprocess
import sys

API = "2024-10-01"
REQUEST = "https://aka.ms/oai/stuquotarequest"


def norm(model: str) -> str:
    m = re.sub(r"\.0(?=\D|$)", "", str(model).lower())
    return re.sub(r"[^a-z0-9]", "", m)


def planned(plan: dict) -> tuple[list[dict], str | None, str | None]:
    out = []
    for rc in plan.get("resource_changes") or []:
        if rc.get("type") != "azurerm_cognitive_deployment":
            continue
        actions = (rc.get("change") or {}).get("actions") or []
        after = (rc.get("change") or {}).get("after")
        if actions == ["delete"] or not after:
            continue
        model = (after.get("model") or [{}])[0]
        sku = (after.get("sku") or [{}])[0]
        out.append(
            {
                "name": after.get("name") or rc.get("index"),
                "model": model.get("name"),
                "version": model.get("version"),
                "format": model.get("format") or "OpenAI",
                "sku": sku.get("name"),
                "capacity": int(sku.get("capacity") or 0),
            }
        )
    var = plan.get("variables") or {}
    sub = (var.get("subscription_id") or {}).get("value")
    loc = (var.get("location") or {}).get("value")
    return out, sub, loc


def creates(plan: dict) -> list[dict]:
    """Planned azurerm_cognitive_deployment creates, with the account id the import needs."""
    out = []
    for rc in plan.get("resource_changes") or []:
        if rc.get("type") != "azurerm_cognitive_deployment":
            continue
        change = rc.get("change") or {}
        actions = change.get("actions") or []
        after = change.get("after") or None
        if "create" not in actions or not after:
            continue
        model = (after.get("model") or [{}])[0]
        sku = (after.get("sku") or [{}])[0]
        out.append(
            {
                "address": rc.get("address") or "",
                "name": after.get("name") or rc.get("index"),
                "account": after.get("cognitive_account_id") or "",
                "format": model.get("format") or "OpenAI",
                "model": model.get("name"),
                "version": model.get("version"),
                "sku": sku.get("name"),
                "capacity": sku.get("capacity"),
                "upgrade": after.get("version_upgrade_option") or "NoAutoUpgrade",
                "rai": after.get("rai_policy_name") or "",
            }
        )
    return out


def account_parts(account_id: str) -> tuple[str, str]:
    parts = [p for p in str(account_id).split("/") if p]
    try:
        return parts[parts.index("resourceGroups") + 1], parts[
            parts.index("accounts") + 1
        ]
    except (ValueError, IndexError):
        raise ValueError(account_id or "(empty)") from None


def command_text(rows: list[dict]) -> str:
    blocks = []
    for row in rows:
        rg, account = account_parts(row["account"])
        argv = [
            "az",
            "cognitiveservices",
            "account",
            "deployment",
            "create",
            "-g",
            rg,
            "-n",
            account,
            "--deployment-name",
            str(row["name"]),
            "--model-format",
            str(row["format"]),
            "--model-name",
            str(row["model"]),
            "--model-version",
            str(row["version"]),
            "--sku-name",
            str(row["sku"]),
            "--sku-capacity",
            str(row["capacity"]),
            "--version-upgrade-option",
            str(row["upgrade"]),
        ]
        if row["rai"]:
            argv += ["--rai-policy-name", str(row["rai"])]
        imp = f"terraform import '{row['address']}' {row['account']}/deployments/{row['name']}"
        blocks.append("ADMIN:\n" + shlex.join(argv) + "\nIMPORT:\n" + imp)
    return "\n".join(blocks) + ("\n" if blocks else "")


def usages_from_az(sub: str, loc: str, az: str = "az") -> list[dict]:
    url = f"https://management.azure.com/subscriptions/{sub}/providers/Microsoft.CognitiveServices/locations/{loc}/usages?api-version={API}"
    rows = []
    while url:
        r = subprocess.run(
            [az, "rest", "--method", "get", "--url", url, "-o", "json"],
            capture_output=True,
            text=True,
        )
        if r.returncode != 0:
            sys.exit(
                f"foundry-quota: reading the usages API failed: {r.stderr.strip()[:300]}"
            )
        doc = json.loads(r.stdout or "{}")
        rows += doc.get("value") or []
        url = doc.get("nextLink")
    return rows


def index(rows: list[dict]) -> dict[tuple[str, str, str], dict]:
    out = {}
    for row in rows:
        name = str(((row.get("name") or {}).get("value")) or "")
        parts = name.split(".", 2)
        if len(parts) != 3:
            continue
        prefix, sku, model = parts
        out[(prefix.lower(), sku.lower(), norm(model))] = {
            "name": name,
            "limit": int(row.get("limit") or 0),
            "used": int(row.get("currentValue") or 0),
        }
    return out


def check(deps: list[dict], quota: dict) -> list[tuple[str, dict, dict | None, str]]:
    results = []
    for d in deps:
        prefix = "openai" if d["format"] == "OpenAI" else "aiservices"
        key = (prefix, str(d["sku"]).lower(), norm(d["model"]))
        row = quota.get(key) or next(
            (v for (p, s, m), v in quota.items() if s == key[1] and m == key[2]), None
        )
        if row is None:
            results.append(
                (
                    "WARN",
                    d,
                    None,
                    "no quota row for this model and deployment type in the region (the apply decides)",
                )
            )
        elif row["limit"] == 0:
            results.append(
                (
                    "FAIL",
                    d,
                    row,
                    f"quota is 0: request {d['capacity']}K TPM of {row['name']} at {REQUEST}",
                )
            )
        elif d["capacity"] > row["limit"]:
            results.append(
                (
                    "FAIL",
                    d,
                    row,
                    f"capacity {d['capacity']} is above the limit {row['limit']}: lower it "
                    f"(foundry_capacity_overrides) or request more at {REQUEST}",
                )
            )
        elif d["capacity"] > row["limit"] - row["used"]:
            results.append(
                (
                    "WARN",
                    d,
                    row,
                    f"{row['limit'] - row['used']} left of {row['limit']} (this subscription's "
                    "existing deployments count as in use)",
                )
            )
        else:
            results.append(
                ("ok", d, row, f"{row['limit'] - row['used']} left of {row['limit']}")
            )
    return results


def report(results, loc) -> str:
    lines = [
        f"Foundry quota preflight ({loc or 'location unknown'}): "
        f"{sum(r[0] == 'FAIL' for r in results)} FAIL, {sum(r[0] == 'WARN' for r in results)} WARN, "
        f"{sum(r[0] == 'ok' for r in results)} ok",
        "",
        "| deployment | model | type | capacity | quota | result | detail |",
        "|---|---|---|---|---|---|---|",
    ]
    for status, d, row, why in results:
        lines.append(
            f"| {d['name']} | {d['model']} {d['version'] or ''} | {d['sku']} | {d['capacity']} | "
            f"{row['name'] if row else '-'} | {status} | {why} |"
        )
    return "\n".join(lines) + "\n"


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument(
        "--plan",
        required=True,
        help="terraform show -json of a plan that includes module.foundry",
    )
    ap.add_argument(
        "--usages-file",
        help="a saved usages API answer ({value: [...]}) instead of az rest",
    )
    ap.add_argument(
        "--subscription", help="default: the plan's subscription_id variable"
    )
    ap.add_argument("--location", help="default: the plan's location variable")
    ap.add_argument("--report", help="also write the table to this file")
    ap.add_argument(
        "--commands",
        action="store_true",
        help="print ADMIN az lines and IMPORT terraform lines for planned creates; do not check quota",
    )
    ap.add_argument("--az", default="az")
    a = ap.parse_args(argv)
    with open(a.plan, encoding="utf-8") as f:
        plan = json.load(f)
    if a.commands:
        rows = creates(plan)
        if not rows:
            sys.exit("foundry-quota: the plan creates no Foundry deployment")
        try:
            sys.stdout.write(command_text(rows))
        except ValueError as exc:
            sys.exit(
                f"foundry-quota: cognitive_account_id is missing or not an account id: {exc}"
            )
        return 0
    deps, sub, loc = planned(plan)
    sub, loc = a.subscription or sub, a.location or loc
    if not deps:
        print(
            "foundry-quota: the plan has no Foundry deployment (ci-ephemeral, or module.foundry not in the plan)"
        )
        return 0
    if a.usages_file:
        with open(a.usages_file, encoding="utf-8") as f:
            rows = json.load(f).get("value") or []
    else:
        if not sub or not loc:
            sys.exit(
                "foundry-quota: the plan names no subscription_id/location; pass --subscription and --location"
            )
        rows = usages_from_az(sub, loc, a.az)
    results = check(deps, index(rows))
    text = report(results, loc)
    if a.report:
        with open(a.report, "w", encoding="utf-8") as f:
            f.write(text)
    sys.stdout.write(text)
    return 1 if any(r[0] == "FAIL" for r in results) else 0


if __name__ == "__main__":
    sys.exit(main())
