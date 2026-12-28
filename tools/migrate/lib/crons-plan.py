#!/usr/bin/env python3
"""crons-plan.py --slug <slug> --spec crons.yaml [--current <json file> --actions --prune 0|1]

Validates a tenant content repository's crons.yaml (schema lib/crons.schema.json, plus the
cron-job-authoring rules: isolated, light context, explicit timeout, explicit owner, no unbounded
premium lanes) and, with --current, diffs it against `openclaw cron list --all --json` to emit the
`openclaw cron add|edit|disable|remove` argv per job. Pure; no cluster access; prints JSON.
"""

import argparse
import json
import re
import sys

try:
    import yaml
except ImportError:
    sys.exit("python3-yaml is required")

SLUG_RE = re.compile(r"^[a-z][a-z0-9-]{1,30}[a-z0-9]$")
KEY_RE = re.compile(r"^axle\.[a-z0-9-]+(\.[a-z0-9-]+)+$")
EVERY_RE = re.compile(r"^[1-9][0-9]*(m|h|d)$")
NECESSITY = {"keep_critical", "ops", "review", "optional"}
ACCOUNT_RE = re.compile(r"^[a-z0-9_-]+$")
SECRET_RE = re.compile(
    r"(?i)(api[_-]?key|secret|password|token)\s*[:=]\s*\S{12,}|sk-[A-Za-z0-9]{20,}|xox[abp]-|ghp_[A-Za-z0-9]{20,}"
)


def fail(msg):
    sys.exit(f"crons.yaml: {msg}")


def load(slug, path):
    d = yaml.safe_load(open(path)) or {}
    if d.get("apiVersion") != "axle.dev/v1" or d.get("kind") != "SpokeCrons":
        fail("apiVersion must be axle.dev/v1 and kind SpokeCrons")
    prefix = d.get("declarationPrefix") or f"axle.{slug}."
    if not prefix.startswith("axle.") or not prefix.endswith("."):
        fail("declarationPrefix must look like axle.<slug>.")
    jobs, names, keys = [], set(), set()
    for j in d.get("jobs") or []:
        for req in ("name", "declarationKey", "agent", "message"):
            if not j.get(req):
                fail(f"job {j.get('name')!r}: {req} is required")
        if not re.match(r"^[a-z][a-z0-9-]{1,60}$", j["name"]):
            fail(f"job {j['name']}: name must be a lowercase slug")
        if j["name"] in names:
            fail(f"duplicate job name {j['name']}")
        if not KEY_RE.match(j["declarationKey"]) or not j["declarationKey"].startswith(
            prefix
        ):
            fail(f"job {j['name']}: declarationKey must start with {prefix}")
        if j["declarationKey"] in keys:
            fail(f"duplicate declarationKey {j['declarationKey']}")
        if bool(j.get("cron")) == bool(j.get("every")):
            fail(f"job {j['name']}: exactly one of cron / every")
        if j.get("cron") and len(str(j["cron"]).split()) not in (5, 6):
            fail(f"job {j['name']}: cron needs 5 or 6 fields")
        if j.get("every") and not EVERY_RE.match(str(j["every"])):
            fail(f"job {j['name']}: every must look like 30m / 6h / 1d")
        t = int(j.get("timeoutSeconds", 600))
        if not 60 <= t <= 3600:
            fail(f"job {j['name']}: timeoutSeconds 60..3600")
        if j.get("necessity", "ops") not in NECESSITY:
            fail(f"job {j['name']}: necessity one of {sorted(NECESSITY)}")
        msg = str(j["message"]).strip()
        if not 20 <= len(msg) <= 6000:
            fail(f"job {j['name']}: message 20..6000 chars")
        if SECRET_RE.search(msg) or SECRET_RE.search(str(j.get("description", ""))):
            fail(
                f"job {j['name']}: message/description looks like it carries a credential"
            )
        deliver = str(j.get("deliver", "none"))
        if deliver != "none" and not re.match(
            r"^[a-z]+:(channel|user|dm):[A-Za-z0-9_-]+$", deliver
        ):
            fail(f"job {j['name']}: deliver is none or <channel>:channel:<id>")
        account = j.get("account")
        if account is not None:
            account = str(account)
            if not ACCOUNT_RE.match(account):
                fail(f"job {j['name']}: account must match ^[a-z0-9_-]+$")
            if deliver == "none":
                fail(f"job {j['name']}: account needs a deliver target")
        names.add(j["name"])
        keys.add(j["declarationKey"])
        jobs.append(
            {
                "name": j["name"],
                "declarationKey": j["declarationKey"],
                "agent": j["agent"],
                "cron": j.get("cron"),
                "every": j.get("every"),
                "tz": j.get("tz", "UTC"),
                "timeoutSeconds": t,
                "model": j.get("model"),
                "necessity": j.get("necessity", "ops"),
                "costCenter": j.get("costCenter", "spoke"),
                "deliver": deliver,
                "account": account,
                "enabled": bool(j.get("enabled", True)),
                "description": str(j.get("description", "")).strip(),
                "message": msg,
            }
        )
    return {"declarationPrefix": prefix, "jobs": jobs}


def description(j):
    return f"[[owner:{j['agent']}]] [[necessity:{j['necessity']}]] [[cost_center:{j['costCenter']}]] {j['description']}".strip()


def add_argv(j, edit_id=None):
    # `cron edit` has no --declaration-key (the key is fixed at add; edit addresses the job by id).
    argv = (
        ["cron", "edit", edit_id]
        if edit_id
        else ["cron", "add", "--declaration-key", j["declarationKey"]]
    )
    argv += [
        "--name",
        j["name"],
        "--agent",
        j["agent"],
        "--session",
        "isolated",
        "--light-context",
        "--timeout-seconds",
        str(j["timeoutSeconds"]),
        "--description",
        description(j),
        "--message",
        j["message"],
        "--json",
    ]
    if j["cron"]:
        argv += ["--cron", str(j["cron"]), "--tz", j["tz"]]
    else:
        argv += ["--every", str(j["every"])]
    if j["model"]:
        argv += ["--model", j["model"]]
    if j["deliver"] == "none":
        argv += ["--no-deliver"]
    else:
        ch, _, to = j["deliver"].partition(":")
        argv += ["--announce", "--channel", ch, "--to", to, "--best-effort-deliver"]
        if j.get("account"):
            argv += ["--account", j["account"]]
    if not j["enabled"] and not edit_id:
        argv += ["--disabled"]
    return argv


def differs(j, cur):
    sch = cur.get("schedule") or {}
    pay = cur.get("payload") or {}
    cur_dl = cur.get("delivery") or {}
    dl = cur_dl.get("mode", "none")
    want_dl = "none" if j["deliver"] == "none" else "announce"
    if j["cron"] and (
        sch.get("kind") != "cron"
        or sch.get("expr") != str(j["cron"])
        or (sch.get("tz") or "UTC") != j["tz"]
    ):
        return "schedule"
    if j["every"]:
        n, unit = int(j["every"][:-1]), j["every"][-1]
        ms = n * {"m": 60_000, "h": 3_600_000, "d": 86_400_000}[unit]
        if sch.get("kind") != "every" or sch.get("everyMs") != ms:
            return "schedule"
    if cur.get("agentId") != j["agent"]:
        return "agent"
    if (pay.get("message") or "").strip() != j["message"]:
        return "message"
    if pay.get("timeoutSeconds") != j["timeoutSeconds"]:
        return "timeout"
    if (pay.get("model") or None) != j["model"]:
        return "model"
    if not pay.get("lightContext"):
        return "lightContext"
    if dl != want_dl:
        return "delivery"
    # Only a declared account is compared: `cron edit` has no flag to clear one, so an undeclared
    # account would yield an edit that never converges.
    if (
        want_dl == "announce"
        and j.get("account")
        and cur_dl.get("accountId") != j["account"]
    ):
        return "account"
    if (cur.get("description") or "") != description(j):
        return "description"
    if bool(cur.get("enabled", True)) != j["enabled"]:
        return "enabled"
    return None


def actions(plan, current, prune):
    by_key = {c.get("declarationKey"): c for c in current if c.get("declarationKey")}
    out = []
    for j in plan["jobs"]:
        cur = by_key.get(j["declarationKey"])
        if not cur:
            out.append(
                {
                    "op": "add",
                    "name": j["name"],
                    "declarationKey": j["declarationKey"],
                    "argv": add_argv(j),
                }
            )
            continue
        why = differs(j, cur)
        if why:
            argv = add_argv(j, edit_id=cur["id"])
            out.append(
                {
                    "op": "edit",
                    "name": j["name"],
                    "declarationKey": j["declarationKey"],
                    "reason": why,
                    "argv": argv,
                }
            )
            if bool(cur.get("enabled", True)) != j["enabled"]:
                out.append(
                    {
                        "op": "enable" if j["enabled"] else "disable",
                        "name": j["name"],
                        "declarationKey": j["declarationKey"],
                        "argv": [
                            "cron",
                            "enable" if j["enabled"] else "disable",
                            cur["id"],
                            "--json",
                        ],
                    }
                )
        else:
            out.append(
                {"op": "keep", "name": j["name"], "declarationKey": j["declarationKey"]}
            )
    declared = {j["declarationKey"] for j in plan["jobs"]}
    for c in current:
        k = c.get("declarationKey") or ""
        if k.startswith(plan["declarationPrefix"]) and k not in declared:
            if prune:
                out.append(
                    {
                        "op": "remove",
                        "name": c.get("name"),
                        "declarationKey": k,
                        "reason": "undeclared",
                        "argv": ["cron", "rm", c["id"], "--json"],
                    }
                )
            elif c.get("enabled", True):
                out.append(
                    {
                        "op": "disable",
                        "name": c.get("name"),
                        "declarationKey": k,
                        "reason": "undeclared",
                        "argv": ["cron", "disable", c["id"], "--json"],
                    }
                )
            else:
                out.append(
                    {
                        "op": "keep",
                        "name": c.get("name"),
                        "declarationKey": k,
                        "reason": "undeclared, already disabled",
                    }
                )
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--slug", required=True)
    ap.add_argument("--spec", required=True)
    ap.add_argument("--current")
    ap.add_argument("--actions", action="store_true")
    ap.add_argument("--prune", default="0")
    a = ap.parse_args()
    if not SLUG_RE.match(a.slug):
        fail("bad slug")
    plan = load(a.slug, a.spec)
    if a.actions:
        current = json.load(open(a.current)) if a.current else []
        print(json.dumps(actions(plan, current, a.prune in ("1", "true"))))
    else:
        print(json.dumps(plan))


if __name__ == "__main__":
    main()
