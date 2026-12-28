"""Paired blind comparison with repeats, noise-floor regression flagging, and caps.

No model CLI is called here. Callers supply either pre-recorded run dicts or
callables that run/score one (task_id, repeat) trial. The blind result packet
never names baseline vs candidate, arm labels, tokens, API keys, or brief text.
"""

from __future__ import annotations

import json
import os
import random
from collections.abc import Callable

from . import COMPARE_SCHEMA, UNBLIND_SCHEMA
from .score import SECRET_RE, redact

ARM_LABELS = ("arm_a", "arm_b")
DEFAULT_REPEATS = 3
DEFAULT_NOISE_FLOOR = 0.05
_EPS = 1e-9

TrialRunner = Callable[[str, int], dict]


def _make_rng(seed: int | None, rng: random.Random | None) -> random.Random:
    if rng is not None:
        return rng
    if seed is not None:
        return random.Random(seed)
    return random.SystemRandom()


def _opt_nonneg_int(value: object, name: str) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a non-negative integer")
    if isinstance(value, float) and not value.is_integer():
        raise ValueError(f"{name} must be a non-negative integer")
    ival = int(value)
    if ival < 0:
        raise ValueError(f"{name} must be >= 0")
    return ival


def _opt_nonneg_float(value: object, name: str) -> float | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a non-negative number")
    fval = float(value)
    if fval < 0:
        raise ValueError(f"{name} must be >= 0")
    return fval


def assign_arms(
    baseline_label: str = "baseline",
    candidate_label: str = "candidate",
    *,
    seed: int | None = None,
    rng: random.Random | None = None,
) -> dict:
    """Randomly map arm_a / arm_b to baseline and candidate roles."""
    r = _make_rng(seed, rng)
    flip = bool(r.randrange(2))
    safe_base = redact(str(baseline_label))
    safe_cand = redact(str(candidate_label))
    if flip:
        return {
            "arm_to_role": {"arm_a": "candidate", "arm_b": "baseline"},
            "role_to_arm": {"baseline": "arm_b", "candidate": "arm_a"},
            "arm_to_label": {"arm_a": safe_cand, "arm_b": safe_base},
        }
    return {
        "arm_to_role": {"arm_a": "baseline", "arm_b": "candidate"},
        "role_to_arm": {"baseline": "arm_a", "candidate": "arm_b"},
        "arm_to_label": {"arm_a": safe_base, "arm_b": safe_cand},
    }


def _normalize_tokens(raw_tokens: object) -> dict:
    if not isinstance(raw_tokens, dict):
        return {"input": None, "output": None, "total": None}
    inp = _opt_nonneg_int(raw_tokens.get("input"), "tokens.input")
    out = _opt_nonneg_int(raw_tokens.get("output"), "tokens.output")
    cache_read = _opt_nonneg_int(raw_tokens.get("cache_read"), "tokens.cache_read")
    cache_write = _opt_nonneg_int(raw_tokens.get("cache_write"), "tokens.cache_write")
    explicit_total = _opt_nonneg_int(raw_tokens.get("total"), "tokens.total")
    if explicit_total is not None:
        total = explicit_total
    else:
        parts = [v for v in (inp, out, cache_read, cache_write) if v is not None]
        total = sum(parts) if parts else None
    return {"input": inp, "output": out, "total": total}


def _normalize_trial(task_id: str, repeat: int, arm: str, raw: dict) -> dict:
    """Copy only allowlisted numeric/id fields so no brief, secret, or arm label leaks."""
    if not isinstance(raw, dict):
        raise ValueError(f"trial result for {task_id} repeat {repeat} must be a dict")
    passed = raw.get("pass")
    if not isinstance(passed, bool):
        raise ValueError(
            f"trial result for {task_id} repeat {repeat} must have boolean 'pass'"
        )
    if SECRET_RE.search(task_id):
        raise ValueError("task_id must not contain token or secret shapes")
    tokens = _normalize_tokens(raw.get("tokens"))
    requests = _opt_nonneg_int(raw.get("requests"), "requests")
    cost_usd = _opt_nonneg_float(raw.get("cost_usd"), "cost_usd")
    wall_seconds = _opt_nonneg_float(raw.get("wall_seconds"), "wall_seconds")
    return {
        "task_id": task_id,
        "repeat": repeat,
        "arm": arm,
        "pass": passed,
        "wall_seconds": round(wall_seconds, 3) if wall_seconds is not None else None,
        "cost_usd": round(cost_usd, 6) if cost_usd is not None else None,
        "tokens": tokens,
        "requests": requests,
    }


def _sum_optional_ints(values: list[int | None]) -> int | None:
    present = [v for v in values if v is not None]
    return sum(present) if present else None


def _sum_optional_floats(values: list[float | None], ndigits: int) -> float | None:
    present = [v for v in values if v is not None]
    return round(sum(present), ndigits) if present else None


def aggregate_arm(trials: list[dict]) -> dict:
    """Aggregate pass rate, tokens, requests, cost, and per-task stats for one arm."""
    runs = len(trials)
    passed = sum(1 for t in trials if t["pass"])
    failed = runs - passed
    pass_rate = round(passed / runs, 6) if runs else None

    by_task: dict[str, list[dict]] = {}
    for trial in trials:
        by_task.setdefault(trial["task_id"], []).append(trial)
    per_task = {}
    for tid in sorted(by_task):
        group = by_task[tid]
        t_runs = len(group)
        t_passed = sum(1 for t in group if t["pass"])
        per_task[tid] = {
            "runs": t_runs,
            "passed": t_passed,
            "failed": t_runs - t_passed,
            "pass_rate": round(t_passed / t_runs, 6) if t_runs else None,
        }

    return {
        "runs": runs,
        "passed": passed,
        "failed": failed,
        "pass_rate": pass_rate,
        "tokens": {
            "input": _sum_optional_ints([t["tokens"]["input"] for t in trials]),
            "output": _sum_optional_ints([t["tokens"]["output"] for t in trials]),
            "total": _sum_optional_ints([t["tokens"]["total"] for t in trials]),
        },
        "requests": _sum_optional_ints([t["requests"] for t in trials]),
        "cost_usd": _sum_optional_floats([t["cost_usd"] for t in trials], 6),
        "wall_seconds": _sum_optional_floats([t["wall_seconds"] for t in trials], 3),
        "per_task": per_task,
    }


def detect_regression(
    baseline_summary: dict,
    candidate_summary: dict,
    *,
    noise_floor: float = DEFAULT_NOISE_FLOOR,
) -> bool:
    """Flag a regression only when candidate pass_rate drops below baseline by > noise_floor."""
    if isinstance(noise_floor, bool) or not isinstance(noise_floor, (int, float)):
        raise ValueError("noise_floor must be a non-negative number")
    if noise_floor < 0:
        raise ValueError("noise_floor must be >= 0")
    base_rate = baseline_summary.get("pass_rate")
    cand_rate = candidate_summary.get("pass_rate")
    if base_rate is None or cand_rate is None:
        return False
    drop = float(base_rate) - float(cand_rate)
    return drop > float(noise_floor) + _EPS


def _triggered_cap(
    spent_usd: float,
    spent_tokens: int,
    spent_requests: int,
    *,
    max_budget_usd: float | None,
    max_tokens: int | None,
    max_requests: int | None,
    strict_only: bool,
) -> str | None:
    if max_budget_usd is not None:
        if strict_only:
            if spent_usd > max_budget_usd + _EPS:
                return "budget_usd"
        elif spent_usd >= max_budget_usd - _EPS:
            return "budget_usd"
    if max_tokens is not None:
        if strict_only:
            if spent_tokens > max_tokens:
                return "tokens"
        elif spent_tokens >= max_tokens:
            return "tokens"
    if max_requests is not None:
        if strict_only:
            if spent_requests > max_requests:
                return "requests"
        elif spent_requests >= max_requests:
            return "requests"
    return None


def _validate_task_ids(task_ids: list[str]) -> list[str]:
    clean = [str(tid).strip() for tid in task_ids if str(tid).strip()]
    if not clean:
        raise ValueError("at least one task id is required")
    if len(clean) != len(set(clean)):
        raise ValueError("task_ids must be unique")
    for tid in clean:
        if SECRET_RE.search(tid):
            raise ValueError("task_id must not contain token or secret shapes")
    return clean


def run_paired_comparison(
    task_ids: list[str],
    run_baseline: TrialRunner,
    run_candidate: TrialRunner,
    *,
    repeats: int = DEFAULT_REPEATS,
    noise_floor: float = DEFAULT_NOISE_FLOOR,
    max_budget_usd: float | None = None,
    max_tokens: int | None = None,
    max_requests: int | None = None,
    seed: int | None = None,
    baseline_label: str = "arm-1",
    candidate_label: str = "arm-2",
    suite: str | None = None,
) -> tuple[dict, dict]:
    """Run a paired blind comparison over task_ids x repeats and return (blind_packet, unblind_key)."""
    ordered_tasks = _validate_task_ids(task_ids)
    if isinstance(repeats, bool) or not isinstance(repeats, int) or repeats < 1:
        raise ValueError("repeats must be an integer >= 1")
    noise = _opt_nonneg_float(noise_floor, "noise_floor")
    if noise is None:
        raise ValueError("noise_floor must be >= 0")
    cap_usd = _opt_nonneg_float(max_budget_usd, "max_budget_usd")
    cap_tokens = _opt_nonneg_int(max_tokens, "max_tokens")
    cap_requests = _opt_nonneg_int(max_requests, "max_requests")

    rng = _make_rng(seed, None)
    comparison_id = f"{rng.getrandbits(48):012x}"
    assignment = assign_arms(baseline_label, candidate_label, rng=rng)
    arm_to_role = assignment["arm_to_role"]
    role_to_arm = assignment["role_to_arm"]
    arm_to_label = assignment["arm_to_label"]

    runners_by_arm: dict[str, TrialRunner] = {
        role_to_arm["baseline"]: run_baseline,
        role_to_arm["candidate"]: run_candidate,
    }

    schedule: list[tuple[str, int, str]] = []
    for repeat in range(1, repeats + 1):
        for tid in ordered_tasks:
            pair_order = list(ARM_LABELS)
            if rng.randrange(2):
                pair_order.reverse()
            for arm in pair_order:
                schedule.append((tid, repeat, arm))

    planned_pairs = len(ordered_tasks) * repeats
    planned_runs = len(schedule)
    trials: list[dict] = []
    spent_usd = 0.0
    spent_tokens = 0
    spent_requests = 0
    stop_reason = "completed"
    cap_triggered: str | None = None

    for idx, (tid, repeat, arm) in enumerate(schedule):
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

        raw = runners_by_arm[arm](tid, repeat)
        trial = _normalize_trial(tid, repeat, arm, raw)
        trials.append(trial)

        if trial["cost_usd"] is not None:
            spent_usd += trial["cost_usd"]
        if trial["tokens"]["total"] is not None:
            spent_tokens += trial["tokens"]["total"]
        if trial["requests"] is not None:
            spent_requests += trial["requests"]

        remaining = planned_runs - (idx + 1)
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

    arm_trials = {arm: [t for t in trials if t["arm"] == arm] for arm in ARM_LABELS}
    arms_summary = {arm: aggregate_arm(arm_trials[arm]) for arm in ARM_LABELS}

    pair_arms: dict[tuple[str, int], set[str]] = {}
    for trial in trials:
        pair_arms.setdefault((trial["task_id"], trial["repeat"]), set()).add(
            trial["arm"]
        )
    completed_pairs = sum(1 for seen in pair_arms.values() if len(seen) == 2)

    rate_a = arms_summary["arm_a"]["pass_rate"]
    rate_b = arms_summary["arm_b"]["pass_rate"]
    pass_rate_gap = (
        round(abs(rate_a - rate_b), 6)
        if rate_a is not None and rate_b is not None
        else None
    )

    regression_flagged = detect_regression(
        arms_summary[role_to_arm["baseline"]],
        arms_summary[role_to_arm["candidate"]],
        noise_floor=noise,
    )

    totals = {
        "runs": len(trials),
        "cost_usd": _sum_optional_floats([t["cost_usd"] for t in trials], 6),
        "tokens": {
            "input": _sum_optional_ints([t["tokens"]["input"] for t in trials]),
            "output": _sum_optional_ints([t["tokens"]["output"] for t in trials]),
            "total": _sum_optional_ints([t["tokens"]["total"] for t in trials]),
        },
        "requests": _sum_optional_ints([t["requests"] for t in trials]),
        "wall_seconds": _sum_optional_floats([t["wall_seconds"] for t in trials], 3),
    }

    blind_packet: dict = {
        "schema": COMPARE_SCHEMA,
        "comparison_id": comparison_id,
        "task_ids": ordered_tasks,
        "repeats": repeats,
        "noise_floor": noise,
        "caps": {
            "max_budget_usd": cap_usd,
            "max_tokens": cap_tokens,
            "max_requests": cap_requests,
        },
        "stop_reason": stop_reason,
        "cap_triggered": cap_triggered,
        "planned_pairs": planned_pairs,
        "completed_pairs": completed_pairs,
        "planned_runs": planned_runs,
        "completed_runs": len(trials),
        "totals": totals,
        "arms": arms_summary,
        "pass_rate_gap": pass_rate_gap,
        "regression_flagged": regression_flagged,
        "trials": trials,
    }
    if suite is not None:
        blind_packet["suite"] = suite

    unblind_key = {
        "schema": UNBLIND_SCHEMA,
        "comparison_id": comparison_id,
        "seed": seed,
        "arms": {
            arm: {
                "role": arm_to_role[arm],
                "label": arm_to_label[arm],
            }
            for arm in ARM_LABELS
        },
    }
    return blind_packet, unblind_key


def _index_runs(
    runs: list[dict], task_ids: list[str], repeats: int, side: str
) -> dict[tuple[str, int], dict]:
    by_task: dict[str, list[dict]] = {}
    for entry in runs:
        if not isinstance(entry, dict) or not entry.get("task_id"):
            raise ValueError(f"{side} run entries must be objects with task_id")
        by_task.setdefault(str(entry["task_id"]), []).append(entry)

    indexed: dict[tuple[str, int], dict] = {}
    for tid in task_ids:
        group = by_task.get(tid, [])
        if len(group) < repeats:
            raise ValueError(
                f"{side} missing runs for task {tid}: need {repeats}, found {len(group)}"
            )
        has_repeat = all(
            isinstance(e.get("repeat"), int) and not isinstance(e.get("repeat"), bool)
            for e in group
        )
        if has_repeat:
            by_rep: dict[int, dict] = {}
            for entry in group:
                rep = entry["repeat"]
                if rep in by_rep:
                    raise ValueError(
                        f"{side} has duplicate repeat {rep} for task {tid}"
                    )
                by_rep[rep] = entry
            for rep in range(1, repeats + 1):
                if rep not in by_rep:
                    raise ValueError(f"{side} missing repeat {rep} for task {tid}")
                indexed[(tid, rep)] = by_rep[rep]
        else:
            for rep in range(1, repeats + 1):
                indexed[(tid, rep)] = group[rep - 1]
    return indexed


def infer_task_ids(baseline_runs: list[dict], candidate_runs: list[dict]) -> list[str]:
    """Return sorted task IDs present in both baseline and candidate result lists."""
    base_ids = {
        str(r["task_id"])
        for r in baseline_runs
        if isinstance(r, dict) and r.get("task_id")
    }
    cand_ids = {
        str(r["task_id"])
        for r in candidate_runs
        if isinstance(r, dict) and r.get("task_id")
    }
    shared = sorted(base_ids & cand_ids)
    if not shared:
        raise ValueError("baseline and candidate results share no task_ids")
    return shared


def compare_results(
    task_ids: list[str] | None,
    baseline_runs: list[dict],
    candidate_runs: list[dict],
    *,
    repeats: int = DEFAULT_REPEATS,
    noise_floor: float = DEFAULT_NOISE_FLOOR,
    max_budget_usd: float | None = None,
    max_tokens: int | None = None,
    max_requests: int | None = None,
    seed: int | None = None,
    baseline_label: str = "arm-1",
    candidate_label: str = "arm-2",
    suite: str | None = None,
) -> tuple[dict, dict]:
    """Compare pre-recorded baseline and candidate run results blindly with repeats and caps."""
    resolved_ids = (
        list(task_ids)
        if task_ids is not None
        else infer_task_ids(baseline_runs, candidate_runs)
    )
    resolved_ids = _validate_task_ids(resolved_ids)
    if isinstance(repeats, bool) or not isinstance(repeats, int) or repeats < 1:
        raise ValueError("repeats must be an integer >= 1")

    base_index = _index_runs(baseline_runs, resolved_ids, repeats, "baseline")
    cand_index = _index_runs(candidate_runs, resolved_ids, repeats, "candidate")
    return run_paired_comparison(
        resolved_ids,
        lambda tid, rep: base_index[(tid, rep)],
        lambda tid, rep: cand_index[(tid, rep)],
        repeats=repeats,
        noise_floor=noise_floor,
        max_budget_usd=max_budget_usd,
        max_tokens=max_tokens,
        max_requests=max_requests,
        seed=seed,
        baseline_label=baseline_label,
        candidate_label=candidate_label,
        suite=suite,
    )


def _load_json_file(path: str) -> list[dict]:
    with open(path, encoding="utf-8") as fh:
        text = fh.read().strip()
    if not text:
        return []
    if path.endswith(".jsonl"):
        out = []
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
    if isinstance(data, dict):
        if isinstance(data.get("runs"), list):
            return data["runs"]
        if "task_id" in data:
            return [data]
    raise ValueError(
        f"{path}: expected a JSON list of results, a result object, or {{'runs': [...]}}"
    )


def load_results(path: str) -> list[dict]:
    """Load pre-recorded runner-eval results from a JSON file, JSONL file, or directory."""
    if os.path.isdir(path):
        out: list[dict] = []
        for name in sorted(os.listdir(path)):
            if not (name.endswith(".json") or name.endswith(".jsonl")):
                continue
            out.extend(_load_json_file(os.path.join(path, name)))
        return out
    if os.path.isfile(path):
        return _load_json_file(path)
    raise FileNotFoundError(f"results path does not exist: {path}")


def _safe_ratio(num: float | int | None, den: float | int | None) -> float | None:
    if num is None or den is None or den == 0:
        return None
    return round(float(num) / float(den), 6)


def unblind_comparison(blind_result: dict, unblind_key: dict) -> dict:
    """Reveal baseline vs candidate identities using a separately stored unblind key."""
    if blind_result.get("schema") != COMPARE_SCHEMA:
        raise ValueError(f"expected blind result schema {COMPARE_SCHEMA}")
    if unblind_key.get("schema") != UNBLIND_SCHEMA:
        raise ValueError(f"expected unblind key schema {UNBLIND_SCHEMA}")
    if blind_result.get("comparison_id") != unblind_key.get("comparison_id"):
        raise ValueError("comparison_id mismatch between blind result and unblind key")

    key_arms = unblind_key.get("arms") or {}
    by_role: dict[str, tuple[str, str]] = {}
    for arm in ARM_LABELS:
        info = key_arms.get(arm)
        if not isinstance(info, dict) or info.get("role") not in (
            "baseline",
            "candidate",
        ):
            raise ValueError(f"unblind key missing valid role for {arm}")
        by_role[info["role"]] = (arm, redact(str(info.get("label") or arm)))
    if set(by_role) != {"baseline", "candidate"}:
        raise ValueError(
            "unblind key must map one arm to baseline and one to candidate"
        )

    base_arm, base_label = by_role["baseline"]
    cand_arm, cand_label = by_role["candidate"]
    arms = blind_result.get("arms")
    if (
        not isinstance(arms, dict)
        or base_arm not in arms
        or cand_arm not in arms
        or not isinstance(arms[base_arm], dict)
        or not isinstance(arms[cand_arm], dict)
    ):
        raise ValueError("blind result is missing arm_a/arm_b summaries")
    base_summary = arms[base_arm]
    cand_summary = arms[cand_arm]

    base_rate = base_summary.get("pass_rate")
    cand_rate = cand_summary.get("pass_rate")
    pass_rate_delta = (
        round(float(cand_rate) - float(base_rate), 6)
        if base_rate is not None and cand_rate is not None
        else None
    )

    return {
        "schema": UNBLIND_SCHEMA,
        "comparison_id": blind_result["comparison_id"],
        "task_ids": blind_result["task_ids"],
        "repeats": blind_result["repeats"],
        "noise_floor": blind_result["noise_floor"],
        "stop_reason": blind_result["stop_reason"],
        "cap_triggered": blind_result.get("cap_triggered"),
        "regression_flagged": blind_result["regression_flagged"],
        "baseline": {
            "arm": base_arm,
            "label": base_label,
            **base_summary,
        },
        "candidate": {
            "arm": cand_arm,
            "label": cand_label,
            **cand_summary,
        },
        "reported": {
            "pass_rate_delta": pass_rate_delta,
            "pass_rate_ratio": _safe_ratio(cand_rate, base_rate),
            "token_ratio": _safe_ratio(
                cand_summary.get("tokens", {}).get("total"),
                base_summary.get("tokens", {}).get("total"),
            ),
            "request_ratio": _safe_ratio(
                cand_summary.get("requests"),
                base_summary.get("requests"),
            ),
        },
    }
