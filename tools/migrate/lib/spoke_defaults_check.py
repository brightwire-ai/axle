#!/usr/bin/env python3
"""Check spoke agent-to-agent core seats and channel DM/group policy.

Pure, stdlib only. Each subcommand prints one line on stdout and exits 0 on
PASS or 1 on FAIL. Tokens and other secret-shaped values are never read into
the report: the policy check looks only at dmPolicy, allowFrom, groupPolicy,
and groupAllowFrom.

$include merge precedence (verified, not assumed)
------------------------------------------------
Read from the published gateway runtime openclaw@2026.10.35 (the pin in
services/gateway-image/Dockerfile):

- dist/includes-90Rlc1Tu.mjs, region src/config/includes.ts, IncludeProcessor.
  traverseInclude: load the $include file, then if the object also has sibling
  keys, return deepMerge(included, siblings). The included file is the merge
  target; sibling keys are the source.
- dist/deep-merge-D15Q7TVh.mjs, region src/infra/deep-merge.ts, mergeDeep,
  called as deepMerge with arrays: "concat". Nested objects merge recursively,
  a sibling primitive replaces the included primitive, and two arrays
  concatenate (included entries first, then sibling entries).

A live probe of resolveConfigIncludes on that package confirmed the rule:
overlay channels.msteams.dmPolicy "pairing" plus a base sibling dmPolicy
"open" resolved to "open", and overlay allowFrom ["from-overlay"] plus a
sibling ["*"] resolved to ["from-overlay", "*"]. Overlay accounts survived
because the base sibling object did not set accounts.

Account inheritance, after that merge, is a separate step:
dist/channel-account-config-CXH1mMpn.mjs, region
src/config/channel-account-config.ts, mergeAccountConfig: channel keys
except accounts, then account keys overwrite. An account-level dmPolicy
therefore beats the channel value. @openclaw/mattermost and
@openclaw/msteams 2026.10.35 both resolve accounts through that helper.

Unset dmPolicy defaults to pairing (plugin schema default). Unset
groupPolicy defaults to allowlist.
"""

from __future__ import annotations

import argparse
import json
import sys
from typing import Any

INCLUDE_KEY = "$include"
POLICY_KEYS = ("dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom")
CHANNELS = ("mattermost", "msteams")
DEFAULT_ACCOUNT = "default"
DM_DEFAULT = "pairing"
GROUP_DEFAULT = "allowlist"
DM_POLICIES = frozenset({"pairing", "allowlist", "open", "disabled"})
GROUP_POLICIES = frozenset({"open", "disabled", "allowlist"})


def load_json(path: str) -> Any:
    with open(path, encoding="utf-8") as fh:
        raw = fh.read().strip()
    if not raw:
        return {}
    return json.loads(raw)


def is_plain_object(value: Any) -> bool:
    return isinstance(value, dict)


def merge_include(included: Any, siblings: dict) -> Any:
    """Apply OpenClaw $include sibling precedence: deepMerge(included, siblings)."""
    return deep_merge(included, siblings)


def clone(value: Any) -> Any:
    if is_plain_object(value):
        return {key: clone(item) for key, item in value.items()}
    if isinstance(value, list):
        return [clone(item) for item in value]
    return value


def deep_merge(target: Any, source: Any) -> Any:
    """Match openclaw@2026.10.35 mergeDeep(..., {arrays: concat}). Source wins."""
    if isinstance(target, list) and isinstance(source, list):
        return [*target, *source]
    if not is_plain_object(target) or not is_plain_object(source):
        return clone(source)
    merged = {key: clone(value) for key, value in target.items()}
    for key, value in source.items():
        current = merged.get(key)
        if is_plain_object(value):
            merged[key] = (
                deep_merge(current, value) if is_plain_object(current) else clone(value)
            )
        elif isinstance(current, list) and isinstance(value, list):
            merged[key] = [*current, *value]
        else:
            merged[key] = clone(value)
    return merged


def sibling_keys(obj: dict) -> dict:
    return {key: value for key, value in obj.items() if key != INCLUDE_KEY}


def resolve_channels(base: Any, accounts: Any) -> dict:
    """Resolve base.channels against the overlay accounts document."""
    channels = base.get("channels") if is_plain_object(base) else None
    overlay = overlay_channels(accounts)
    if not is_plain_object(channels):
        return overlay if is_plain_object(overlay) else {}
    if INCLUDE_KEY in channels:
        included = overlay if is_plain_object(overlay) else {}
        merged = merge_include(included, sibling_keys(channels))
        return merged if is_plain_object(merged) else {}
    return channels


def overlay_channels(accounts: Any) -> dict:
    # Overlay accounts.local.json5 is keyed by channel id. The runtime does not
    # unwrap a {"channels": ...} wrapper.
    return accounts if is_plain_object(accounts) else {}


def merge_account(channel: dict, account: Any) -> dict:
    """Account keys overwrite channel defaults (mergeAccountConfig)."""
    base = {key: value for key, value in channel.items() if key != "accounts"}
    if is_plain_object(account):
        base.update(account)
    return base


def policy_view(cfg: dict) -> dict:
    return {key: cfg.get(key) for key in POLICY_KEYS}


def as_list(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    out = []
    for item in value:
        text = str(item).strip()
        if text:
            out.append(text)
    return out


def has_wildcard(entries: list[str]) -> bool:
    return any(item == "*" for item in entries)


def normalize_policy(policy: Any) -> str | None:
    if not isinstance(policy, str):
        return None
    text = policy.strip()
    return text or None


def check_side(
    policy: Any,
    allow: list[str],
    *,
    default: str,
    kind: str,
    account_id: str,
    allowed: frozenset[str],
) -> list[str]:
    errors = []
    effective = normalize_policy(policy)
    if effective is None:
        if policy is not None and not (isinstance(policy, str) and not policy.strip()):
            errors.append(f"{kind} unrecognized")
            return errors
        errors.append(f"{kind} unset (defaults to {default})")
        effective = default
    elif effective not in allowed:
        errors.append(f"{kind} unrecognized")
        return errors
    if effective == "pairing":
        errors.append(f"{kind} pairing")
    if effective == "disabled" and account_id == DEFAULT_ACCOUNT:
        errors.append(f"{kind} disabled on the default account")
    if effective == "open" and not has_wildcard(allow):
        errors.append(f"{kind} open without * in the allow list")
    if effective == "allowlist" and not allow:
        errors.append(f"{kind} allowlist with an empty allow list")
    return errors


def effective_policy_label(policy: Any, default: str, allowed: frozenset[str]) -> str:
    effective = normalize_policy(policy)
    if effective and effective in allowed:
        return effective
    if effective or (
        policy is not None and not (isinstance(policy, str) and not str(policy).strip())
    ):
        return "unrecognized"
    return f"unset/{default}"


def account_enabled(account: Any) -> bool:
    if not is_plain_object(account):
        return False
    return account.get("enabled", True) is not False


def channel_enabled(channel: Any) -> bool:
    return is_plain_object(channel) and channel.get("enabled") is True


def evaluate_surface(label: str, cfg: dict, account_id: str) -> tuple[bool, str]:
    view = policy_view(cfg)
    dm_allow = as_list(view["allowFrom"])
    group_allow = as_list(view["groupAllowFrom"])
    errors = []
    errors.extend(
        check_side(
            view["dmPolicy"],
            dm_allow,
            default=DM_DEFAULT,
            kind="dm",
            account_id=account_id,
            allowed=DM_POLICIES,
        )
    )
    errors.extend(
        check_side(
            view["groupPolicy"],
            group_allow,
            default=GROUP_DEFAULT,
            kind="group",
            account_id=account_id,
            allowed=GROUP_POLICIES,
        )
    )
    dm = effective_policy_label(view["dmPolicy"], DM_DEFAULT, DM_POLICIES)
    group = effective_policy_label(view["groupPolicy"], GROUP_DEFAULT, GROUP_POLICIES)
    status = "PASS" if not errors else "FAIL"
    detail = f"{label}: dm={dm} group={group} {status}"
    if errors:
        detail += " (" + "; ".join(errors) + ")"
    return (not errors, detail)


def evaluate_policy(base: Any, accounts: Any) -> dict:
    channels = resolve_channels(base, accounts)
    rows = []
    ok = True
    enabled_any = False
    for name in CHANNELS:
        channel = channels.get(name) if is_plain_object(channels) else None
        if not channel_enabled(channel):
            continue
        enabled_any = True
        accounts_map = (
            channel.get("accounts") if is_plain_object(channel.get("accounts")) else {}
        )
        surfaces: list[tuple[str, dict, str]] = []
        if accounts_map:
            ids = []
            # Synthesize the implicit default only when the overlay omitted it.
            if DEFAULT_ACCOUNT not in accounts_map:
                ids.append(DEFAULT_ACCOUNT)
            ids.extend(sorted(accounts_map))
            for account_id in ids:
                account = accounts_map.get(account_id, {})
                if account_id in accounts_map and not account_enabled(account):
                    if account_id == DEFAULT_ACCOUNT:
                        rows.append(
                            f"{name}/{DEFAULT_ACCOUNT}: dm=disabled group=disabled FAIL (default account disabled)"
                        )
                        ok = False
                    continue
                surfaces.append(
                    (
                        f"{name}/{account_id}",
                        merge_account(
                            channel, account if is_plain_object(account) else {}
                        ),
                        account_id,
                    )
                )
        else:
            # Flat channel (Teams has no accounts map): judge the channel itself.
            surfaces.append((name, merge_account(channel, {}), DEFAULT_ACCOUNT))
        if not surfaces:
            rows.append(f"{name}: no enabled account FAIL")
            ok = False
            continue
        for label, cfg, account_id in surfaces:
            passed, detail = evaluate_surface(label, cfg, account_id)
            rows.append(detail)
            if not passed:
                ok = False
    if not enabled_any:
        return {"ok": True, "line": "no enabled channel", "skipped": True}
    return {"ok": ok, "line": "; ".join(rows), "skipped": False}


def evaluate_a2a(floor: Any, core: list[str]) -> dict:
    doc = floor if is_plain_object(floor) else {}
    enabled = doc.get("enabled") is True
    if not enabled:
        return {"ok": False, "line": "enabled: false"}
    allow = doc.get("allow")
    if allow is None:
        allow_ids: list[str] = []
    elif isinstance(allow, list):
        allow_ids = [str(item) for item in allow]
    else:
        return {"ok": False, "line": "allow is not a list"}
    if not allow_ids:
        return {
            "ok": True,
            "line": "enabled, allow empty (every agent of this gateway)",
        }
    # openclaw@2026.10.35 tools.agentToAgent.allow accepts * patterns; * matches every agent.
    if any(item.strip() == "*" for item in allow_ids):
        return {
            "ok": True,
            "line": "enabled, allow * (every agent of this gateway)",
        }
    missing = [seat for seat in core if seat not in allow_ids]
    if missing:
        return {
            "ok": False,
            "line": "missing " + ", ".join(missing),
        }
    return {
        "ok": True,
        "line": "enabled, allow covers " + ",".join(core),
    }


def parse_core(raw: str) -> list[str]:
    seats = [part.strip() for part in raw.split(",") if part.strip()]
    if not seats:
        raise argparse.ArgumentTypeError("core list is empty")
    return seats


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    a2a = sub.add_parser("a2a")
    a2a.add_argument(
        "--floor", required=True, help="Parsed overlay/agent-to-agent.local.json5"
    )
    a2a.add_argument("--core", required=True, type=parse_core)
    policy = sub.add_parser("policy")
    policy.add_argument("--base", required=True, help="Base openclaw.json (ConfigMap)")
    policy.add_argument(
        "--accounts", required=True, help="Parsed overlay accounts.local.json5"
    )
    args = ap.parse_args(argv)

    try:
        if args.cmd == "a2a":
            result = evaluate_a2a(load_json(args.floor), args.core)
        else:
            result = evaluate_policy(load_json(args.base), load_json(args.accounts))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"spoke-defaults: {exc}")
        return 1

    print(result["line"])
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
