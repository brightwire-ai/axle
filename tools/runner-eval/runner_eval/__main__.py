"""python3 -m runner_eval — list, check, prepare, score, prove, compare. Models stay opt-in."""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request

from . import adapters, compare, n5_guard, rubric, score, tasks
from .card import card_markdown
from .httputil import urlopen


def _repo(args) -> str:
    return os.path.abspath(args.repo) if args.repo else score.default_repo()


def _tasks(include_spoke_build: bool = False):
    loaded = tasks.load_tasks()
    problems = tasks.validate_set(loaded)
    if include_spoke_build:
        spoke = tasks.load_spoke_build_tasks()
        problems.extend(tasks.validate_spoke_build_set(spoke))
        loaded = loaded + spoke
    if problems:
        for line in problems:
            print(line, file=sys.stderr)
        raise SystemExit(1)
    return loaded


def cmd_list(args) -> int:
    selected = (
        tasks.load_suite_tasks(args.suite)
        if args.suite
        else _tasks(include_spoke_build=True)
    )
    if args.suite == "spoke-build":
        problems = tasks.validate_spoke_build_set(selected)
        if problems:
            for line in problems:
                print(line, file=sys.stderr)
            return 1
    for task in selected:
        print(
            f"{task['suite']:11} {task['id']:32} "
            f"USD {float(task['budget_usd']):4.2f}  {int(task['timeout_seconds']):4}s  {task['grade_mode']}"
        )
    return 0


def cmd_check(_args) -> int:
    loaded = tasks.load_tasks()
    spoke = tasks.load_spoke_build_tasks()
    problems = tasks.validate_set(loaded)
    problems.extend(tasks.validate_spoke_build_set(spoke))
    try:
        loaded_rubric = rubric.load_rubric()
        problems.extend(rubric.validate_rubric(loaded_rubric))
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        problems.append(f"rubric: {exc}")
    n5_report = n5_guard.validate_shared_material()
    if not n5_report["ok"]:
        problems.extend(n5_guard.format_violations(n5_report))
    if problems:
        for line in problems:
            print(line, file=sys.stderr)
        return 1
    cheap = tasks.cheap_tasks(loaded)
    total = sum(float(t["budget_usd"]) for t in cheap)
    spoke_total = sum(float(t["budget_usd"]) for t in spoke)
    print(
        f"ok {len(loaded)} tasks (cheap {len(cheap)}, cap USD {total:.2f}), "
        f"spoke-build {len(spoke)} tasks (single-arm USD {spoke_total:.2f}, "
        f"3x paired USD {spoke_total * 6:.2f} <= USD {tasks.DEFAULT_PER_RUN_BUDGET_CAP_USD:.2f}), "
        f"n5 ok ({n5_report['files_scanned']} files, {n5_report['data_files_checked']} data files <= {n5_report['max_rows']} rows)"
    )
    return 0


def cmd_card(args) -> int:
    task = tasks.task_by_id(_tasks(include_spoke_build=True), args.task)
    sys.stdout.write(card_markdown(task))
    return 0


def cmd_prepare(args) -> int:
    task = tasks.task_by_id(_tasks(), args.task)
    score.prepare(task, args.dest, _repo(args), with_solution=args.with_solution)
    print(args.dest)
    return 0


def cmd_score(args) -> int:
    task = tasks.task_by_id(_tasks(), args.task)
    metrics = score.load_metrics(args.metrics)
    if args.harness:
        metrics["harness"] = args.harness
    result = score.score_worktree(task, args.worktree, _repo(args), metrics)
    _emit(result, args.out)
    return 0 if result["pass"] else 1


def cmd_prove(args) -> int:
    repo = _repo(args)
    failed = 0
    for task in _tasks():
        if task["suite"] != args.suite:
            continue
        row = score.prove_task(task, repo)
        if row.get("skipped"):
            print(f"skip {row['id']}: {row['reason']}")
            continue
        state = "ok" if row["ok"] else "FAIL"
        print(
            f"{state} {row['id']} base_failed={row['base_failed']} gold_passed={row['gold_passed']}"
        )
        if not row["ok"]:
            failed += 1
            print(
                json.dumps({"base": row["base"], "gold": row["gold"]}, indent=2)[:2000]
            )
    return 1 if failed else 0


def cmd_baseline(args) -> int:
    task = tasks.task_by_id(_tasks(), args.task)
    card = adapters.write_card(task, args.dest)
    argv = adapters.baseline_argv(args.harness, card)
    print(" ".join(argv))
    print(f"card: {card}")
    print(
        "dry-run: pass --run to execute this argv in a prepared worktree, then score it"
    )
    if not args.run:
        return 0
    repo = _repo(args)
    work = os.path.join(args.dest, "worktree")
    score.prepare(task, work, repo, with_solution=False)
    try:
        result = adapters.run_baseline(task, args.harness, work, repo)
    finally:
        if not args.keep:
            score.remove_worktree(repo, work)
    _emit(result, args.out)
    return 0 if result["pass"] else 1


def cmd_hub(args) -> int:
    task = tasks.task_by_id(_tasks(), args.task)
    card = adapters.write_card(task, args.dest)
    print(f"card markdown: {card}")
    print(
        "Create that card on the hub board, then dispatch with this body and no other fields:"
    )
    body = {"card": args.card_id or "<planka-card-id>"}
    print(json.dumps(body))
    print(
        "POST /api/hub/runners  (runners_create). The pull request stays a draft. This command does not merge."
    )
    if not args.dispatch:
        print("dry-run: pass --dispatch --card-id after the card exists")
        return 0
    url = os.environ.get("RUNNER_EVAL_DISPATCH_URL", "").strip()
    token = os.environ.get("RUNNER_EVAL_TOKEN", "").strip()
    if not url or not token or not args.card_id:
        print(
            "dispatch needs RUNNER_EVAL_DISPATCH_URL, RUNNER_EVAL_TOKEN, and --card-id",
            file=sys.stderr,
        )
        return 2
    payload = json.dumps(adapters.hub_body(args.card_id)).encode()
    req = urllib.request.Request(url, data=payload, method="POST")
    req.add_header("content-type", "application/json")
    req.add_header("authorization", f"Bearer {token}")
    try:
        with urlopen(req, timeout=60) as resp:
            raw = resp.read(8192).decode("utf-8", "replace")
            print(score.redact(raw))
    except urllib.error.HTTPError as exc:
        print(score.redact(exc.read(2000).decode("utf-8", "replace")), file=sys.stderr)
        return 1
    return 0


def _write_json(result: dict, path: str) -> None:
    text = json.dumps(result, indent=2)
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text + "\n")


def _emit(result: dict, path: str | None) -> None:
    text = json.dumps(result, indent=2)
    print(text)
    if path:
        _write_json(result, path)


def _is_harness_arg(value: str) -> bool:
    return value in adapters.BASELINES and not os.path.exists(value)


def cmd_compare(args) -> int:
    try:
        baseline_is_harness = _is_harness_arg(args.baseline)
        candidate_is_harness = _is_harness_arg(args.candidate)
        if baseline_is_harness != candidate_is_harness:
            raise ValueError(
                "compare requires both --baseline and --candidate to be result paths "
                "or both to be baseline harness names"
            )

        if args.repeats < 1:
            raise ValueError("repeats must be >= 1")
        if args.noise_floor < 0:
            raise ValueError("noise_floor must be >= 0")
        for cap_name, cap_val in (
            ("max_budget_usd", args.max_budget_usd),
            ("max_tokens", args.max_tokens),
            ("max_requests", args.max_requests),
        ):
            if cap_val is not None and cap_val < 0:
                raise ValueError(f"{cap_name} must be >= 0")

        max_budget_usd = args.max_budget_usd
        if max_budget_usd is None and args.suite == "spoke-build":
            max_budget_usd = tasks.DEFAULT_PER_RUN_BUDGET_CAP_USD

        if baseline_is_harness:
            loaded = _tasks(include_spoke_build=True)
            if args.tasks:
                selected = [tasks.task_by_id(loaded, tid) for tid in args.tasks]
            else:
                suite_name = args.suite or "cheap"
                selected = [t for t in loaded if t["suite"] == suite_name]
            task_ids = [t["id"] for t in selected]
            if not args.run:
                plan = {
                    "dry_run": True,
                    "suite": args.suite or "cheap",
                    "task_ids": task_ids,
                    "repeats": args.repeats,
                    "noise_floor": args.noise_floor,
                    "caps": {
                        "max_budget_usd": max_budget_usd,
                        "max_tokens": args.max_tokens,
                        "max_requests": args.max_requests,
                    },
                    "note": "pass --run --dest <dir> to execute baseline CLIs in prepared worktrees",
                }
                _emit(plan, args.out)
                return 0
            if not args.dest:
                raise ValueError("--run with harness names requires --dest <dir>")
            repo = _repo(args)
            task_map = {t["id"]: t for t in selected}
            counter = [0]

            def _make_runner(harness_name: str):
                def _run_one(tid: str, repeat: int) -> dict:
                    counter[0] += 1
                    work = os.path.join(
                        args.dest, f"trial-{counter[0]:04d}-{tid}-r{repeat}"
                    )
                    task = task_map[tid]
                    score.prepare(task, work, repo, with_solution=False)
                    try:
                        return adapters.run_baseline(task, harness_name, work, repo)
                    finally:
                        if not args.keep:
                            score.remove_worktree(repo, work)

                return _run_one

            blind_packet, unblind_key = compare.run_paired_comparison(
                task_ids,
                _make_runner(args.baseline),
                _make_runner(args.candidate),
                repeats=args.repeats,
                noise_floor=args.noise_floor,
                max_budget_usd=max_budget_usd,
                max_tokens=args.max_tokens,
                max_requests=args.max_requests,
                seed=args.seed,
                baseline_label=args.baseline,
                candidate_label=args.candidate,
                suite=args.suite,
            )
        else:
            baseline_runs = compare.load_results(args.baseline)
            candidate_runs = compare.load_results(args.candidate)
            if args.tasks:
                task_ids = list(args.tasks)
            elif args.suite:
                task_ids = [
                    t["id"]
                    for t in _tasks(include_spoke_build=True)
                    if t["suite"] == args.suite
                ]
            else:
                task_ids = None
            blind_packet, unblind_key = compare.compare_results(
                task_ids,
                baseline_runs,
                candidate_runs,
                repeats=args.repeats,
                noise_floor=args.noise_floor,
                max_budget_usd=max_budget_usd,
                max_tokens=args.max_tokens,
                max_requests=args.max_requests,
                seed=args.seed,
                baseline_label=os.path.basename(os.path.abspath(args.baseline)),
                candidate_label=os.path.basename(os.path.abspath(args.candidate)),
                suite=args.suite,
            )
    except (ValueError, KeyError, FileNotFoundError, RuntimeError) as exc:
        print(score.redact(str(exc)), file=sys.stderr)
        return 2

    _emit(blind_packet, args.out)
    if args.key_out:
        _write_json(unblind_key, args.key_out)
    if args.report_only:
        return 0
    return 1 if blind_packet["regression_flagged"] else 0


def cmd_unblind(args) -> int:
    try:
        with open(args.result, encoding="utf-8") as fh:
            blind_result = json.load(fh)
        with open(args.key, encoding="utf-8") as fh:
            unblind_key = json.load(fh)
        summary = compare.unblind_comparison(blind_result, unblind_key)
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(score.redact(str(exc)), file=sys.stderr)
        return 2
    _emit(summary, args.out)
    return 0


def cmd_n5_check(args) -> int:
    try:
        report = n5_guard.validate_shared_material(
            directories=args.dir if args.dir else None,
            extra_dirs=args.extra_dir,
            forbidden_slugs=args.forbidden_slugs,
            forbidden_datasets=args.forbidden_datasets,
            forbidden_hostnames=args.forbidden_hostnames,
            max_rows=args.max_rows,
            check_layering=not args.no_layering,
        )
    except (OSError, ValueError) as exc:
        print(score.redact(str(exc)), file=sys.stderr)
        return 2
    if args.json:
        _emit(report, args.out)
    elif report["ok"]:
        print(
            f"n5 ok ({report['files_scanned']} files, "
            f"{report['data_files_checked']} data files <= {report['max_rows']} rows)"
        )
        if args.out:
            _write_json(report, args.out)
    else:
        for line in n5_guard.format_violations(report):
            print(line, file=sys.stderr)
        if args.out:
            _write_json(report, args.out)
    return 0 if report["ok"] else 1


def cmd_score_rubric(args) -> int:
    try:
        loaded_rubric = rubric.load_rubric(args.rubric)
        problems = rubric.validate_rubric(loaded_rubric)
        if problems:
            raise ValueError("; ".join(problems))
        ledger_builds = rubric.load_ledger(args.ledger)
        sample_info = rubric.select_build_sample(
            ledger_builds,
            min_ledger_builds=args.min_ledger_builds,
            sample_rate=(
                args.sample_rate
                if args.sample_rate is not None
                else float(
                    loaded_rubric.get("default_sample_rate", rubric.DEFAULT_SAMPLE_RATE)
                )
            ),
            max_sample=(
                args.max_sample
                if args.max_sample is not None
                else int(
                    loaded_rubric.get("default_max_sample", rubric.DEFAULT_MAX_SAMPLE)
                )
            ),
            seed=args.seed,
        )
        if not sample_info["eligible"]:
            report = rubric.score_sampled_builds(
                ledger_builds,
                None,
                rubric=loaded_rubric,
                min_ledger_builds=args.min_ledger_builds,
                sample_rate=args.sample_rate,
                max_sample=args.max_sample,
                max_budget_usd=args.max_budget_usd,
                max_tokens=args.max_tokens,
                max_requests=args.max_requests,
                seed=args.seed,
            )
            _emit(report, args.out)
            return 0
        # Offline dry-run sampling plan when invoked from CLI without a live judge model.
        plan = {
            "schema": rubric.RUBRIC_REPORT_SCHEMA,
            "rubric_id": loaded_rubric["id"],
            "report_only": True,
            "dry_run": True,
            "activated": True,
            "ledger_total_builds": len(ledger_builds),
            "ledger_finished_builds": sample_info["finished_count"],
            "min_ledger_builds": args.min_ledger_builds,
            "sampled_count": len(sample_info["selected"]),
            "sampled_build_ids": [
                b.get("build_id") or b.get("id") or f"build-{i}"
                for i, b in enumerate(sample_info["selected"])
            ],
            "caps": {
                "max_budget_usd": args.max_budget_usd,
                "max_tokens": args.max_tokens,
                "max_requests": args.max_requests,
            },
            "note": "pass a judge_fn to runner_eval.rubric.score_sampled_builds to execute rubric scoring",
        }
        _emit(plan, args.out)
        return 0
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(score.redact(str(exc)), file=sys.stderr)
        return 2


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="runner_eval",
        description="Score hub coding-runner tasks and baseline CLIs the same way.",
    )
    sub = parser.add_subparsers(dest="cmd", required=True)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--repo", help="axle checkout used for git show and worktrees")

    p = sub.add_parser("list", parents=[common], help="print the task set and its caps")
    p.add_argument("--suite", choices=("cheap", "extended", "spoke-build"))
    p.set_defaults(func=cmd_list)

    p = sub.add_parser(
        "check",
        parents=[common],
        help="validate fixtures, spoke-build tasks, rubric, budgets, and N5 shared material",
    )
    p.set_defaults(func=cmd_check)

    p = sub.add_parser("card", parents=[common], help="print one card")
    p.add_argument("task")
    p.set_defaults(func=cmd_card)

    p = sub.add_parser(
        "prepare",
        parents=[common],
        help="worktree at the base commit with oracle tests installed",
    )
    p.add_argument("task")
    p.add_argument("--dest", required=True)
    p.add_argument("--with-solution", action="store_true")
    p.set_defaults(func=cmd_prepare)

    p = sub.add_parser(
        "score", parents=[common], help="score a worktree the agent already edited"
    )
    p.add_argument("task")
    p.add_argument("--worktree", required=True)
    p.add_argument("--metrics", help="JSON file with wall_seconds, cost_usd, tokens")
    p.add_argument(
        "--harness", help="label stored on the result (hub, claude, codex, cursor)"
    )
    p.add_argument("--out")
    p.set_defaults(func=cmd_score)

    p = sub.add_parser(
        "prove",
        parents=[common],
        help="oracle fails on the base and passes on the gold sources",
    )
    p.add_argument("--suite", default="cheap", choices=("cheap", "extended"))
    p.set_defaults(func=cmd_prove)

    p = sub.add_parser(
        "baseline", parents=[common], help="print a baseline argv; --run executes it"
    )
    p.add_argument("task")
    p.add_argument("--harness", required=True, choices=tuple(adapters.BASELINES))
    p.add_argument("--dest", required=True)
    p.add_argument("--run", action="store_true")
    p.add_argument("--keep", action="store_true")
    p.add_argument("--out")
    p.set_defaults(func=cmd_baseline)

    p = sub.add_parser(
        "hub",
        parents=[common],
        help="print the runners_create body; --dispatch posts it",
    )
    p.add_argument("task")
    p.add_argument("--dest", required=True)
    p.add_argument("--card-id")
    p.add_argument("--dispatch", action="store_true")
    p.set_defaults(func=cmd_hub)

    p = sub.add_parser(
        "compare",
        parents=[common],
        help="paired blind comparison over the same task ids with repeats and caps",
    )
    p.add_argument(
        "--baseline",
        required=True,
        help="path to baseline results (JSON/JSONL/dir) or a baseline harness name",
    )
    p.add_argument(
        "--candidate",
        required=True,
        help="path to candidate results (JSON/JSONL/dir) or a baseline harness name",
    )
    p.add_argument("--tasks", nargs="+", help="explicit task ids to compare")
    p.add_argument("--suite", choices=("cheap", "extended", "spoke-build"))
    p.add_argument(
        "--repeats",
        type=int,
        default=compare.DEFAULT_REPEATS,
        help=f"repeats per task per arm (default {compare.DEFAULT_REPEATS})",
    )
    p.add_argument(
        "--noise-floor",
        type=float,
        default=compare.DEFAULT_NOISE_FLOOR,
        help=f"pass-rate drop margin before flagging regression (default {compare.DEFAULT_NOISE_FLOOR})",
    )
    p.add_argument("--max-budget-usd", type=float, help="per-run USD cap")
    p.add_argument("--max-tokens", type=int, help="per-run total token cap")
    p.add_argument("--max-requests", type=int, help="per-run total request cap")
    p.add_argument(
        "--seed",
        type=int,
        help="optional RNG seed for deterministic tests (randomized by default)",
    )
    p.add_argument("--out", help="write the blind result packet JSON to this path")
    p.add_argument(
        "--key-out",
        help="write the separate unblind key JSON to this path (never included in blind output)",
    )
    p.add_argument(
        "--report-only",
        action="store_true",
        help="exit 0 even when regression_flagged is true",
    )
    p.add_argument("--run", action="store_true", help="execute harness CLIs")
    p.add_argument("--dest", help="working directory for --run harness execution")
    p.add_argument("--keep", action="store_true", help="keep worktrees after --run")
    p.set_defaults(func=cmd_compare)

    p = sub.add_parser(
        "unblind",
        parents=[common],
        help="join a blind compare packet with its separate unblind key",
    )
    p.add_argument("--result", required=True, help="path to blind compare JSON packet")
    p.add_argument("--key", required=True, help="path to separate unblind key JSON")
    p.add_argument("--out", help="write unblinded summary JSON to this path")
    p.set_defaults(func=cmd_unblind)

    p = sub.add_parser(
        "n5-check",
        parents=[common],
        help="enforce N5 shared-material tenancy and 20-row data-file limit",
    )
    p.add_argument("--dir", action="append", help="override default shared directories")
    p.add_argument(
        "--extra-dir", action="append", help="additional directory or file to scan"
    )
    p.add_argument(
        "--forbidden-slugs",
        nargs="+",
        help="forbidden tenant slugs to refuse in shared material",
    )
    p.add_argument(
        "--forbidden-datasets",
        nargs="+",
        help="forbidden tenant dataset names to refuse in shared material",
    )
    p.add_argument(
        "--forbidden-hostnames",
        nargs="+",
        help="explicit hostnames to refuse (overrides placeholder allowlist)",
    )
    p.add_argument(
        "--max-rows",
        type=int,
        default=n5_guard.DEFAULT_MAX_DATA_ROWS,
        help=f"maximum data rows per fixture file (default {n5_guard.DEFAULT_MAX_DATA_ROWS})",
    )
    p.add_argument(
        "--no-layering",
        action="store_true",
        help="skip dynamic repository layering denylist check",
    )
    p.add_argument("--json", action="store_true", help="emit full JSON report")
    p.add_argument("--out", help="write JSON report to this path")
    p.set_defaults(func=cmd_n5_check)

    p = sub.add_parser(
        "score-rubric",
        parents=[common],
        help="evaluate F15 20-build ledger gate and deterministic build sample (report-only)",
    )
    p.add_argument("--ledger", required=True, help="path to build ledger JSON/JSONL")
    p.add_argument("--rubric", help="path to rubric JSON (default spoke-build.v1)")
    p.add_argument(
        "--min-ledger-builds",
        type=int,
        default=rubric.DEFAULT_MIN_LEDGER_BUILDS,
        help=f"minimum finished ledger builds before sampling activates (default {rubric.DEFAULT_MIN_LEDGER_BUILDS})",
    )
    p.add_argument("--sample-rate", type=float, help="fraction of builds to sample")
    p.add_argument("--max-sample", type=int, help="maximum sampled builds per run")
    p.add_argument(
        "--max-budget-usd",
        type=float,
        default=rubric.DEFAULT_PER_RUN_BUDGET_CAP_USD,
        help=f"per-run USD cap (default {rubric.DEFAULT_PER_RUN_BUDGET_CAP_USD})",
    )
    p.add_argument("--max-tokens", type=int, help="per-run total token cap")
    p.add_argument("--max-requests", type=int, help="per-run total request cap")
    p.add_argument("--seed", type=int, default=0, help="deterministic sampling seed")
    p.add_argument("--out", help="write JSON report to this path")
    p.set_defaults(func=cmd_score_rubric)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
