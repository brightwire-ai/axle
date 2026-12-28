#!/usr/bin/env python3
"""Verify a spoke's observed OpenClaw runtime version during acceptance (#2583).

Evaluates runtime support strictly against the observed gateway OpenClaw version (never silently
falling back to the chart-declared version). Fails closed when:
- the observed runtime version is missing or "unknown",
- the sidecar's observed version disagrees with the gateway container's installed package version,
- the observed runtime version is outside the supported OpenClaw range (even when the chart default
  looks supported).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys

DEFAULT_SUPPORTED_RANGE = ">=2026.9.5 <2027.0.0"

_SEMVER_RE = re.compile(
    r"^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$"
)
_EMBEDDED_SEMVER_RE = re.compile(
    r"(?:^|[\svV])(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:$|[\s(])"
)
_COMPARATOR_RE = re.compile(r"^(>=|<=|>|<|=|\^|~)?(.+)$")


def normalize_version(raw: object) -> str | None:
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text or len(text) > 128 or any(ch in text for ch in ("\0", "\r", "\n")):
        return None
    if text.lower() in ("unknown", "dev", "null", "undefined"):
        return None
    stripped = re.sub(r"^[vV](?=\d)", "", text)
    if _SEMVER_RE.match(stripped):
        return stripped
    m = _EMBEDDED_SEMVER_RE.search(text)
    if m and _SEMVER_RE.match(m.group(1)):
        return m.group(1)
    return None


def parse_semver(version: str) -> tuple[int, int, int, tuple[str, ...]] | None:
    norm = normalize_version(version)
    if not norm:
        return None
    m = _SEMVER_RE.match(norm)
    if not m:
        return None
    pre = tuple(m.group(4).split(".")) if m.group(4) else ()
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)), pre)


def compare_semver(
    a: tuple[int, int, int, tuple[str, ...]],
    b: tuple[int, int, int, tuple[str, ...]],
) -> int:
    if a[:3] != b[:3]:
        return -1 if a[:3] < b[:3] else 1
    ap, bp = a[3], b[3]
    if not ap and not bp:
        return 0
    if not ap:
        return 1
    if not bp:
        return -1
    for ai, bi in zip(ap, bp, strict=False):
        if ai == bi:
            continue
        an, bn = ai.isdigit(), bi.isdigit()
        if an and bn:
            return -1 if int(ai) < int(bi) else 1
        if an != bn:
            return -1 if an else 1
        return -1 if ai < bi else 1
    if len(ap) == len(bp):
        return 0
    return -1 if len(ap) < len(bp) else 1


def _parse_comparator(
    token: str,
) -> tuple[str, tuple[int, int, int, tuple[str, ...]]] | None:
    m = _COMPARATOR_RE.match(token.strip())
    if not m:
        return None
    op = m.group(1) or "="
    target = parse_semver(m.group(2))
    if target is None:
        return None
    return (op, target)


def _matches_comparator(
    ver: tuple[int, int, int, tuple[str, ...]],
    comp: tuple[str, tuple[int, int, int, tuple[str, ...]]],
) -> bool:
    op, target = comp
    cmp = compare_semver(ver, target)
    if op == ">=":
        return cmp >= 0
    if op == "<=":
        return cmp <= 0
    if op == ">":
        return cmp > 0
    if op == "<":
        return cmp < 0
    if op == "=":
        return cmp == 0
    if op == "~":
        upper = (target[0], target[1] + 1, 0, ())
        return cmp >= 0 and compare_semver(ver, upper) < 0
    if op == "^":
        if target[0] > 0:
            upper = (target[0] + 1, 0, 0, ())
        elif target[1] > 0:
            upper = (0, target[1] + 1, 0, ())
        else:
            upper = (0, 0, target[2] + 1, ())
        return cmp >= 0 and compare_semver(ver, upper) < 0
    return False


def _parse_range(
    supported_range: str,
) -> list[list[tuple[str, tuple[int, int, int, tuple[str, ...]]]]] | None:
    if not isinstance(supported_range, str) or not supported_range.strip():
        return None
    raw_clauses = supported_range.split("||")
    parsed_clauses: list[list[tuple[str, tuple[int, int, int, tuple[str, ...]]]]] = []
    for raw_clause in raw_clauses:
        trimmed = raw_clause.strip()
        if not trimmed:
            return None
        comps: list[tuple[str, tuple[int, int, int, tuple[str, ...]]]] = []
        for tok in trimmed.split():
            comp = _parse_comparator(tok)
            if comp is None:
                return None
            comps.append(comp)
        parsed_clauses.append(comps)
    return parsed_clauses if parsed_clauses else None


def satisfies_range(
    version: str | None, supported_range: str = DEFAULT_SUPPORTED_RANGE
) -> bool:
    if not version:
        return False
    parsed = parse_semver(version)
    if parsed is None:
        return False
    clauses = _parse_range(supported_range)
    if clauses is None:
        return False
    for comps in clauses:
        if not all(_matches_comparator(parsed, comp) for comp in comps):
            continue
        if parsed[3]:
            allows_pre_tuple = any(
                bool(target[3]) and target[:3] == parsed[:3] for _, target in comps
            )
            if not allows_pre_tuple:
                continue
        return True
    return False


def evaluate(
    *,
    sidecar_status: dict | None = None,
    gateway_version: str = "",
    supported_range: str | None = None,
    require_sidecar_observed: bool = False,
) -> dict:
    st = sidecar_status if isinstance(sidecar_status, dict) else {}
    rng = (
        supported_range.strip()
        if isinstance(supported_range, str) and supported_range.strip()
        else DEFAULT_SUPPORTED_RANGE
    )
    chart_raw = st.get("chartOpenclawVersion")
    chart_version = (
        chart_raw.strip() if isinstance(chart_raw, str) and chart_raw.strip() else None
    )
    source_raw = st.get("openclawVersionSource")
    source = (
        source_raw.strip()
        if isinstance(source_raw, str) and source_raw.strip()
        else None
    )

    has_separated_sidecar = "observedOpenclawVersion" in st
    sidecar_obs_raw = st.get("observedOpenclawVersion")
    sidecar_obs = normalize_version(sidecar_obs_raw)
    legacy_sidecar_ver = (
        None if has_separated_sidecar else normalize_version(st.get("openclawVersion"))
    )
    gw_obs = normalize_version(gateway_version)

    errors: list[str] = []
    if sidecar_obs and gw_obs and sidecar_obs != gw_obs:
        errors.append(
            f"sidecar observed OpenClaw version {sidecar_obs} disagrees with gateway package {gw_obs}"
        )
    elif has_separated_sidecar and not sidecar_obs and gw_obs:
        errors.append(
            f"sidecar reported observed OpenClaw version as unknown while gateway package is {gw_obs}"
        )
    elif legacy_sidecar_ver and gw_obs and legacy_sidecar_ver != gw_obs:
        errors.append(
            f"sidecar reported legacy openclawVersion {legacy_sidecar_ver} without observedOpenclawVersion, disagreeing with gateway package {gw_obs}"
        )
    elif require_sidecar_observed and not sidecar_obs:
        if legacy_sidecar_ver:
            errors.append(
                f"sidecar /status omitted observedOpenclawVersion (reported only legacy openclawVersion {legacy_sidecar_ver})"
            )
        else:
            errors.append("sidecar /status did not report observedOpenclawVersion")

    # Prefer the gateway container's installed package version if both were checked and disagreed,
    # otherwise the agreed/available observed version; NEVER fall back to chart_version.
    observed = gw_obs or sidecar_obs
    if not observed:
        chart_note = f" (chart declares {chart_version})" if chart_version else ""
        errors.append(
            f"observed OpenClaw runtime version is unknown{chart_note}; chart declaration cannot satisfy acceptance"
        )
    elif not satisfies_range(observed, rng):
        chart_note = f" (chart declares {chart_version})" if chart_version else ""
        errors.append(
            f"observed OpenClaw runtime {observed} is outside supported range {rng}{chart_note}"
        )

    return {
        "ok": len(errors) == 0,
        "observedVersion": observed or "unknown",
        "chartVersion": chart_version,
        "source": source or ("gateway-package" if gw_obs else "unknown"),
        "supportedRange": rng,
        "errors": errors,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument(
        "--sidecar-status", default="", help="Path to JSON output from sidecar /status"
    )
    ap.add_argument(
        "--gateway-version",
        default="",
        help="Observed OpenClaw version from gateway container",
    )
    ap.add_argument(
        "--supported-range",
        default=os.environ.get(
            "AXLE_SUPPORTED_OPENCLAW_RANGE", DEFAULT_SUPPORTED_RANGE
        ),
        help=f"Supported OpenClaw semver range (default: {DEFAULT_SUPPORTED_RANGE})",
    )
    ap.add_argument(
        "--require-sidecar-observed",
        action="store_true",
        help="Fail closed when sidecar /status omits observedOpenclawVersion",
    )
    args = ap.parse_args(argv)

    sidecar_status = None
    if args.sidecar_status:
        with open(args.sidecar_status, encoding="utf-8") as fh:
            raw = fh.read().strip()
            if raw:
                try:
                    parsed = json.loads(raw)
                    sidecar_status = parsed if isinstance(parsed, dict) else {}
                except json.JSONDecodeError:
                    sidecar_status = {}
            else:
                sidecar_status = {}

    res = evaluate(
        sidecar_status=sidecar_status,
        gateway_version=args.gateway_version,
        supported_range=args.supported_range,
        require_sidecar_observed=args.require_sidecar_observed,
    )
    if not res["ok"]:
        print("openclaw-version: " + "; ".join(res["errors"]), file=sys.stderr)
        return 1
    chart_part = f", chart {res['chartVersion']}" if res["chartVersion"] else ""
    print(
        f"observed {res['observedVersion']} (source: {res['source']}){chart_part}, supported {res['supportedRange']}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
