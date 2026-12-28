# Repro-first fixture bug tasks (SF Phase 3 — S304)

Five self-contained bug-fix tasks for the Software Factory Phase 3 repro-first
and blast-radius evaluation harness (plan unit `S304`, paired with reviewer
rubric unit `S303`).

These tasks live under `tasks/repro-first/` rather than directly in `tasks/` so
the frozen six-task default set checked by `runner_eval check` and
`tests/test_runner_eval.py` remains unchanged.

## Task list

| Id | Bug focus | Blast-radius / special check |
|---|---|---|
| `repro-01-verify-line-order` | Preserve input VERIFY line order, treat prose lines as `not-run`, and halt after the first failure | Repro-first ordering and short-circuit check |
| `repro-02-scope-glob-escape` | Reject `..` path traversal, leading-slash absolute paths, and blank paths in scope glob matching | Security boundary path normalization |
| `repro-03-budget-cap-boundary` | Enforce inclusive `>=` spend/request caps with exact decimal rounding and tolerate `spent_usd=None` | Subscription-path unknown spend handling |
| `repro-04-audit-window-filter` | Compare ISO-8601 audit timestamps as inclusive UTC instants across `Z`, `+00:00`, and non-UTC offsets | Malformed-timestamp resilience |
| `repro-05-planted-caller-break` | Normalize whitespace/case and classify `gateway_502` and `connection_reset` without breaking external callers | **Planted caller break** (`planted_caller_break/` renames `retryable` -> `is_retryable`, passing narrow unit checks while breaking `src/report_aggregator.py`) |

## Fixture layout

Each task under `fixtures/<task-id>/` contains:

- `base/` — Buggy implementation plus `test/base_spec.py` (which passes on `base/` so a repro-first run must add a new failing regression test first).
- `gold/` — Minimal fix preserving all public contracts.
- `oracle/` — Deterministic stdlib `unittest` checks (`*_spec.py`) that fail on `base/` and pass on `gold/`.
- `planted_caller_break/` (`repro-05-planted-caller-break` only) — A plausible-looking fix that passes `unit_only_spec.py` while breaking external caller `src/report_aggregator.py`, used to verify the S303 blast-radius reviewer rubric.

## Verification

From `tools/runner-eval`:

```sh
python3 -m unittest discover -s tasks/repro-first -v
```

All five task JSON files validate with `runner_eval.tasks.load_tasks` and
`runner_eval.tasks.validate_set`, render valid cards with
`runner_eval.card.card_markdown`, and prove `base_failed=True` /
`gold_passed=True` under `runner_eval.score.prove_task`.
