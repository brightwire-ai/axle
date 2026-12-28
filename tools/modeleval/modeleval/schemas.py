"""Load the repository JSON Schemas (schemas/*.json) and validate documents against them."""

from __future__ import annotations

import json
from collections.abc import Iterable
from functools import cache
from pathlib import Path
from typing import Any

import jsonschema

REPO_ROOT = Path(__file__).resolve().parents[3]
SCHEMAS_DIR = REPO_ROOT / "schemas"

SCHEMA_FILES = {
    "model-eval.v1": "model-eval.v1.json",
    "orch-task.v1": "orch-task.v1.json",
    "code-task.v1": "code-task.v1.json",
    "router-fixture.v1": "router-fixture.v1.json",
    "tier-eval.v1": "tier-eval.v1.json",
}


class SchemaError(ValueError):
    """A document failed schema validation. `problems` lists every violation."""

    def __init__(self, name: str, problems: list[str]):
        self.name = name
        self.problems = problems
        super().__init__(f"{name}: " + "; ".join(problems))


@cache
def load_schema(name: str) -> dict[str, Any]:
    try:
        filename = SCHEMA_FILES[name]
    except KeyError as exc:
        raise KeyError(
            f"unknown schema {name!r}; known: {sorted(SCHEMA_FILES)}"
        ) from exc
    with (SCHEMAS_DIR / filename).open(encoding="utf-8") as fh:
        return json.load(fh)


@cache
def _validator(name: str) -> jsonschema.Draft202012Validator:
    schema = load_schema(name)
    jsonschema.Draft202012Validator.check_schema(schema)
    return jsonschema.Draft202012Validator(
        schema, format_checker=jsonschema.FormatChecker()
    )


def _format_error(err: jsonschema.ValidationError) -> str:
    path = "/".join(str(p) for p in err.absolute_path) or "<root>"
    return f"{path}: {err.message}"


def schema_problems(name: str, doc: Any) -> list[str]:
    """Every schema violation as a readable string (empty list means valid)."""
    return sorted(_format_error(e) for e in _validator(name).iter_errors(doc))


def require_schema(name: str, doc: Any) -> None:
    problems = schema_problems(name, doc)
    if problems:
        raise SchemaError(name, problems)


def iter_jsonl(path: str | Path) -> Iterable[dict[str, Any]]:
    with Path(path).open(encoding="utf-8") as fh:
        for lineno, line in enumerate(fh, 1):
            line = line.strip()
            if not line:
                continue
            try:
                yield json.loads(line)
            except json.JSONDecodeError as exc:
                raise ValueError(f"{path}:{lineno}: invalid JSON: {exc}") from exc


def write_jsonl(path: str | Path, rows: Iterable[dict[str, Any]]) -> int:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    n = 0
    with p.open("w", encoding="utf-8") as fh:
        for row in rows:
            fh.write(json.dumps(row, ensure_ascii=False, sort_keys=True) + "\n")
            n += 1
    return n
