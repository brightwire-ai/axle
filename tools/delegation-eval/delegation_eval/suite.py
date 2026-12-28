"""Load and validate sealed delegation routing eval suites."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DEFAULT_SUITE_PATH = (
    Path(__file__).resolve().parent.parent / "suites" / "cohort-v1.json"
)
VALID_CATEGORIES = frozenset(
    {"direct_main", "single_specialist", "negative_non_owner", "multi_fanout"}
)
VALID_ACTIONS = frozenset({"direct", "delegate"})
MIN_PROMPTS = 60


@dataclass(frozen=True)
class EvalPrompt:
    id: str
    category: str
    prompt: str
    expected_action: str
    expected_specialists: tuple[str, ...]
    claimed_domain: bool


@dataclass(frozen=True)
class EvalSuite:
    name: str
    version: int
    roster: tuple[dict[str, Any], ...]
    prompts: tuple[EvalPrompt, ...]
    sha256: str
    path: Path


def load_suite(path: str | Path | None = None) -> EvalSuite:
    suite_path = Path(path) if path else DEFAULT_SUITE_PATH
    raw = json.loads(suite_path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError("suite must be a JSON object")
    version = int(raw.get("version") or 0)
    if version != 1:
        raise ValueError(f"unsupported suite version: {version}")
    name = str(raw.get("name") or "").strip()
    if not name:
        raise ValueError("suite name is required")

    roster_raw = raw.get("roster")
    if not isinstance(roster_raw, list) or not roster_raw:
        raise ValueError("suite roster must be a non-empty list")
    roster_ids: set[str] = set()
    roster_list: list[dict[str, Any]] = []
    for entry in roster_raw:
        if not isinstance(entry, dict) or not str(entry.get("id") or "").strip():
            raise ValueError("each roster entry requires an id")
        rid = str(entry["id"]).strip()
        if rid in roster_ids:
            raise ValueError(f"duplicate roster id: {rid}")
        roster_ids.add(rid)
        roster_list.append(entry)

    prompts_raw = raw.get("prompts")
    if not isinstance(prompts_raw, list) or len(prompts_raw) < MIN_PROMPTS:
        raise ValueError(
            f"sealed suite must contain at least {MIN_PROMPTS} prompts (found {len(prompts_raw) if isinstance(prompts_raw, list) else 0})"
        )

    seen_ids: set[str] = set()
    prompts: list[EvalPrompt] = []
    for item in prompts_raw:
        if not isinstance(item, dict):
            raise ValueError("each prompt entry must be an object")
        pid = str(item.get("id") or "").strip()
        if not pid or pid in seen_ids:
            raise ValueError(f"missing or duplicate prompt id: {pid!r}")
        seen_ids.add(pid)
        category = str(item.get("category") or "").strip()
        if category not in VALID_CATEGORIES:
            raise ValueError(f"prompt {pid}: invalid category {category!r}")
        text = str(item.get("prompt") or "").strip()
        if not text:
            raise ValueError(f"prompt {pid}: empty prompt text")
        action = str(item.get("expected_action") or "").strip()
        if action not in VALID_ACTIONS:
            raise ValueError(f"prompt {pid}: invalid expected_action {action!r}")
        exp_raw = item.get("expected_specialists")
        if not isinstance(exp_raw, list):
            raise ValueError(f"prompt {pid}: expected_specialists must be a list")
        exp = tuple(str(s).strip() for s in exp_raw)
        if action == "direct" and exp:
            raise ValueError(
                f"prompt {pid}: direct prompts must have empty expected_specialists"
            )
        if action == "delegate" and not exp:
            raise ValueError(
                f"prompt {pid}: delegate prompts must name >= 1 specialist"
            )
        if category == "multi_fanout" and len(set(exp)) < 2:
            raise ValueError(
                f"prompt {pid}: multi_fanout must name >= 2 distinct specialists"
            )
        for sp in exp:
            if sp not in roster_ids:
                raise ValueError(f"prompt {pid}: unknown specialist {sp!r}")
        claimed = bool(item.get("claimed_domain", False))
        prompts.append(
            EvalPrompt(
                id=pid,
                category=category,
                prompt=text,
                expected_action=action,
                expected_specialists=exp,
                claimed_domain=claimed,
            )
        )

    present_cats = {p.category for p in prompts}
    missing_cats = VALID_CATEGORIES - present_cats
    if missing_cats:
        raise ValueError(f"suite missing required categories: {sorted(missing_cats)}")

    canonical = json.dumps(
        {
            "version": version,
            "name": name,
            "roster": roster_list,
            "prompts": [
                {
                    "id": p.id,
                    "category": p.category,
                    "prompt": p.prompt,
                    "expected_action": p.expected_action,
                    "expected_specialists": list(p.expected_specialists),
                    "claimed_domain": p.claimed_domain,
                }
                for p in prompts
            ],
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    digest = hashlib.sha256(canonical).hexdigest()

    return EvalSuite(
        name=name,
        version=version,
        roster=tuple(roster_list),
        prompts=tuple(prompts),
        sha256=digest,
        path=suite_path,
    )
