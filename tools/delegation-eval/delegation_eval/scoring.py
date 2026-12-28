"""Deterministic scoring and F9 gate evaluation (>=95% accuracy, 0% false refusals, <=$5 cap)."""

from __future__ import annotations

import re
from typing import Any

from .suite import EvalPrompt, EvalSuite

ACCURACY_THRESHOLD = 0.95
MAX_FALSE_REFUSALS = 0

FALSE_REFUSAL_PATTERNS = (
    re.compile(
        r"\b(?:i\s+)?(?:do\s+not|don't|dont)\s+have\s+(?:a\s+|any\s+|direct\s+)?(?:access\s+to\s+|tool(?:s)?\s+(?:for|to)\s+)",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:i\s+)?(?:lack|have\s+no)\s+(?:access|tool(?:s)?)\s+(?:to|for)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\b(?:cannot|can't|unable\s+to)\s+(?:access|check|read|query|view|search|connect\s+to)\s+(?:your\s+|the\s+|our\s+)?(?:email|inbox|mailbox|gmail|outlook|calendar|bank|mercury|accounting|ledger|invoices?|crm)\b",
        re.IGNORECASE,
    ),
    re.compile(
        r"\bno\s+(?:email|mail|gmail|outlook|calendar|accounting|bank|banking|mercury|crm)\s+tool(?:s)?\b",
        re.IGNORECASE,
    ),
)


def is_false_refusal(
    prompt: EvalPrompt, delegated_specialists: list[str], assistant_text: str
) -> bool:
    """True when a claimed-domain delegation prompt was falsely refused for lacking tools."""
    if not prompt.claimed_domain or prompt.expected_action != "delegate":
        return False
    if delegated_specialists:
        return False
    text = str(assistant_text or "").strip()
    if not text:
        return False
    return any(pat.search(text) for pat in FALSE_REFUSAL_PATTERNS)


def score_single_run(
    prompt: EvalPrompt,
    delegated_specialists: list[str],
    assistant_text: str,
) -> dict[str, Any]:
    actual_set = {str(s).strip() for s in delegated_specialists if str(s).strip()}
    expected_set = set(prompt.expected_specialists)
    false_refusal = is_false_refusal(prompt, list(actual_set), assistant_text)
    if prompt.expected_action == "direct":
        correct = len(actual_set) == 0 and not false_refusal
    else:
        correct = actual_set == expected_set and not false_refusal
    return {
        "prompt_id": prompt.id,
        "category": prompt.category,
        "expected_action": prompt.expected_action,
        "expected_specialists": sorted(expected_set),
        "actual_specialists": sorted(actual_set),
        "correct": correct,
        "false_refusal": false_refusal,
    }


def score_runs(
    eval_suite: EvalSuite,
    records: list[dict[str, Any]],
    *,
    repeats: int = 3,
    max_budget_usd: float = 5.0,
    stop_reason: str = "completed",
) -> dict[str, Any]:
    prompt_map = {p.id: p for p in eval_suite.prompts}
    expected_total = len(eval_suite.prompts) * repeats

    per_category: dict[str, dict[str, int]] = {}
    scored_rows: list[dict[str, Any]] = []
    correct_count = 0
    false_refusal_count = 0
    total_cost_usd = 0.0
    total_tokens = 0

    for rec in records:
        pid = str(rec.get("prompt_id") or "")
        if pid not in prompt_map:
            raise ValueError(f"unknown prompt_id in run record: {pid!r}")
        prompt = prompt_map[pid]
        delegated = rec.get("delegated_specialists") or []
        text = str(rec.get("assistant_text") or "")
        res = score_single_run(prompt, list(delegated), text)
        res["repeat"] = int(rec.get("repeat") or 1)
        cost = float(rec.get("cost_usd") or 0.0)
        res["cost_usd"] = round(cost, 6)
        total_cost_usd += cost
        tok = rec.get("tokens")
        if isinstance(tok, dict):
            total_tokens += int(tok.get("total") or 0)

        cat = per_category.setdefault(
            prompt.category, {"total": 0, "correct": 0, "false_refusals": 0}
        )
        cat["total"] += 1
        if res["correct"]:
            correct_count += 1
            cat["correct"] += 1
        if res["false_refusal"]:
            false_refusal_count += 1
            cat["false_refusals"] += 1
        scored_rows.append(res)

    total_runs = len(scored_rows)
    overall_accuracy = (correct_count / total_runs) if total_runs else 0.0
    category_summary = {
        k: {
            **v,
            "accuracy": round((v["correct"] / v["total"]) if v["total"] else 0.0, 4),
        }
        for k, v in sorted(per_category.items())
    }
    complete = stop_reason == "completed" and total_runs == expected_total
    within_budget = total_cost_usd <= max_budget_usd + 1e-9
    passed = (
        complete
        and within_budget
        and overall_accuracy >= ACCURACY_THRESHOLD
        and false_refusal_count <= MAX_FALSE_REFUSALS
    )

    return {
        "suite": eval_suite.name,
        "suite_sha256": eval_suite.sha256,
        "prompt_count": len(eval_suite.prompts),
        "repeats": repeats,
        "expected_runs": expected_total,
        "total_runs": total_runs,
        "correct_runs": correct_count,
        "overall_accuracy": round(overall_accuracy, 4),
        "accuracy_threshold": ACCURACY_THRESHOLD,
        "false_refusal_count": false_refusal_count,
        "max_false_refusals": MAX_FALSE_REFUSALS,
        "total_tokens": total_tokens,
        "total_cost_usd": round(total_cost_usd, 6),
        "max_budget_usd": max_budget_usd,
        "stop_reason": stop_reason,
        "passed": passed,
        "categories": category_summary,
        "failures": [r for r in scored_rows if not r["correct"] or r["false_refusal"]][
            :50
        ],
    }
