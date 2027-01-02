#!/usr/bin/env python3
"""Tool-safety replay (docs/prd/auto-router-prd.md 4.2, 7.1; plan card AR04).

Replays captured tool-bearing gateway requests through one or more proxy aliases several times
and decides whether each alias may carry tool turns. A response is well formed when it carries at
least one tool call whose `arguments` is a JSON object; a zero-token `stop` (LiteLLM's mapping of
Vertex MALFORMED_FUNCTION_CALL), a python-syntax call, or a text-only answer to a request that
needs a tool is a failure. The verdict is the `bw_tool_safe` evidence line the fleet PR cites.

Fixture format (JSON, redacted): {"id": ..., "request": {<chat completion body without model>},
"expects_tool": true}. The 2026-09-21 capture is not in this repository; it is replayed from the
seat that holds it (docs/status/2026-09-21-agent-memory.md).

Usage (from tools/modeleval):
  MODELEVAL_KEY=... python -m modeleval.toolsafe --fixtures captures/ --alias gemini-3-flash --alias grok-4.5 \
      --proxy http://127.0.0.1:4010 --repeats 3 --out packets/
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

from .keys import KEY_ENV, resolve_api_key
from .packet import new_packet, now_iso, write_packet
from .tasks import task_set_id

FLOOR = [{"metric": "well_formed_rate", "op": ">=", "value": 1.0}]


def classify_response(resp: Mapping[str, Any], expects_tool: bool) -> str:
    """well_formed | empty | malformed | text."""
    choices = resp.get("choices") or []
    usage = resp.get("usage") or {}
    if not choices:
        return "empty"
    first = choices[0]
    msg = first.get("message") or {}
    calls = msg.get("tool_calls") or []
    if calls:
        for c in calls:
            fn = c.get("function") or {}
            try:
                args = json.loads(fn.get("arguments") or "{}")
            except json.JSONDecodeError:
                return "malformed"
            if not isinstance(args, dict) or not fn.get("name"):
                return "malformed"
        return "well_formed"
    if int(usage.get("completion_tokens") or 0) == 0 and first.get("finish_reason") in (
        None,
        "stop",
    ):
        return "empty"
    if (msg.get("content") or "").strip():
        return "text" if expects_tool else "well_formed"
    return "empty"


def verdict(counts: Mapping[str, int], total: int) -> str:
    return "PASS" if total and counts.get("well_formed", 0) == total else "FAIL"


def remote_call(proxy: str, key: str) -> Callable[[str, dict], dict]:
    def call(alias: str, body: dict) -> dict:
        b = dict(body)
        b["model"] = alias
        b["stream"] = False
        req = urllib.request.Request(
            proxy.rstrip("/") + "/v1/chat/completions",
            data=json.dumps(b).encode(),
            headers={
                "Authorization": f"Bearer {key}",
                "content-type": "application/json",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=180) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as exc:
            return {"error": exc.code, "detail": exc.read().decode()[:200]}

    return call


def replay(
    alias: str, fixtures: list[dict], call: Callable[[str, dict], dict], repeats: int
) -> dict:
    counts = {"well_formed": 0, "empty": 0, "malformed": 0, "text": 0, "errors": 0}
    total = 0
    for fx in fixtures:
        for _ in range(repeats):
            total += 1
            resp = call(alias, fx["request"])
            if "error" in resp:
                counts["errors"] += 1
                continue
            counts[classify_response(resp, fx.get("expects_tool", True))] += 1
    return {
        "alias": alias,
        "requests": len(fixtures),
        "repeats": repeats,
        "well_formed": counts["well_formed"],
        "empty": counts["empty"],
        "malformed": counts["malformed"] + counts["text"],
        "errors": counts["errors"],
        "verdict": verdict(counts, total),
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument(
        "--fixtures",
        required=True,
        type=Path,
        help="directory of *.json capture fixtures",
    )
    ap.add_argument(
        "--alias",
        required=True,
        action="append",
        help="proxy alias to replay (repeatable)",
    )
    ap.add_argument("--proxy", required=True)
    ap.add_argument(
        "--key",
        default=None,
        help=f"virtual key for remote mode; prefer the {KEY_ENV} environment variable",
    )
    ap.add_argument(
        "--eval-key-alias",
        default=None,
        help="alias of the eval virtual key the calls bill to",
    )
    ap.add_argument("--proxy-image-digest", default="unknown")
    ap.add_argument("--repeats", type=int, default=3)
    ap.add_argument("--out", type=Path, default=Path("packets"))
    a = ap.parse_args(argv)
    fixtures = [json.loads(p.read_text()) for p in sorted(a.fixtures.glob("*.json"))]
    if not fixtures:
        print("no fixtures", file=sys.stderr)
        return 2
    key = resolve_api_key(a.key)
    if not key:
        ap.error(f"--proxy requires {KEY_ENV} or --key")
    call = remote_call(a.proxy, key)
    results = [replay(alias, fixtures, call, a.repeats) for alias in a.alias]
    ids = [{"id": f.get("id", str(i))} for i, f in enumerate(fixtures)]
    pk = new_packet(
        "tool_safety",
        "toolsafe",
        task_set_id=task_set_id(ids, a.fixtures.name),
        split="gate",
        floor=FLOOR,
        eval_key_alias=a.eval_key_alias,
        proxy_image_digest=a.proxy_image_digest,
        tool_safety=results,
        proxy_url_class="canary",
        notes=f"{len(fixtures)} captured requests x {a.repeats} repeats",
    )
    pk["finished_at"] = now_iso()
    path = write_packet(pk, a.out)
    for r in results:
        print(
            f"{r['alias']}: {r['verdict']} well_formed={r['well_formed']}/{r['requests'] * r['repeats']} empty={r['empty']} malformed={r['malformed']} errors={r['errors']}"
        )
    print(path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
