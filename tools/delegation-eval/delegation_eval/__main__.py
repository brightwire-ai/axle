"""CLI entry point for tools/delegation-eval (SC06, PRD F9)."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from . import prompt_builder, runner, scoring, suite


def _write_report(report: dict, out_path: str | None) -> None:
    text = json.dumps(report, indent=2) + "\n"
    if out_path:
        path = Path(out_path)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    else:
        sys.stdout.write(text)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python3 -m delegation_eval",
        description="Sealed delegation routing eval harness (SC06, PRD F9).",
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_check = sub.add_parser("check", help="Validate sealed suite and TOOLS.md budget.")
    p_check.add_argument("--suite", default=None, help="Path to suite JSON.")

    p_dry = sub.add_parser(
        "dry-run", help="Offline pipeline dry-run (no secrets/network)."
    )
    p_dry.add_argument("--suite", default=None)
    p_dry.add_argument("--repeats", type=int, default=3)
    p_dry.add_argument("--max-budget-usd", type=float, default=5.0)
    p_dry.add_argument("--out", default=None)

    p_replay = sub.add_parser("replay", help="Score a recorded predictions JSON file.")
    p_replay.add_argument("--suite", default=None)
    p_replay.add_argument("--predictions", required=True)
    p_replay.add_argument("--repeats", type=int, default=3)
    p_replay.add_argument("--max-budget-usd", type=float, default=5.0)
    p_replay.add_argument("--out", default=None)

    p_run = sub.add_parser(
        "run", help="Run live routing eval against OpenAI-compatible endpoint."
    )
    p_run.add_argument("--suite", default=None)
    p_run.add_argument("--model", default="litellm/default")
    p_run.add_argument("--repeats", type=int, default=3)
    p_run.add_argument("--max-budget-usd", type=float, default=5.0)
    p_run.add_argument("--timeout-seconds", type=float, default=45.0)
    p_run.add_argument("--out", default=None)

    args = parser.parse_args(argv)
    loaded = suite.load_suite(args.suite)

    if args.cmd == "check":
        tools_md = prompt_builder.render_tools_md(loaded.roster)
        schema = prompt_builder.build_delegate_tool_schema(loaded.roster)
        enum_n = len(
            schema["function"]["parameters"]["properties"]["specialist"]["enum"]
        )
        print(
            f"suite ok: name={loaded.name} prompts={len(loaded.prompts)} "
            f"roster={enum_n} tools_md_chars={len(tools_md)} sha256={loaded.sha256[:12]}"
        )
        return 0

    if args.cmd == "dry-run":
        report = runner.run_dry_run(
            loaded,
            repeats=args.repeats,
            max_budget_usd=args.max_budget_usd,
        )
        _write_report(report, args.out)
        return 0 if report["passed"] else 1

    if args.cmd == "replay":
        preds = json.loads(Path(args.predictions).read_text(encoding="utf-8"))
        if not isinstance(preds, list):
            raise ValueError("predictions file must contain a JSON array")
        report = scoring.score_runs(
            loaded,
            preds,
            repeats=args.repeats,
            max_budget_usd=args.max_budget_usd,
        )
        report["mode"] = "replay"
        _write_report(report, args.out)
        return 0 if report["passed"] else 1

    if args.cmd == "run":
        base_url, api_key = runner.resolve_live_credentials()
        if not base_url or not api_key:
            sys.stderr.write(
                "missing DELEGATION_EVAL_BASE_URL/DELEGATION_EVAL_API_KEY (or LITELLM_BASE_URL/LITELLM_API_KEY)\n"
            )
            return 2
        invoker = runner.make_openai_invoker(
            base_url=base_url,
            api_key=api_key,
            timeout_seconds=args.timeout_seconds,
        )
        report = runner.run_eval(
            loaded,
            model=args.model,
            repeats=args.repeats,
            max_budget_usd=args.max_budget_usd,
            invoker=invoker,
            mode="live",
        )
        _write_report(report, args.out)
        return 0 if report["passed"] else 1

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
