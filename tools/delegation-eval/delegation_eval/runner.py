"""Offline dry-run, replay, and live OpenAI-compatible runner with hard budget circuit breaker."""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from collections.abc import Callable
from typing import Any

from . import prompt_builder, scoring
from .httputil import urlopen
from .suite import EvalPrompt, EvalSuite

# Conservative fallback token pricing ($/1M tokens) when provider omits explicit cost headers.
DEFAULT_INPUT_USD_PER_M = 3.0
DEFAULT_OUTPUT_USD_PER_M = 15.0
# Estimated upper bound for one short routing turn so the circuit breaker stops before exceeding cap.
ESTIMATED_MIN_TURN_RESERVE_USD = 0.005

Invoker = Callable[[EvalPrompt, str, dict[str, Any], str], dict[str, Any]]


def _estimate_cost(usage: dict[str, Any]) -> float:
    if isinstance(usage.get("cost_usd"), (int, float)):
        return float(usage["cost_usd"])
    inp = int(usage.get("prompt_tokens") or usage.get("input") or 0)
    out = int(usage.get("completion_tokens") or usage.get("output") or 0)
    return (inp / 1_000_000.0) * DEFAULT_INPUT_USD_PER_M + (
        out / 1_000_000.0
    ) * DEFAULT_OUTPUT_USD_PER_M


def _extract_delegations(message: dict[str, Any]) -> list[str]:
    specialists: list[str] = []
    tool_calls = message.get("tool_calls") or []
    for tc in tool_calls:
        if not isinstance(tc, dict):
            continue
        fn = tc.get("function") or {}
        if fn.get("name") != "delegate_to_specialist":
            continue
        args_raw = fn.get("arguments")
        if isinstance(args_raw, str):
            try:
                args = json.loads(args_raw)
            except json.JSONDecodeError:
                args = {}
        elif isinstance(args_raw, dict):
            args = args_raw
        else:
            args = {}
        sp = str(args.get("specialist") or "").strip()
        if sp:
            specialists.append(sp)
    return specialists


def make_openai_invoker(
    *,
    base_url: str,
    api_key: str,
    timeout_seconds: float = 45.0,
) -> Invoker:
    endpoint = base_url.rstrip("/")
    if not endpoint.endswith("/chat/completions"):
        endpoint = f"{endpoint}/chat/completions"

    def invoke(
        prompt_obj: EvalPrompt,
        system_prompt: str,
        tool_schema: dict[str, Any],
        model: str,
    ) -> dict[str, Any]:
        payload = {
            "model": model,
            "temperature": 0.2,
            "max_tokens": 300,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": prompt_obj.prompt},
            ],
            "tools": [tool_schema],
            "tool_choice": "auto",
        }
        req = urllib.request.Request(
            endpoint,
            data=json.dumps(payload).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {api_key}",
            },
            method="POST",
        )
        with urlopen(req, timeout=timeout_seconds) as resp:
            body = json.loads(resp.read().decode("utf-8"))
        choices = body.get("choices") or []
        msg = (
            choices[0].get("message")
            if choices and isinstance(choices[0], dict)
            else {}
        )
        usage = body.get("usage") if isinstance(body.get("usage"), dict) else {}
        inp = int(usage.get("prompt_tokens") or 0)
        out = int(usage.get("completion_tokens") or 0)
        return {
            "delegated_specialists": _extract_delegations(
                msg if isinstance(msg, dict) else {}
            ),
            "assistant_text": str((msg or {}).get("content") or ""),
            "cost_usd": _estimate_cost(usage),
            "tokens": {
                "input": inp,
                "output": out,
                "total": int(usage.get("total_tokens") or (inp + out)),
            },
        }

    return invoke


def run_eval(
    eval_suite: EvalSuite,
    *,
    model: str,
    repeats: int = 3,
    max_budget_usd: float = 5.0,
    invoker: Invoker,
    mode: str = "live",
) -> dict[str, Any]:
    if repeats < 1 or repeats > 10:
        raise ValueError("repeats must be between 1 and 10")
    if max_budget_usd <= 0:
        raise ValueError("max_budget_usd must be positive")

    system_prompt = prompt_builder.build_system_prompt(eval_suite.roster)
    tool_schema = prompt_builder.build_delegate_tool_schema(eval_suite.roster)

    records: list[dict[str, Any]] = []
    spent = 0.0
    stop_reason = "completed"
    last_cost = 0.0

    for rep in range(1, repeats + 1):
        for prompt_obj in eval_suite.prompts:
            projected_next = max(last_cost, ESTIMATED_MIN_TURN_RESERVE_USD)
            if spent > 0 and spent + projected_next > max_budget_usd:
                stop_reason = "budget_cap"
                break
            res = invoker(prompt_obj, system_prompt, tool_schema, model)
            cost = float(res.get("cost_usd") or 0.0)
            last_cost = cost
            spent += cost
            records.append(
                {
                    "prompt_id": prompt_obj.id,
                    "repeat": rep,
                    "delegated_specialists": list(
                        res.get("delegated_specialists") or []
                    ),
                    "assistant_text": str(res.get("assistant_text") or ""),
                    "cost_usd": cost,
                    "tokens": res.get("tokens")
                    or {"input": 0, "output": 0, "total": 0},
                }
            )
            if spent >= max_budget_usd:
                stop_reason = "budget_cap"
                break
        if stop_reason != "completed":
            break

    report = scoring.score_runs(
        eval_suite,
        records,
        repeats=repeats,
        max_budget_usd=max_budget_usd,
        stop_reason=stop_reason,
    )
    report["mode"] = mode
    report["model"] = model
    return report


def run_dry_run(
    eval_suite: EvalSuite,
    *,
    model: str = "dry-run/oracle",
    repeats: int = 3,
    max_budget_usd: float = 5.0,
) -> dict[str, Any]:
    def oracle_invoker(
        prompt_obj: EvalPrompt,
        _system_prompt: str,
        _tool_schema: dict[str, Any],
        _model: str,
    ) -> dict[str, Any]:
        return {
            "delegated_specialists": list(prompt_obj.expected_specialists),
            "assistant_text": "Handled directly."
            if prompt_obj.expected_action == "direct"
            else "",
            "cost_usd": 0.0,
            "tokens": {"input": 0, "output": 0, "total": 0},
        }

    return run_eval(
        eval_suite,
        model=model,
        repeats=repeats,
        max_budget_usd=max_budget_usd,
        invoker=oracle_invoker,
        mode="dry-run",
    )


def resolve_live_credentials() -> tuple[str, str]:
    base_url = (
        os.environ.get("DELEGATION_EVAL_BASE_URL")
        or os.environ.get("LITELLM_BASE_URL")
        or ""
    ).strip()
    api_key = (
        os.environ.get("DELEGATION_EVAL_API_KEY")
        or os.environ.get("LITELLM_API_KEY")
        or ""
    ).strip()
    return base_url, api_key
