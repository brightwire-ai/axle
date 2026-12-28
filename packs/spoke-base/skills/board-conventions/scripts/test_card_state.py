#!/usr/bin/env python3
"""Unit test for schemas/card-state.v1.json (card C01, plan section 5 row C01; PRD v0.2 section 5.3).

Feeds the three example blocks shipped with the board-conventions skill (EPIC, work card, forked
card) and one invalid block through the schema, then a handful of single-violation blocks so each
conditional rule is exercised. Also checks the one rule JSON Schema cannot express: cap_usd is at
least estimate_usd.

    python3 spoke-base/skills/board-conventions/scripts/test_card_state.py

Schema location: CARD_STATE_SCHEMA if set, else <repo>/schemas/card-state.v1.json resolved from this
file. Requires python3-jsonschema (the same dependency as tools/validate-pack.py).
"""

import copy
import json
import os
import sys

try:
    import jsonschema
except ImportError:  # pragma: no cover
    sys.exit("python3-jsonschema is required (pip install jsonschema)")

HERE = os.path.dirname(os.path.abspath(__file__))
EXAMPLES = os.path.join(HERE, "..", "references", "card-state-examples")
SCHEMA = os.environ.get("CARD_STATE_SCHEMA") or os.path.join(
    HERE, *([".."] * 4), "schemas", "card-state.v1.json"
)


def load(name):
    with open(os.path.join(EXAMPLES, name), encoding="utf-8") as f:
        return json.load(f)


def errors(validator, block):
    return sorted(e.message for e in validator.iter_errors(block))


def cap_rule(block):
    """cap_usd >= estimate_usd when both are present (PRD 8: cap defaults to 1.5 x estimate)."""
    if "estimate_usd" in block and "cap_usd" in block:
        return block["cap_usd"] >= block["estimate_usd"]
    return True


def main():
    failures = []

    def check(cond, msg):
        if not cond:
            failures.append(msg)

    schema = json.load(open(SCHEMA, encoding="utf-8"))
    jsonschema.Draft202012Validator.check_schema(schema)
    v = jsonschema.Draft202012Validator(schema)

    # Three valid shapes.
    epic, work, fork = (
        load("epic.json"),
        load("work-card.json"),
        load("forked-card.json"),
    )
    for name, block in (("epic", epic), ("work-card", work), ("forked-card", fork)):
        errs = errors(v, block)
        check(not errs, f"{name}.json should validate, got: {errs}")
        check(cap_rule(block), f"{name}.json: cap_usd must be >= estimate_usd")

    # One invalid block: every violation named below must be reported.
    bad = load("invalid.json")
    errs = errors(v, bad)
    check(errs, "invalid.json should fail validation")
    joined = "\n".join(errs)
    for needle in (
        "'scoped' is not one of",
        "'runner' is not one of",
        "'R3' is not one of",
        "'fork_reason' is a required property",
        "-1 is less than the minimum of 0",
        "Additional properties are not allowed ('board_home' was unexpected)",
    ):
        check(
            needle in joined,
            f"invalid.json: expected error containing {needle!r}, got:\n{joined}",
        )
    check(
        "'EPIC' does not match" in joined,
        "invalid.json: a forked card's parent must be a work card, not EPIC",
    )
    check(
        not cap_rule(bad),
        "invalid.json: cap_usd < estimate_usd must be caught by the cap rule",
    )

    # Single-violation blocks: each conditional rule on its own.
    def expect_fail(block, why, needle=None):
        errs = errors(v, block)
        check(errs, f"{why}: should fail")
        if needle:
            check(
                any(needle in e for e in errs), f"{why}: expected {needle!r} in {errs}"
            )

    b = copy.deepcopy(epic)
    b["parent"] = "EPIC"
    expect_fail(b, "EPIC with parent", "False schema does not allow")
    b = copy.deepcopy(epic)
    b["status"] = "in-progress"
    expect_fail(b, "EPIC with a work-card status", "'in-progress' is not one of")
    b = copy.deepcopy(epic)
    del b["human"]
    expect_fail(b, "EPIC without the named human", "'human' is a required property")
    b = copy.deepcopy(work)
    b["status"] = "executing"
    expect_fail(b, "work card with an EPIC status", "'executing' is not one of")
    b = copy.deepcopy(work)
    del b["tier"]
    expect_fail(b, "work card without tier", "'tier' is a required property")
    b = copy.deepcopy(work)
    b["topology"] = "single"
    expect_fail(b, "work card carrying topology", "False schema does not allow")
    b = copy.deepcopy(work)
    b["fork_reason"] = "fix"
    expect_fail(b, "unforked card with fork_reason", "False schema does not allow")
    b = copy.deepcopy(work)
    b["owner"] = "Carlos (hub main)"
    expect_fail(b, "owner that is not a persona id", "does not match")
    b = copy.deepcopy(fork)
    b["parent"] = "EPIC"
    expect_fail(b, "forked card whose parent is EPIC", "'EPIC' does not match")
    b = copy.deepcopy(fork)
    del b["fork_reason"]
    expect_fail(
        b, "forked card without fork_reason", "'fork_reason' is a required property"
    )
    b = copy.deepcopy(work)
    b["card"] = "c3"
    expect_fail(b, "lower-case card id", "does not match")
    b = copy.deepcopy(work)
    b["status"] = "Human Review"
    expect_fail(b, "list name instead of status token", "'Human Review' is not one of")

    # Sweep-only fields may be null until the first sweep, and the EPIC may carry them; work cards may not.
    b = copy.deepcopy(epic)
    b["window_spend_usd"] = None
    check(not errors(v, b), "EPIC with window_spend_usd null should validate")
    b = copy.deepcopy(work)
    b["window_spend_usd"] = 1
    expect_fail(b, "work card with window_spend_usd", "False schema does not allow")

    if failures:
        print("\n".join(f"FAIL: {f}" for f in failures), file=sys.stderr)
        sys.exit(1)
    print(
        "test_card_state: ok (3 valid shapes, 1 invalid block, 14 single-violation checks, cap rule)"
    )


if __name__ == "__main__":
    main()
