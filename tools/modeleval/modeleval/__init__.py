"""Axle model evaluation harness (docs/plan/model-eval-plan.md).

Foundation (cards ME01 + ME04): packet and task schemas with the rules JSON Schema cannot express,
the redacting import of the legacy banks, and the salvaged sealed-worktree grader, corpus filters and
lane gate. The bake-off runners (orchestration.py, coding.py) and the task builders land in later cards.

Stdlib plus `jsonschema`. Nothing here talks to a proxy, a cluster or a board.
"""

__all__ = ["__version__"]
__version__ = "0.1.0"
