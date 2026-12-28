"""`model-eval.v1` evidence packets: schema validation plus the rules the plan states in prose.

Rules enforced here (docs/plan/model-eval-plan.md Sections 1, 5.1 card ME01; PRD A.6):

* **No prompt text.** No key anywhere in the packet may be named like prompt content (`prompt`,
  `messages`, `content`, `input`, `brief`, `response`, `completion`, `output`, `text`) and no string
  value may exceed `MAX_STRING_CHARS`. Packets are published as a hub dataset.
* **No zero-cost winners.** A candidate with `spend_usd` 0 (no spend rows for the run key) must carry
  `verdict: disqualified` and appear in `disqualified[]` with reason `no_spend_data`. The legacy price
  table priced gpt-6-astra at 0.0 and it topped a leaderboard.
* **Value above a floor.** `rank_policy` is the constant `value_above_floor` and `floor[]` is
  non-empty (the schema does that); every candidate with `floor_pass: false` must have verdict
  `hold` or `disqualified`, never a `replace_*` verdict.
* **Equal-N.** Within one role every non-disqualified candidate has the same `n_items` and `seeds`.
* **Gate rows never decide.** A `pr` recommendation needs `split: decide` (schema) and at least one
  `replace_*` verdict.
* **Judge on record** when a role result carries a `win_rate`.
"""

from __future__ import annotations

import datetime as _dt
import json as _json
import re as _re
from collections import Counter
from collections.abc import Iterator
from pathlib import Path as _Path
from typing import Any

from .schemas import require_schema, schema_problems

FORBIDDEN_KEYS = frozenset(
    {
        "prompt",
        "prompts",
        "messages",
        "content",
        "input",
        "inputs",
        "brief",
        "response",
        "responses",
        "completion",
        "output",
        "outputs",
        "text",
        "transcript",
    }
)
MAX_STRING_CHARS = 2000
NO_SPEND_REASON = "no_spend_data"


class PacketError(ValueError):
    def __init__(self, problems: list[str]):
        self.problems = problems
        super().__init__("; ".join(problems))


def _walk(node: Any, path: str = "") -> Iterator[tuple[str, str, Any]]:
    """Yield (path, key, value) for every dict entry, containers included, so an empty `messages: []`
    is still seen."""
    if isinstance(node, dict):
        for k, v in node.items():
            yield f"{path}/{k}", str(k), v
            yield from _walk(v, f"{path}/{k}")
    elif isinstance(node, list):
        for i, v in enumerate(node):
            yield from _walk(v, f"{path}/{i}")


def prompt_text_problems(packet: Any) -> list[str]:
    problems: list[str] = []
    for path, key, value in _walk(packet):
        if key in FORBIDDEN_KEYS:
            problems.append(
                f"{path}: key {key!r} looks like prompt content; packets carry numbers only"
            )
        if isinstance(value, str) and len(value) > MAX_STRING_CHARS:
            problems.append(
                f"{path}: string of {len(value)} chars exceeds {MAX_STRING_CHARS}; packets carry numbers only"
            )
    return problems


def _role_results(packet: dict[str, Any]) -> list[dict[str, Any]]:
    return list(packet.get("roles") or []) + list(packet.get("tiers") or [])


def semantic_problems(packet: dict[str, Any]) -> list[str]:
    problems: list[str] = []
    disqualified = {
        (d.get("model"), d.get("reason")) for d in packet.get("disqualified") or []
    }
    any_replace = False
    for role in _role_results(packet):
        alias = role.get("alias", "?")
        live = []
        for cand in role.get("candidates") or []:
            model = cand.get("model", "?")
            verdict = cand.get("verdict")
            if verdict in ("replace_quality", "replace_cost"):
                any_replace = True
            if float(cand.get("spend_usd") or 0) <= 0:
                if verdict != "disqualified":
                    problems.append(
                        f"roles[{alias}]/{model}: spend_usd is 0 but verdict is {verdict!r}; no spend data means disqualified"
                    )
                if (model, NO_SPEND_REASON) not in disqualified:
                    problems.append(
                        f"roles[{alias}]/{model}: spend_usd is 0 but disqualified[] has no {NO_SPEND_REASON} entry"
                    )
            if cand.get("floor_pass") is False and verdict in (
                "replace_quality",
                "replace_cost",
            ):
                problems.append(
                    f"roles[{alias}]/{model}: floor_pass false with verdict {verdict!r}; the floor comes first"
                )
            if "win_rate" in cand and not packet.get("judge"):
                problems.append(
                    f"roles[{alias}]/{model}: win_rate present but the packet names no judge"
                )
            if verdict != "disqualified":
                live.append(cand)
        n_items = Counter(int(c.get("n_items", -1)) for c in live)
        seeds = Counter(int(c.get("seeds", -1)) for c in live)
        if len(n_items) > 1:
            problems.append(
                f"roles[{alias}]: unequal n_items across candidates {dict(n_items)}; equal-N evidence only"
            )
        if len(seeds) > 1:
            problems.append(
                f"roles[{alias}]: unequal seeds across candidates {dict(seeds)}; equal-N evidence only"
            )
    if packet.get("recommendation") == "pr" and not any_replace:
        problems.append("recommendation is pr but no candidate has a replace_* verdict")
    if packet.get("recommendation") == "pr" and packet.get("split") != "decide":
        problems.append(
            f"recommendation is pr on split {packet.get('split')!r}; only decide rows may change an alias"
        )
    return problems


def packet_problems(packet: Any) -> list[str]:
    problems = schema_problems("model-eval.v1", packet)
    if not isinstance(packet, dict):
        return problems
    problems += prompt_text_problems(packet)
    if not problems:
        problems += semantic_problems(packet)
    return problems


def validate_packet(packet: Any) -> dict[str, Any]:
    problems = packet_problems(packet)
    if problems:
        raise PacketError(problems)
    return packet


# --- building and writing packets (shared by every runner) ---------------------------------------

RUN_ID_RE = _re.compile(r"^me-[0-9]{8}T[0-9]{6}Z-[a-z0-9-]{3,40}$")


def now_iso() -> str:
    return (
        _dt.datetime.now(_dt.UTC)
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z")
    )


def new_run_id(slug: str, when: _dt.datetime | None = None) -> str:
    """`me-<UTC stamp>-<slug>`; the slug is lower-case letters, digits and dashes (3 to 40)."""
    stamp = (when or _dt.datetime.now(_dt.UTC)).strftime("%Y%m%dT%H%M%SZ")
    rid = f"me-{stamp}-{slug}"
    if not RUN_ID_RE.match(rid):
        raise ValueError(f"run_id {rid!r} does not match {RUN_ID_RE.pattern}")
    return rid


def new_packet(
    kind: str,
    slug: str,
    *,
    task_set_id: str,
    split: str,
    floor: list[dict[str, Any]],
    opened_by: str = "manual",
    eval_key_alias: str | None = None,
    proxy_image_digest: str = "unknown",
    **fields: Any,
) -> dict[str, Any]:
    """A packet skeleton with every required field set. Recommendation defaults to `hold`; runners
    only ever raise it to `pr` on a decide split with a replace_* verdict (validate_packet checks)."""
    run_id = new_run_id(slug)
    packet: dict[str, Any] = {
        "schema": "model-eval.v1",
        "run_id": run_id,
        "kind": kind,
        "opened_by": opened_by,
        "started_at": now_iso(),
        "proxy_image_digest": proxy_image_digest,
        "eval_key_alias": eval_key_alias or f"eval-{run_id}",
        "rank_policy": "value_above_floor",
        "floor": floor,
        "task_set_id": task_set_id,
        "split": split,
        "recommendation": "hold",
    }
    packet.update(fields)
    return packet


def write_packet(packet: dict[str, Any], out_dir: str | _Path) -> _Path:
    """Validate, then write `<out_dir>/<run_id>.json` (sorted keys). Invalid packets are never written."""
    validate_packet(packet)
    out = _Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    path = out / f"{packet['run_id']}.json"
    path.write_text(
        _json.dumps(packet, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    return path


__all__ = [
    "PacketError",
    "FORBIDDEN_KEYS",
    "MAX_STRING_CHARS",
    "RUN_ID_RE",
    "packet_problems",
    "validate_packet",
    "prompt_text_problems",
    "semantic_problems",
    "require_schema",
    "now_iso",
    "new_run_id",
    "new_packet",
    "write_packet",
]
