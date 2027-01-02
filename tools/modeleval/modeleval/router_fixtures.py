#!/usr/bin/env python3
"""E2 classifier fixtures runner (docs/prd/auto-router-prd.md 6.3; plan card AR03).

Reads `router-fixture.v1` JSON lines, classifies each through a LiteLLM proxy's
`POST /auto_router/test_routing` (remote mode) or the in-process heuristic scorer (`--local`, needs
litellm), and writes a `model-eval.v1` packet of kind `classifier_fixtures` with the confusion
matrix, accuracy, macro-F1, over-escalation and under-routing rates against the E2 floor
(macro-F1 at least 0.80, under-routing of gold complex at most 10%).

The contamination rule is code: `--split decide` refuses tune, smoke, gate and legacy rows
(`modeleval.tasks.select_split`), and the packet records the split it ran on.

Usage (from tools/modeleval):
  python -m modeleval.router_fixtures --fixtures fixtures/router/legacy-smoke.jsonl \
      --config spike/config.spike.yaml --split smoke --proxy http://127.0.0.1:4010 --out packets/
  python -m modeleval.router_fixtures --fixtures FILE.jsonl --config CONFIG.yaml --split smoke --local --out packets/
"""

from __future__ import annotations

import argparse
import collections
import hashlib
import json
import sys
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

from .keys import KEY_ENV, resolve_api_key
from .packet import new_packet, now_iso, write_packet
from .schemas import SchemaError, iter_jsonl, schema_problems
from .tasks import select_split, task_set_id

TIERS = ("simple", "medium", "complex")
TIER_MAP = {
    "simple": "simple",
    "medium": "medium",
    "complex": "complex",
    "reasoning": "complex",
    "non_reasoning": "simple",
}
FLOOR = [
    {"metric": "macro_f1", "op": ">=", "value": 0.80},
    {"metric": "under_routing_gold_complex", "op": "<=", "value": 0.10},
]


def load_fixtures(path: str | Path) -> list[dict]:
    rows = list(iter_jsonl(path))
    problems: list[str] = []
    for i, row in enumerate(rows):
        problems += [
            f"row {i} ({row.get('id', '?')}): {p}"
            for p in schema_problems("router-fixture.v1", row)
        ]
    if problems:
        raise SchemaError("router-fixture.v1", problems)
    return rows


def load_router_config(path: str | Path) -> dict:
    """The complexity_router_config block, from a full proxy config or a bare block."""
    import yaml  # type: ignore

    doc = yaml.safe_load(Path(path).read_text())
    if isinstance(doc, Mapping) and "complexity_router_config" in doc:
        return dict(doc["complexity_router_config"])
    if isinstance(doc, Mapping) and "model_list" in doc:
        for entry in doc["model_list"]:
            lp = entry.get("litellm_params", {})
            if str(lp.get("model", "")).startswith("auto_router/complexity_router"):
                return dict(lp["complexity_router_config"])
    if isinstance(doc, Mapping) and "tiers" in doc:
        return dict(doc)
    raise ValueError(f"{path}: no complexity_router_config found")


def router_config_id(name: str, config: Mapping[str, Any]) -> str:
    digest = hashlib.sha256(
        json.dumps(config, sort_keys=True).encode("utf-8")
    ).hexdigest()[:12]
    return f"{name}@{digest}"


def remote_classifier(
    proxy: str, key: str, config: Mapping[str, Any], default_model: str
) -> Callable[[dict], dict]:
    def classify(fixture: dict) -> dict:
        body: dict[str, Any] = {
            "complexity_router_config": config,
            "default_model": default_model,
            "messages": fixture["messages"],
        }
        if fixture.get("tools"):
            body["tools"] = fixture["tools"]
        if fixture.get("system"):
            body["system"] = fixture["system"]
        req = urllib.request.Request(
            proxy.rstrip("/") + "/auto_router/test_routing",
            data=json.dumps(body).encode(),
            headers={
                "Authorization": f"Bearer {key}",
                "content-type": "application/json",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                out = json.loads(resp.read())
        except urllib.error.HTTPError as exc:
            raise RuntimeError(
                f"test_routing {exc.code}: {exc.read().decode()[:300]}"
            ) from exc
        return out.get("routing_decision") or {}

    return classify


def _unwrap_classifier(obj: Any, depth: int = 0) -> Any:
    """Router.complexity_routers[...] holds TaggedPreRoutingStrategy wrappers (slots: tags, strategy);
    return the first object with a classify() method."""
    if obj is None or depth > 2:
        return None
    if isinstance(obj, (list, tuple)):
        for item in obj:
            hit = _unwrap_classifier(item, depth)
            if hit is not None:
                return hit
        return None
    if callable(getattr(obj, "classify", None)):
        return obj
    names = list(getattr(type(obj), "_fields", ())) or [
        n for n in dir(obj) if not n.startswith("_")
    ]
    for name in names:
        try:
            value = getattr(obj, name)
        except Exception:
            continue
        if (
            value is None
            or isinstance(value, (str, int, float, bool, dict, bytes))
            or callable(value)
            and not hasattr(value, "classify")
        ):
            continue
        hit = _unwrap_classifier(value, depth + 1)
        if hit is not None:
            return hit
    return None


def local_classifier(config: Mapping[str, Any]) -> Callable[[dict], dict]:
    """In-process heuristic scorer. Requires litellm; builds a Router with placeholder tier models."""
    try:
        import litellm  # type: ignore
    except Exception as exc:  # pragma: no cover
        raise RuntimeError(
            "local mode needs litellm installed (pip install litellm==1.102.0)"
        ) from exc
    tiers = config.get("tiers") or {}
    names = sorted({str(v) for v in tiers.values() if isinstance(v, str)})
    model_list = [
        {
            "model_name": n,
            "litellm_params": {
                "model": f"openai/{n}",
                "api_key": "sk-placeholder",
                "api_base": "http://127.0.0.1:9",
            },
        }
        for n in names
    ]
    model_list.append(
        {
            "model_name": "auto-fixtures",
            "litellm_params": {
                "model": "auto_router/complexity_router",
                "complexity_router_default_model": "medium",
                "complexity_router_config": dict(config),
            },
        }
    )
    router = litellm.Router(model_list=model_list)  # type: ignore[attr-defined]
    cr = _unwrap_classifier(router.complexity_routers["auto-fixtures"])
    if cr is None:
        raise RuntimeError(
            "no ComplexityRouter with classify() found under Router.complexity_routers"
        )

    def classify(fixture: dict) -> dict:
        ask = newest_ask(fixture["messages"])
        tier, score, signals = cr.classify(ask or "")
        name = getattr(tier, "value", None) or getattr(tier, "name", None) or str(tier)
        return {
            "tier": str(name).upper(),
            "score": score,
            "signals": list(signals),
            "cause": "heuristic_scorer",
        }

    return classify


def newest_ask(messages: list) -> str | None:
    for m in reversed(messages):
        if m.get("role") == "user":
            c = m.get("content")
            if isinstance(c, list):
                c = " ".join(
                    p.get("text", "")
                    for p in c
                    if isinstance(p, dict) and p.get("type") == "text"
                )
            return c if isinstance(c, str) else None
    return None


def normalise_tier(decision: Mapping[str, Any]) -> str:
    return TIER_MAP.get(str(decision.get("tier", "")).lower(), "none")


def floor_pass(
    scores: Mapping[str, float], floor: list[dict[str, Any]] = FLOOR
) -> bool:
    ops = {
        ">=": lambda a, b: a >= b,
        "<=": lambda a, b: a <= b,
        "==": lambda a, b: a == b,
        ">": lambda a, b: a > b,
        "<": lambda a, b: a < b,
    }
    return all(
        ops[f["op"]](float(scores.get(f["metric"], float("nan"))), float(f["value"]))
        for f in floor
    )


def score(rows: list[dict], preds: list[str], causes: list[str]) -> dict:
    cm: collections.Counter = collections.Counter()
    for r, p in zip(rows, preds, strict=False):
        cm[(r["gold_tier"], p)] += 1
    n = len(rows)
    acc = sum(cm[(t, t)] for t in TIERS) / n if n else 0.0
    over = (
        sum(
            v
            for (g, p), v in cm.items()
            if p in TIERS and TIERS.index(p) > TIERS.index(g)
        )
        / n
        if n
        else 0.0
    )
    under = (
        sum(
            v
            for (g, p), v in cm.items()
            if p in TIERS and TIERS.index(p) < TIERS.index(g)
        )
        / n
        if n
        else 0.0
    )
    gold_cx = sum(v for (g, _p), v in cm.items() if g == "complex")
    under_cx = (
        sum(
            v
            for (g, p), v in cm.items()
            if g == "complex" and p in TIERS and p != "complex"
        )
        / gold_cx
        if gold_cx
        else 0.0
    )
    f1s = []
    for t in TIERS:
        tp = cm[(t, t)]
        fp = sum(v for (g, p), v in cm.items() if p == t and g != t)
        fn = sum(v for (g, p), v in cm.items() if g == t and p != t)
        prec = tp / (tp + fp) if tp + fp else 0.0
        rec = tp / (tp + fn) if tp + fn else 0.0
        f1s.append(2 * prec * rec / (prec + rec) if prec + rec else 0.0)
    out = {
        "n": n,
        "accuracy": round(acc, 4),
        "macro_f1": round(sum(f1s) / len(f1s), 4),
        "over_escalation": round(over, 4),
        "under_routing": round(under, 4),
        "under_routing_gold_complex": round(under_cx, 4),
        "confusion": {f"{g}->{p}": v for (g, p), v in sorted(cm.items())},
        "causes": dict(collections.Counter(causes)),
    }
    out["floor_pass"] = floor_pass(out)
    return out


def run(
    rows: list[dict],
    classify: Callable[[dict], dict],
    split: str,
    *,
    config_name: str,
    config: Mapping[str, Any],
    mode: str,
    fixture_name: str,
    proxy_image_digest: str = "unknown",
) -> dict:
    preds, causes = [], []
    for r in rows:
        d = classify(r)
        preds.append(normalise_tier(d))
        causes.append(str(d.get("cause", "unknown")))
    notes = f"mode={mode}; split={split}" + (
        "; smoke rows never count toward a gate" if split == "smoke" else ""
    )
    pk = new_packet(
        "classifier_fixtures",
        "router-fixtures",
        task_set_id=task_set_id(rows, fixture_name),
        split=split,
        floor=FLOOR,
        # the heuristic classifier spends nothing; the alias records that no eval key was minted
        eval_key_alias="eval-none-heuristic",
        proxy_image_digest=proxy_image_digest,
        classifier=score(rows, preds, causes),
        router_config_id=router_config_id(config_name, config),
        proxy_url_class="local" if mode == "local" else "canary",
        notes=notes,
    )
    pk["finished_at"] = now_iso()
    return pk


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument("--fixtures", required=True, type=Path)
    ap.add_argument(
        "--config",
        required=True,
        type=Path,
        help="proxy config or bare complexity_router_config YAML",
    )
    ap.add_argument("--split", required=True, choices=["tune", "decide", "smoke"])
    ap.add_argument("--proxy", default=None, help="proxy base URL for remote mode")
    ap.add_argument(
        "--key",
        default=None,
        help="virtual key for remote mode; prefer the MODELEVAL_KEY environment variable",
    )
    ap.add_argument(
        "--local",
        action="store_true",
        help="in-process heuristic scorer (needs litellm)",
    )
    ap.add_argument("--default-model", default="medium")
    ap.add_argument(
        "--proxy-image-digest",
        default="unknown",
        help="sha256:... of the proxy image the run talked to",
    )
    ap.add_argument("--out", type=Path, default=Path("packets"))
    ap.add_argument("--print-misroutes", action="store_true")
    a = ap.parse_args(argv)

    rows = select_split(load_fixtures(a.fixtures), a.split)
    if not rows:
        print(f"no rows with split={a.split}", file=sys.stderr)
        return 2
    config = load_router_config(a.config)
    if a.local:
        classify, mode = local_classifier(config), "local"
    else:
        key = resolve_api_key(a.key)
        if not (a.proxy and key):
            ap.error(f"--proxy and {KEY_ENV} (or --key) are required unless --local")
        classify, mode = (
            remote_classifier(a.proxy, key, config, a.default_model),
            "remote",
        )
    pk = run(
        rows,
        classify,
        a.split,
        config_name=a.config.name,
        config=config,
        mode=mode,
        fixture_name=a.fixtures.stem,
        proxy_image_digest=a.proxy_image_digest,
    )
    path = write_packet(pk, a.out)
    c = pk["classifier"]
    print(
        f"{path}: n={c['n']} acc={c['accuracy']} macroF1={c['macro_f1']} over={c['over_escalation']} under={c['under_routing']} floor_pass={c['floor_pass']}"
    )
    if a.print_misroutes:
        for r in rows:
            d = classify(r)
            p = normalise_tier(d)
            if p != r["gold_tier"]:
                print(
                    f"  {r['id']}: gold={r['gold_tier']} pred={p} cause={d.get('cause')}"
                )
    return 0


if __name__ == "__main__":
    sys.exit(main())
