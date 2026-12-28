"""Sampled build-rubric scorer for finished spoke builds (PRD F15).

Enforces:
- Minimum ledger threshold (default 20 finished builds) before judge sampling activates.
- Deterministic order-independent sampling bounded by sample_rate and max_sample.
- Per-run budget cap (default USD 25.0 from SF decision 4 until SF Q14c resets it),
  stopping cleanly at the cap and recording stopped_at_budget_cap=True.
- Report-only output with secret redaction and injectable judge callable for offline tests.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
from collections.abc import Callable
from pathlib import Path

from .compare import _EPS, _opt_nonneg_float, _opt_nonneg_int, _triggered_cap
from .score import SECRET_RE, redact

RUBRIC_SCHEMA = "spoke-build-rubric.v1"
RUBRIC_REPORT_SCHEMA = "spoke-build-rubric-report.v1"

DEFAULT_MIN_LEDGER_BUILDS = 20
DEFAULT_SAMPLE_RATE = 0.20
DEFAULT_MAX_SAMPLE = 10
DEFAULT_PER_RUN_BUDGET_CAP_USD = 25.0

FINISHED_STATUSES = frozenset({"succeeded", "accepted", "completed", "finished"})
IN_PROGRESS_STATUSES = frozenset({"running", "pending", "queued", "in_progress"})

JudgeCallable = Callable[[dict, dict], dict]


def rubrics_dir() -> str:
    return str((Path(__file__).resolve().parent.parent / "rubrics").resolve())


def default_rubric_path() -> str:
    return os.path.join(rubrics_dir(), "spoke-build.v1.json")


def load_rubric(path: str | None = None) -> dict:
    target = path or default_rubric_path()
    with open(target, encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        raise ValueError(f"rubric file must contain a JSON object: {target}")
    return data


def validate_rubric(rubric: dict) -> list[str]:
    """Validate a declarative spoke-build rubric definition."""
    problems: list[str] = []
    if not isinstance(rubric, dict):
        return ["rubric must be a JSON object"]
    if rubric.get("schema") != RUBRIC_SCHEMA:
        problems.append(f"rubric schema must be {RUBRIC_SCHEMA}")
    if not isinstance(rubric.get("id"), str) or not rubric["id"].strip():
        problems.append("rubric missing non-empty id")
    if rubric.get("report_only") is not True:
        problems.append("rubric report_only must be true (F15)")

    min_builds = rubric.get("min_ledger_builds")
    if (
        isinstance(min_builds, bool)
        or not isinstance(min_builds, int)
        or min_builds < DEFAULT_MIN_LEDGER_BUILDS
    ):
        problems.append(
            f"rubric min_ledger_builds must be an integer >= {DEFAULT_MIN_LEDGER_BUILDS}"
        )

    threshold = rubric.get("pass_threshold")
    if (
        isinstance(threshold, bool)
        or not isinstance(threshold, (int, float))
        or float(threshold) <= 0.0
        or float(threshold) > 1.0
    ):
        problems.append("rubric pass_threshold must be within (0, 1]")

    criteria = rubric.get("criteria")
    if not isinstance(criteria, list) or not criteria:
        problems.append("rubric criteria must be a non-empty list")
    else:
        seen_ids: set[str] = set()
        weight_sum = 0.0
        for idx, item in enumerate(criteria):
            if not isinstance(item, dict):
                problems.append(f"criterion[{idx}] must be an object")
                continue
            cid = item.get("id")
            if not isinstance(cid, str) or not cid.strip():
                problems.append(f"criterion[{idx}] missing id")
            elif cid in seen_ids:
                problems.append(f"duplicate criterion id '{cid}'")
            else:
                seen_ids.add(cid)
            weight = item.get("weight")
            if (
                isinstance(weight, bool)
                or not isinstance(weight, (int, float))
                or float(weight) <= 0.0
            ):
                problems.append(f"criterion '{cid or idx}' weight must be > 0")
            else:
                weight_sum += float(weight)
            desc = item.get("description")
            if not isinstance(desc, str) or not desc.strip():
                problems.append(f"criterion '{cid or idx}' missing description")
        if abs(weight_sum - 1.0) > 1e-6:
            problems.append(
                f"rubric criterion weights must sum to 1.0 (got {weight_sum:.6f})"
            )

    if SECRET_RE.search(json.dumps(rubric)):
        problems.append("rubric contains a secret or token shape")
    return problems


def _is_finished_build(entry: dict) -> bool:
    if not isinstance(entry, dict):
        return False
    status = entry.get("status")
    if status is None:
        return True
    clean = str(status).strip().lower()
    if clean in FINISHED_STATUSES:
        return True
    if clean in IN_PROGRESS_STATUSES:
        return False
    return False


def _build_key(entry: dict, idx: int) -> str:
    for field in ("build_id", "id", "run_id", "commit"):
        val = entry.get(field)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return f"build-{idx}"


def select_build_sample(
    ledger_builds: list[dict],
    *,
    min_ledger_builds: int = DEFAULT_MIN_LEDGER_BUILDS,
    sample_rate: float = DEFAULT_SAMPLE_RATE,
    max_sample: int = DEFAULT_MAX_SAMPLE,
    seed: int = 0,
) -> dict:
    """Deterministically select a bounded sample of finished builds if ledger >= min."""
    if (
        isinstance(min_ledger_builds, bool)
        or not isinstance(min_ledger_builds, int)
        or min_ledger_builds < 1
    ):
        raise ValueError("min_ledger_builds must be an integer >= 1")
    if (
        isinstance(sample_rate, bool)
        or not isinstance(sample_rate, (int, float))
        or float(sample_rate) <= 0.0
        or float(sample_rate) > 1.0
    ):
        raise ValueError("sample_rate must be within (0, 1]")
    if (
        isinstance(max_sample, bool)
        or not isinstance(max_sample, int)
        or max_sample < 1
    ):
        raise ValueError("max_sample must be an integer >= 1")

    finished = [b for b in ledger_builds if _is_finished_build(b)]
    finished_count = len(finished)
    if finished_count < min_ledger_builds:
        return {
            "eligible": False,
            "skipped_reason": "below_min_ledger_builds",
            "finished_count": finished_count,
            "min_ledger_builds": min_ledger_builds,
            "selected": [],
        }

    target_n = min(
        max_sample,
        finished_count,
        max(1, math.ceil(finished_count * float(sample_rate))),
    )

    ranked = sorted(
        enumerate(finished),
        key=lambda pair: (
            hashlib.sha256(
                f"{seed}:{_build_key(pair[1], pair[0])}".encode()
            ).hexdigest(),
            _build_key(pair[1], pair[0]),
        ),
    )
    selected = [entry for _idx, entry in ranked[:target_n]]
    return {
        "eligible": True,
        "skipped_reason": None,
        "finished_count": finished_count,
        "min_ledger_builds": min_ledger_builds,
        "selected": selected,
    }


def _parse_criterion_score(raw: object) -> tuple[float, str]:
    if isinstance(raw, bool):
        return (1.0 if raw else 0.0), ""
    if isinstance(raw, (int, float)):
        val = float(raw)
        if val < 0.0 or val > 1.0:
            raise ValueError("criterion score must be within [0.0, 1.0]")
        return val, ""
    if isinstance(raw, dict):
        score_val = raw.get("score")
        if isinstance(score_val, bool):
            parsed = 1.0 if score_val else 0.0
        elif isinstance(score_val, (int, float)):
            parsed = float(score_val)
            if parsed < 0.0 or parsed > 1.0:
                raise ValueError("criterion score must be within [0.0, 1.0]")
        else:
            raise ValueError("criterion entry missing numeric/boolean score")
        reason = redact(str(raw.get("reason") or ""))
        return parsed, reason
    raise ValueError("invalid criterion score entry")


def _normalize_tokens(raw_tokens: object) -> dict:
    if not isinstance(raw_tokens, dict):
        return {"input": None, "output": None, "total": None}
    inp = _opt_nonneg_int(raw_tokens.get("input"), "tokens.input")
    out = _opt_nonneg_int(raw_tokens.get("output"), "tokens.output")
    explicit = _opt_nonneg_int(raw_tokens.get("total"), "tokens.total")
    if explicit is not None:
        total = explicit
    else:
        parts = [v for v in (inp, out) if v is not None]
        total = sum(parts) if parts else None
    return {"input": inp, "output": out, "total": total}


def _sum_opt_ints(values: list[int | None]) -> int | None:
    present = [v for v in values if v is not None]
    return sum(present) if present else None


def _sum_opt_floats(values: list[float | None], ndigits: int) -> float | None:
    present = [v for v in values if v is not None]
    return round(sum(present), ndigits) if present else None


def score_sampled_builds(
    ledger_builds: list[dict],
    judge_fn: JudgeCallable | None = None,
    *,
    rubric: dict | None = None,
    min_ledger_builds: int = DEFAULT_MIN_LEDGER_BUILDS,
    sample_rate: float | None = None,
    max_sample: int | None = None,
    max_budget_usd: float | None = DEFAULT_PER_RUN_BUDGET_CAP_USD,
    max_tokens: int | None = None,
    max_requests: int | None = None,
    seed: int = 0,
) -> dict:
    """Score a deterministic sample of finished builds against a short rubric (report-only)."""
    active_rubric = rubric if rubric is not None else load_rubric()
    problems = validate_rubric(active_rubric)
    if problems:
        raise ValueError("invalid rubric: " + "; ".join(problems))

    eff_rate = (
        float(sample_rate)
        if sample_rate is not None
        else float(active_rubric.get("default_sample_rate", DEFAULT_SAMPLE_RATE))
    )
    eff_max = (
        int(max_sample)
        if max_sample is not None
        else int(active_rubric.get("default_max_sample", DEFAULT_MAX_SAMPLE))
    )
    cap_usd = _opt_nonneg_float(max_budget_usd, "max_budget_usd")
    cap_tokens = _opt_nonneg_int(max_tokens, "max_tokens")
    cap_requests = _opt_nonneg_int(max_requests, "max_requests")

    sample_info = select_build_sample(
        ledger_builds,
        min_ledger_builds=min_ledger_builds,
        sample_rate=eff_rate,
        max_sample=eff_max,
        seed=seed,
    )

    base_report = {
        "schema": RUBRIC_REPORT_SCHEMA,
        "rubric_id": active_rubric["id"],
        "report_only": True,
        "ledger_total_builds": len(ledger_builds),
        "ledger_finished_builds": sample_info["finished_count"],
        "min_ledger_builds": min_ledger_builds,
        "sample_rate": eff_rate,
        "max_sample": eff_max,
        "pass_threshold": float(active_rubric["pass_threshold"]),
        "caps": {
            "max_budget_usd": cap_usd,
            "max_tokens": cap_tokens,
            "max_requests": cap_requests,
        },
    }

    if not sample_info["eligible"]:
        return {
            **base_report,
            "activated": False,
            "skipped_reason": sample_info["skipped_reason"],
            "sampled_count": 0,
            "scored_count": 0,
            "passed_count": 0,
            "failed_count": 0,
            "pass_rate": None,
            "stopped_at_budget_cap": False,
            "stop_reason": "skipped_below_min_ledger",
            "cap_triggered": None,
            "totals": {
                "cost_usd": None,
                "tokens": {"input": None, "output": None, "total": None},
                "requests": None,
            },
            "scores": [],
        }

    if judge_fn is None:
        raise ValueError("judge_fn is required when ledger meets min_ledger_builds")

    selected = sample_info["selected"]
    threshold = float(active_rubric["pass_threshold"])
    criteria_defs = active_rubric["criteria"]

    scores: list[dict] = []
    spent_usd = 0.0
    spent_tokens = 0
    spent_requests = 0
    stop_reason = "completed"
    cap_triggered: str | None = None

    for idx, build in enumerate(selected):
        hit = _triggered_cap(
            spent_usd,
            spent_tokens,
            spent_requests,
            max_budget_usd=cap_usd,
            max_tokens=cap_tokens,
            max_requests=cap_requests,
            strict_only=False,
        )
        if hit is not None:
            stop_reason = "budget_cap"
            cap_triggered = hit
            break

        raw_verdict = judge_fn(build, active_rubric)
        if not isinstance(raw_verdict, dict):
            raise ValueError("judge_fn must return a dict")

        raw_criteria = raw_verdict.get("criteria")
        if raw_criteria is None:
            raw_criteria = raw_verdict.get("criteria_scores")
        if not isinstance(raw_criteria, dict):
            raw_criteria = {}

        weighted = 0.0
        missing: list[str] = []
        required_failed: list[str] = []
        parsed_criteria: dict[str, dict] = {}
        for cdef in criteria_defs:
            cid = cdef["id"]
            weight = float(cdef["weight"])
            required = bool(cdef.get("required"))
            if cid not in raw_criteria:
                missing.append(cid)
                c_score = 0.0
                reason = "missing criterion score (fail-closed)"
            else:
                c_score, reason = _parse_criterion_score(raw_criteria[cid])
            weighted += c_score * weight
            if required and c_score + _EPS < threshold:
                required_failed.append(cid)
            parsed_criteria[cid] = {
                "score": round(c_score, 6),
                "weight": weight,
                "required": required,
                "reason": reason,
            }

        weighted = round(weighted, 6)
        passed = weighted + _EPS >= threshold and not missing and not required_failed

        cost_usd = _opt_nonneg_float(raw_verdict.get("cost_usd"), "cost_usd")
        tokens = _normalize_tokens(raw_verdict.get("tokens"))
        requests = _opt_nonneg_int(raw_verdict.get("requests"), "requests")

        scores.append(
            {
                "build_id": _build_key(build, idx),
                "target": build.get("target"),
                "track": build.get("track"),
                "judge_model": redact(str(raw_verdict.get("judge_model") or "")),
                "weighted_score": weighted,
                "pass": passed,
                "missing_criteria": missing,
                "required_failed": required_failed,
                "criteria": parsed_criteria,
                "cost_usd": round(cost_usd, 6) if cost_usd is not None else None,
                "tokens": tokens,
                "requests": requests,
            }
        )

        if cost_usd is not None:
            spent_usd += cost_usd
        if tokens["total"] is not None:
            spent_tokens += tokens["total"]
        if requests is not None:
            spent_requests += requests

        remaining = len(selected) - (idx + 1)
        hit_after = _triggered_cap(
            spent_usd,
            spent_tokens,
            spent_requests,
            max_budget_usd=cap_usd,
            max_tokens=cap_tokens,
            max_requests=cap_requests,
            strict_only=(remaining == 0),
        )
        if hit_after is not None:
            stop_reason = "budget_cap"
            cap_triggered = hit_after
            break

    scored_count = len(scores)
    passed_count = sum(1 for row in scores if row["pass"])
    failed_count = scored_count - passed_count
    pass_rate = round(passed_count / scored_count, 6) if scored_count else None

    return {
        **base_report,
        "activated": True,
        "skipped_reason": None,
        "sampled_count": len(selected),
        "scored_count": scored_count,
        "passed_count": passed_count,
        "failed_count": failed_count,
        "pass_rate": pass_rate,
        "stopped_at_budget_cap": stop_reason == "budget_cap",
        "stop_reason": stop_reason,
        "cap_triggered": cap_triggered,
        "totals": {
            "cost_usd": _sum_opt_floats([s["cost_usd"] for s in scores], 6),
            "tokens": {
                "input": _sum_opt_ints([s["tokens"]["input"] for s in scores]),
                "output": _sum_opt_ints([s["tokens"]["output"] for s in scores]),
                "total": _sum_opt_ints([s["tokens"]["total"] for s in scores]),
            },
            "requests": _sum_opt_ints([s["requests"] for s in scores]),
        },
        "scores": scores,
    }


def load_ledger(path: str) -> list[dict]:
    """Load build-ledger records from a JSON list, {'builds': [...]}, or JSONL file."""
    with open(path, encoding="utf-8") as fh:
        text = fh.read().strip()
    if not text:
        return []
    if path.endswith(".jsonl"):
        out: list[dict] = []
        for lineno, line in enumerate(text.splitlines(), start=1):
            stripped = line.strip()
            if not stripped:
                continue
            item = json.loads(stripped)
            if not isinstance(item, dict):
                raise ValueError(f"{path}:{lineno}: expected JSON object")
            out.append(item)
        return out
    data = json.loads(text)
    if isinstance(data, list):
        return data
    if isinstance(data, dict) and isinstance(data.get("builds"), list):
        return data["builds"]
    raise ValueError(f"{path}: expected a JSON list of builds or {{'builds': [...]}}")
