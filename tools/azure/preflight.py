#!/usr/bin/env python3
"""preflight.py --region <region> --profile <small|standard|ci-ephemeral> [--fix]

One read-only pass over the checks in docs/runbooks/azure-hub-install.md "Preflight checklist" (P2, P3, P4, P5, P8,
P9), run as the Terraform identity right after verify-sp.sh. It prints the profile_overrides and entra_* lines to
put in terraform.tfvars, and exits non-zero only on a blocker (a size this subscription cannot offer, regional cores
still under the profile's need, or a workload family that cannot hold the nodes even with a second pool).

  python3 tools/azure/preflight.py --region eastus2 --profile standard

--fix raises the regional cores quota to at least 24 (az quota update). Family quotas are not raised: the API
returns QuotaNotAvailableForResource (#1074). A standard profile that needs 12 vCPU against a family limit of 10
is printed as workload_node_count = 2 plus workload_extra_pool on another offered 4-vCPU size, so the cluster still
has three workload nodes (#1161).

Foundry quota is foundry-quota.py on the foundry plan. Pass --foundry-plan to run it; a FAIL there is a blocker.
P1, P6, P7 and P10-P16 are not Azure resource checks and stay in the runbook.

The size and vCPU table matches terraform/azure/envs/_template/main.tf. python3 stdlib only; prints no secret.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys

# name.value in `az vm list-usage`, and vCPUs, for the sizes the profiles use.
SIZES = {
    "Standard_D2as_v5": {"vcpu": 2, "family": "standardDAsv5Family"},
    "Standard_E4as_v5": {"vcpu": 4, "family": "standardEAsv5Family"},
    "Standard_D2as_v6": {"vcpu": 2, "family": "standardDAsv6Family"},
    "Standard_E4as_v6": {"vcpu": 4, "family": "standardEAsv6Family"},
    "Standard_D4ads_v6": {"vcpu": 4, "family": "standardDAdsV6Family"},
    "Standard_E4as_v7": {"vcpu": 4, "family": "standardEAsv7Family"},
}
FALLBACK = {
    "Standard_D2as_v5": "Standard_D2as_v6",
    "Standard_E4as_v5": "Standard_E4as_v6",
}
ALT_WORKLOAD = ("Standard_E4as_v6", "Standard_E4as_v7", "Standard_D4ads_v6")
P1_SKUS = ("AAD_PREMIUM", "AAD_PREMIUM_P2", "SPB", "SPE_E3", "SPE_E5")

# Keep in step with terraform/azure/envs/_template/main.tf profiles.
PROFILES = {
    "small": {
        "system_size": "Standard_D2as_v5",
        "system_count": 2,
        "workload_size": "Standard_E4as_v5",
        "workload_count": 2,
        "zones": ["1", "2"],
        "postgres_ha": False,
    },
    "standard": {
        "system_size": "Standard_D2as_v5",
        "system_count": 2,
        "workload_size": "Standard_E4as_v5",
        "workload_count": 3,
        "zones": ["1", "2", "3"],
        "postgres_ha": True,
    },
    "ci-ephemeral": {
        "system_size": "Standard_D2as_v5",
        "system_count": 1,
        "workload_size": "Standard_E4as_v5",
        "workload_count": 2,
        "zones": ["1"],
        "postgres_ha": False,
    },
}


def az_json(az: str, args: list[str]):
    r = subprocess.run([az, *args], capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit(f"preflight: az {' '.join(args[:6])} failed: {r.stderr.strip()[:300]}")
    if not r.stdout.strip():
        return None
    return json.loads(r.stdout)


def usage_row(rows, name: str) -> tuple[int | None, int]:
    for row in rows or []:
        if ((row.get("name") or {}).get("value")) == name:
            return int(row.get("limit") or 0), int(row.get("currentValue") or 0)
    return None, 0


def offered_zones(sku_doc, size: str, region: str) -> list[str] | None:
    """Zones where size can be used, [] when restricted everywhere, None when the SKU list lacks it."""
    region = region.lower()
    for item in (sku_doc or {}).get("value") or []:
        if item.get("resourceType") != "virtualMachines" or item.get("name") != size:
            continue
        zones: list[str] = []
        for info in item.get("locationInfo") or []:
            if str(info.get("location", "")).lower() == region:
                zones = [str(z) for z in (info.get("zones") or [])]
        blocked: set[str] = set()
        everywhere = False
        for restriction in item.get("restrictions") or []:
            info = restriction.get("restrictionInfo") or {}
            locs = [str(x).lower() for x in (info.get("locations") or [])]
            if locs and region not in locs:
                continue
            rzones = [str(z) for z in (info.get("zones") or [])]
            if rzones:
                blocked.update(rzones)
            else:
                everywhere = True
        if everywhere:
            return []
        return [z for z in zones if z not in blocked]
    return None


def ha_supported(doc) -> bool | None:
    found = False
    good = False

    def walk(node):
        nonlocal found, good
        if isinstance(node, dict):
            for key, value in node.items():
                if "zoneredundantha" in key.lower():
                    found = True
                    if value in (True, "true", "True", "Enabled", "enabled"):
                        good = True
                else:
                    walk(value)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(doc)
    if not found:
        return None
    return good


def p1_present(doc) -> bool:
    rows = doc.get("value") if isinstance(doc, dict) else doc
    parts = [row.get("skuPartNumber") for row in (rows or []) if isinstance(row, dict)]
    return any(
        part in P1_SKUS or (isinstance(part, str) and part.startswith("EMS"))
        for part in parts
    )


def clashing_names(doc) -> list[str]:
    if isinstance(doc, list) and doc and isinstance(doc[0], str):
        return [n for n in doc if n.startswith("Axle")]
    rows = doc if isinstance(doc, list) else []
    return [
        row.get("displayName")
        for row in rows
        if isinstance(row, dict) and str(row.get("displayName", "")).startswith("Axle")
    ]


def hcl_value(value) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, str):
        return json.dumps(value)
    if isinstance(value, list):
        return "[" + ", ".join(hcl_value(v) for v in value) + "]"
    if isinstance(value, dict):
        inner = "\n".join(
            f"    {key} = {hcl_value(item)}" for key, item in value.items()
        )
        return "{\n" + inner + "\n  }"
    raise TypeError(type(value))


def hcl_block(title: str, values: dict) -> str:
    if not values:
        return f"{title} = {{}}\n"
    body = "\n".join(f"  {key} = {hcl_value(value)}" for key, value in values.items())
    return f"{title} = {{\n{body}\n}}\n"


def choose_size(sku_doc, size: str, region: str) -> tuple[str, list[str], str | None]:
    """(size to use, zones that size offers, blocker or None). Prefer the profile size, else its v6 fallback."""
    offered = offered_zones(sku_doc, size, region)
    if offered:
        return size, offered, None
    fallback = FALLBACK.get(size)
    if fallback:
        offered = offered_zones(sku_doc, fallback, region)
        if offered:
            return fallback, offered, None
    if offered is None and (
        fallback is None or offered_zones(sku_doc, fallback, region) is None
    ):
        return size, [], f"{size} is not in the SKU list for {region}"
    return (
        size,
        [],
        f"{size} is not offered in {region}"
        + (f" (nor {fallback})" if fallback else ""),
    )


def evaluate(
    profile_name: str, region: str, usages, sku_doc, postgres, graph, apps
) -> tuple[dict, dict, list[str], list[str]]:
    profile = PROFILES[profile_name]
    overrides: dict = {}
    entra: dict = {}
    blockers: list[str] = []
    notes: list[str] = []

    system_size, _system_zones, system_block = choose_size(
        sku_doc, profile["system_size"], region
    )
    work_size, work_zones, work_block = choose_size(
        sku_doc, profile["workload_size"], region
    )
    if system_block:
        blockers.append(system_block)
    elif system_size != profile["system_size"]:
        overrides["system_node_vm_size"] = system_size
        notes.append(f"{profile['system_size']} is not offered; using {system_size}")
    if work_block:
        blockers.append(work_block)
    elif work_size != profile["workload_size"]:
        overrides["workload_node_vm_size"] = work_size
        notes.append(
            f"{profile['workload_size']} is not offered; using {work_size}. as_v6 has no local disk; keep the OS disk Managed"
        )
    if work_zones:
        wanted = [z for z in profile["zones"] if z in work_zones]
        use = wanted or work_zones
        if use != profile["zones"]:
            overrides["workload_node_zones"] = use
            notes.append(f"workload zones offered here: {', '.join(use)}")

    workload_count = profile["workload_count"]
    extra_vcpu = 0
    if work_size in SIZES and not work_block:
        family = SIZES[work_size]["family"]
        limit, _used = usage_row(usages, family)
        need = workload_count * SIZES[work_size]["vcpu"]
        if limit is None:
            notes.append(f"no {family} row in vm list-usage; compare P4 by hand")
        elif limit < need:
            two = 2 * SIZES[work_size]["vcpu"]
            alt = None
            alt_zones: list[str] = []
            for candidate in ALT_WORKLOAD:
                if candidate == work_size or SIZES[candidate]["family"] == family:
                    continue
                zones = offered_zones(sku_doc, candidate, region) or []
                if zones:
                    alt, alt_zones = candidate, zones
                    break
            if workload_count > 2 and limit >= two and alt:
                overrides["workload_node_count"] = 2
                use_zones = [z for z in profile["zones"] if z in alt_zones] or alt_zones
                overrides["workload_extra_pool"] = {
                    "vm_size": alt,
                    "node_count": 1,
                    "zones": use_zones,
                }
                extra_vcpu = SIZES[alt]["vcpu"]
                workload_count = 2
                notes.append(
                    f"{family} limit {limit} is under {need} vCPU. "
                    f"Two {work_size} plus one {alt} stays inside the per-family quota of 10 and keeps three workload nodes"
                )
            else:
                blockers.append(
                    f"{family} limit {limit} cannot hold {profile['workload_count']} x {work_size} ({need} vCPU). "
                    "The quota API cannot raise a VM family (QuotaNotAvailableForResource). "
                    f"Request {need} vCPU for that family before the install, or offer another 4-vCPU size so "
                    "workload_extra_pool can take the third node"
                )

    regional, _used = usage_row(usages, "cores")
    system_vcpu = (
        SIZES[system_size]["vcpu"]
        if system_size in SIZES
        else SIZES[profile["system_size"]]["vcpu"]
    )
    work_vcpu = (
        SIZES[work_size]["vcpu"]
        if work_size in SIZES
        else SIZES[profile["workload_size"]]["vcpu"]
    )
    # System nodes, the workload nodes we kept, an extra-pool node, and one surge node of the system size.
    need_cores = (
        profile["system_count"] * system_vcpu
        + workload_count * work_vcpu
        + extra_vcpu
        + system_vcpu
    )
    if regional is None:
        notes.append("no regional cores row in vm list-usage")
    else:
        notes.append(
            f"regional cores limit {regional}, profile need {need_cores} (system + workload + one surge node)"
        )
        if regional < need_cores:
            blockers.append(
                f"regional cores limit {regional} is under {need_cores}. "
                f"Re-run with --fix (raises it to {max(need_cores, 24)}) or run the P2 quota update"
            )

    if profile["postgres_ha"]:
        ha = ha_supported(postgres)
        if ha is False:
            overrides["postgres_ha_enabled"] = False
            notes.append(
                "Postgres zone-redundant HA is not offered; postgres_ha_enabled = false"
            )
        elif ha is None:
            notes.append(
                "Postgres SKU list did not say whether zone-redundant HA is offered; check P5 if the postgres stage fails"
            )

    if graph is not None and not p1_present(graph):
        entra["entra_group_assignment_enabled"] = False
        notes.append(
            "no Entra ID P1 SKU; hub admins are assigned to the sign-in app one by one"
        )
    names = clashing_names(apps or [])
    if names:
        entra["entra_display_name_prefix"] = "Axle Azure"
        notes.append(
            "existing app names that would clash with the Axle prefix: "
            + ", ".join(names)
        )
    return overrides, entra, blockers, notes


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument("--region", required=True)
    ap.add_argument("--profile", required=True, choices=sorted(PROFILES))
    ap.add_argument("--subscription", help="default: the signed-in subscription")
    ap.add_argument(
        "--fix",
        action="store_true",
        help="raise the regional cores quota when it is under the profile's need",
    )
    ap.add_argument(
        "--foundry-plan",
        help="also run foundry-quota.py on this plan; a FAIL is a blocker",
    )
    ap.add_argument("--az", default="az")
    a = ap.parse_args(argv)

    account = az_json(a.az, ["account", "show", "-o", "json"]) or {}
    sub = a.subscription or account.get("id")
    if not sub:
        sys.exit(
            "preflight: az account show returned no subscription; pass --subscription"
        )
    usages = az_json(a.az, ["vm", "list-usage", "--location", a.region, "-o", "json"])
    sku_url = (
        "https://management.azure.com/subscriptions/"
        + sub
        + "/providers/Microsoft.Compute/skus?api-version=2021-07-01&$filter=location eq '"
        + a.region
        + "'"
    )
    skus = az_json(a.az, ["rest", "--method", "get", "--url", sku_url, "-o", "json"])
    postgres = az_json(
        a.az,
        [
            "postgres",
            "flexible-server",
            "list-skus",
            "--location",
            a.region,
            "-o",
            "json",
        ],
    )
    try:
        graph = az_json(
            a.az,
            [
                "rest",
                "--method",
                "get",
                "--url",
                "https://graph.microsoft.com/v1.0/subscribedSkus",
                "-o",
                "json",
            ],
        )
    except SystemExit as exc:
        graph = None
        print(
            f"preflight: Graph subscribedSkus was refused; set entra_group_assignment_enabled = false if unsure ({exc})",
            file=sys.stderr,
        )
    apps = az_json(
        a.az,
        [
            "ad",
            "app",
            "list",
            "--filter",
            "startswith(displayName,'Axle')",
            "--query",
            "[].displayName",
            "-o",
            "json",
        ],
    )

    overrides, entra, blockers, notes = evaluate(
        a.profile, a.region, usages, skus, postgres, graph, apps
    )
    if a.fix and any(line.startswith("regional cores limit") for line in blockers):
        target = 24
        for line in blockers:
            if line.startswith("regional cores limit"):
                need = int(line.split(" is under ", 1)[1].split(".", 1)[0])
                target = max(need, 24)
        scope = f"/subscriptions/{sub}/providers/Microsoft.Compute/locations/{a.region}"
        az_json(
            a.az,
            [
                "quota",
                "update",
                "--resource-name",
                "cores",
                "--resource-type",
                "dedicated",
                "--scope",
                scope,
                "--limit-object",
                f"value={target}",
                "-o",
                "json",
            ],
        )
        blockers = [b for b in blockers if not b.startswith("regional cores limit")]
        notes.append(f"requested regional cores quota {target}")

    if a.foundry_plan:
        import pathlib

        tool = pathlib.Path(__file__).resolve().parent / "foundry-quota.py"
        r = subprocess.run(
            [sys.executable, str(tool), "--plan", a.foundry_plan],
            capture_output=True,
            text=True,
        )
        sys.stderr.write(r.stdout)
        if r.stderr:
            sys.stderr.write(r.stderr)
        if r.returncode != 0:
            blockers.append("foundry-quota.py reported a FAIL (see the table above)")

    print(f"preflight: {a.profile} {a.region}: {len(blockers)} blocker(s)")
    for note in notes:
        print(f"note: {note}")
    for blocker in blockers:
        print(f"blocker: {blocker}")
    sys.stdout.write("\n" + hcl_block("profile_overrides", overrides))
    for key, value in entra.items():
        print(f"{key} = {hcl_value(value)}")
    return 1 if blockers else 0


if __name__ == "__main__":
    sys.exit(main())
