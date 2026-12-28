#!/usr/bin/env python3
"""Per-profile cooldown/disable health in `models.authStatus` (Model sign-ins, MS02).

openclaw@2026.9.5 `models.authStatus` reports each auth profile's credential
status (ok / expiring / expired / missing) but not the runtime usage state the
auth store keeps in `usageStats[profileId]`: `cooldownUntil` (rate limit),
`disabledUntil` and `disabledReason` (billing / auth_permanent, see
subscription-quota-cooldown). The hub needs those to tell "signed in but
quota exhausted until Monday" from "sign-in required".

This patch adds to every profile object in the response

    health?: { cooldownUntil?: <ms>, disabledUntil?: <ms>, disabledReason?: <string> }

taken from `store.usageStats?.[profileId]` when any of the three is set.
Numbers are epoch ms, the reason is a short enum-like string. Nothing secret
(no token, no email, no credential stamp) is copied. Profiles without usage
state are unchanged.

An active short `auth` cooldown (`cooldownReason === "auth"` and
`cooldownUntil` still ahead, which is how openclaw@2026.9.5 records a 401
that is not `auth_permanent`) is reported as `disabledReason: "auth"`. The
Control API and the sidecar already treat that as sign-in required. A billing
or rate-limit cooldown is left as a cooldown. An `auth` cooldown that has
already ended is not relabeled, so the profile can show signed in again.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args  # noqa: E402

MARKER = "/* axle auth-status-health */"

# 1. Helper, defined right before readModelAuthStatusFacts (same module scope).
OLD_HEAD = "function readModelAuthStatusFacts(snapshot, refresh, now) {"
NEW_HEAD = (
    f"function axleProfileHealth(stats) {MARKER}\n"
    "{\n"
    "\tif (!stats || typeof stats !== \"object\") return {};\n"
    "\tconst health = {};\n"
    "\tif (typeof stats.cooldownUntil === \"number\" && Number.isFinite(stats.cooldownUntil)) health.cooldownUntil = stats.cooldownUntil;\n"
    "\tif (typeof stats.disabledUntil === \"number\" && Number.isFinite(stats.disabledUntil)) health.disabledUntil = stats.disabledUntil;\n"
    "\tif (typeof stats.disabledReason === \"string\" && stats.disabledReason) health.disabledReason = stats.disabledReason.slice(0, 64);\n"
    "\telse if (stats.cooldownReason === \"auth\" && typeof health.cooldownUntil === \"number\" && health.cooldownUntil > Date.now()) health.disabledReason = \"auth\";\n"
    "\treturn Object.keys(health).length ? { health } : {};\n"
    "}\n"
    "function readModelAuthStatusFacts(snapshot, refresh, now) {"
)

# 2. The per-profile object returned from `profiles: prov.profiles.map(...)`.
OLD_PROFILE = "\t\t\t\t\t\tif (logoutProfileIds.has(prof.profileId)) profile.logoutSupported = true;\n"
NEW_PROFILE = (
    "\t\t\t\t\t\tif (logoutProfileIds.has(prof.profileId)) profile.logoutSupported = true;\n"
    f"\t\t\t\t\t\tObject.assign(profile, axleProfileHealth(store.usageStats?.[prof.profileId])); {MARKER}\n"
)


def main() -> None:
    args = parse_args("models.authStatus per-profile health")
    path = find_one(args.dist, "models-auth-status-*.js", must_contain=OLD_HEAD)
    src = open(path, encoding="utf-8").read()
    name = os.path.basename(path)
    if MARKER in src:
        print(f"  already applied: {name}")
        return
    for old in (OLD_HEAD, OLD_PROFILE):
        n = src.count(old)
        if n != 1:
            print(f"ERROR: anchor count {n} in {name}: {old[:70]!r}", file=sys.stderr)
            sys.exit(1)
    # The profile anchor must sit inside the `profiles: prov.profiles.map(` block,
    # where `prof` and `store` are in scope.
    block = src.find("profiles: prov.profiles.map((prof) => {")
    at = src.index(OLD_PROFILE)
    if block < 0 or not (block < at):
        print(f"ERROR: profile anchor is not inside profiles map in {name}", file=sys.stderr)
        sys.exit(1)
    if args.mode == "check":
        print(f"  anchor ok: {name}")
        return
    src = src.replace(OLD_HEAD, NEW_HEAD, 1).replace(OLD_PROFILE, NEW_PROFILE, 1)
    open(path, "w", encoding="utf-8").write(src)
    print(f"  patched: {name}")


if __name__ == "__main__":
    main()
