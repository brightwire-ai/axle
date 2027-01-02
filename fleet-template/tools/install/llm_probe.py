#!/usr/bin/env python3
"""Model probe gate (plan unit A10): one small request per llm/models.yaml entry through the platform LiteLLM proxy.

  llm_probe.py --base <proxy url> --key-file <file with the master key> --catalog llm/models.yaml
               [--yamlio <dir with fleetlib>] [--report <file.md>] [--dimensions 1536]

chat entries (and routers) answer a one-line completion; embedding entries return a vector, of --dimensions length for
text-embedding-3-*; rerank entries score two documents. Audio and image entries are listed, not called. A failure
names its likely cause: 404 a missing Foundry deployment, 429 zero or exhausted quota, 401/403 the llm-proxy identity
or key. Exit 0 when every called entry answered (an empty catalog, the ci-ephemeral profile, passes), 1 otherwise.
The key is read from a file and sent only in the Authorization header; no value is printed. python3 stdlib only.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from urllib.parse import urljoin, urlparse

RETRIES = 3


def _origin(url: str) -> tuple[str, str, int | None]:
    parsed = urlparse(url)
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if parsed.port is not None:
        port = parsed.port
    elif scheme == "https":
        port = 443
    elif scheme == "http":
        port = 80
    else:
        port = parsed.port
    return scheme, host, port


def _strip_authorization(req: urllib.request.Request) -> None:
    for attr in ("headers", "unredirected_hdrs"):
        store = getattr(req, attr, None)
        if not store:
            continue
        for key in list(store):
            if key.lower() == "authorization":
                del store[key]


class _StripAuthRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        dest = new_req.full_url or urljoin(req.full_url, newurl)
        if _origin(req.full_url) != _origin(dest):
            _strip_authorization(new_req)
        return new_req


_OPENER = urllib.request.build_opener(_StripAuthRedirectHandler)


def urlopen(req: urllib.request.Request, timeout: float = 30):
    return _OPENER.open(req, timeout=timeout)


SKIP_MODES = {
    "audio_transcription": "needs an audio payload",
    "audio_speech": "needs a voice choice",
    "image_generation": "billed per image",
}


def load_catalog(path: str, yamlio_dir: str | None) -> list[dict]:
    if yamlio_dir:
        sys.path.insert(0, yamlio_dir)
    from fleetlib import yamlio  # noqa: E402  (vendored with the fleet tools)

    doc = yamlio.load_file(path) or {}
    return [
        m
        for m in ((doc.get("proxy_config") or {}).get("model_list") or [])
        if isinstance(m, dict) and m.get("model_name")
    ]


def mode_of(entry: dict) -> str:
    info = entry.get("model_info") or {}
    if info.get("mode"):
        return str(info["mode"])
    return "chat"


def request(
    base: str, key: str, path: str, body: dict, timeout: float
) -> tuple[int | None, dict | None, str]:
    req = urllib.request.Request(
        base.rstrip("/") + path,
        data=json.dumps(body).encode(),
        method="POST",
        headers={"authorization": f"Bearer {key}", "content-type": "application/json"},
    )
    try:
        with urlopen(req, timeout=timeout) as r:
            text = r.read().decode(errors="replace")
            status = r.status
    except urllib.error.HTTPError as e:
        text, status = e.read().decode(errors="replace"), e.code
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        return None, None, str(getattr(e, "reason", e))
    try:
        return status, json.loads(text), text
    except json.JSONDecodeError:
        return status, None, text


def cause(status: int | None, text: str) -> str:
    t = (text or "").lower()
    if status is None:
        return f"proxy unreachable ({text[:120]})"
    if status == 404 or "deploymentnotfound" in t or "does not exist" in t:
        return (
            "deployment missing in Foundry: apply terraform -target=module.foundry, or point the role at an existing "
            "deployment (foundry_role_overrides)"
        )
    if status == 429 or "quota" in t or "ratelimit" in t or "rate limit" in t:
        return (
            "quota zero or exhausted for this model in the data zone: request it (docs/runbooks/azure-foundation.md, "
            "Models on Azure)"
        )
    if status in (401, 403) or "permissiondenied" in t or "authenticationerror" in t:
        return (
            "not authorised: llm-proxy workload identity (pod label, federated credential, Cognitive Services role) "
            "or the Foundry key"
        )
    return f"HTTP {status}"


def detail(body: dict | None, text: str) -> str:
    err = body.get("error") if isinstance(body, dict) else None
    msg = (
        (err.get("message") or err.get("type"))
        if isinstance(err, dict)
        else err or text
    )
    return " ".join(str(msg or "").split())[:200]


def probe(
    base: str, key: str, entry: dict, dims: int, timeout: float, sleep: float
) -> tuple[str, str]:
    name, mode = entry["model_name"], mode_of(entry)
    if mode in SKIP_MODES:
        return "skip", SKIP_MODES[mode]
    upstream = str((entry.get("litellm_params") or {}).get("model") or "")
    if mode == "embedding":
        path, body = "/v1/embeddings", {"model": name, "input": ["axle model probe"]}
        if (
            "text-embedding-3" in upstream
            or "text-embedding-3" in name
            or (entry.get("model_info") or {}).get("bw_role") == "embed"
        ):
            body["dimensions"] = dims
    elif mode == "rerank":
        path, body = (
            "/v1/rerank",
            {
                "model": name,
                "query": "Which text is about invoices?",
                "top_n": 2,
                "documents": [
                    "An invoice lists what a customer owes.",
                    "Bananas are yellow.",
                ],
            },
        )
    else:
        path, body = (
            "/v1/chat/completions",
            {
                "model": name,
                "max_tokens": 64,
                "stream": False,
                "messages": [{"role": "user", "content": "Reply with the word pong."}],
            },
        )
    status, data, text = None, None, ""
    for attempt in range(RETRIES):
        status, data, text = request(base, key, path, body, timeout)
        if status == 200 or (
            status is not None and status not in (408, 429) and status < 500
        ):
            break
        if attempt < RETRIES - 1:
            time.sleep(sleep * (attempt + 1))
    if status != 200 or not isinstance(data, dict) or data.get("error"):
        return "fail", f"{cause(status, text)}: {detail(data, text)}".rstrip(": ")
    if mode == "embedding":
        vec = ((data.get("data") or [{}])[0] or {}).get("embedding")
        if not isinstance(vec, list) or not vec:
            return "fail", "HTTP 200 without an embedding"
        if "dimensions" in body and len(vec) != dims:
            return (
                "fail",
                f"{len(vec)} dimensions, rag-api needs {dims} (embedding.sendDimensions)",
            )
        return "ok", f"{len(vec)} dimensions"
    if mode == "rerank":
        res = data.get("results")
        return (
            ("ok", f"{len(res)} scores")
            if isinstance(res, list) and res
            else ("fail", "HTTP 200 without results")
        )
    choices = data.get("choices")
    if not isinstance(choices, list):
        return "fail", "HTTP 200 without choices"
    served = data.get("model") or ""
    return "ok", f"answered{f' by {served}' if served and served != name else ''}"


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--base", required=True)
    ap.add_argument("--key-file", required=True)
    ap.add_argument("--catalog", required=True)
    ap.add_argument("--yamlio")
    ap.add_argument("--report")
    ap.add_argument("--dimensions", type=int, default=1536)
    ap.add_argument("--timeout", type=float, default=60)
    a = ap.parse_args(argv)
    with open(a.key_file, encoding="utf-8") as f:
        key = f.read().strip()
    entries = load_catalog(a.catalog, a.yamlio)
    sleep = float(os.environ.get("LLM_PROBE_RETRY_SECONDS", "5"))
    rows, failed = [], 0
    for e in entries:
        status, why = probe(a.base, key, e, a.dimensions, a.timeout, sleep)
        failed += status == "fail"
        dep = (e.get("model_info") or {}).get("bw_deployment") or str(
            (e.get("litellm_params") or {}).get("model") or ""
        )
        rows.append(
            (
                e["model_name"],
                mode_of(e),
                dep,
                status.upper() if status == "fail" else status,
                why.replace(key, "***") if key else why,
            )
        )
    lines = ["| model | mode | deployment | result | detail |", "|---|---|---|---|---|"]
    lines += [
        f"| {n} | {m} | {d} | {s} | {w.replace('|', '/')} |" for n, m, d, s, w in rows
    ]
    called = sum(1 for r in rows if r[3] != "skip")
    head = (
        f"{called - failed}/{called} catalog entries answered through LiteLLM"
        if entries
        else "the catalog is empty (ci-ephemeral profile): nothing to probe"
    )
    report = head + "\n\n" + "\n".join(lines) + "\n" if entries else head + "\n"
    if a.report:
        with open(a.report, "w", encoding="utf-8") as f:
            f.write(report)
    sys.stdout.write(report)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
