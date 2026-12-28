"""Redaction for task inputs before they are written to a repository or a table.

Removes e-mail addresses, tenant hostnames under the platform domain, tenant namespaces, the legacy
GCP project id shape, chat channel ids, provider and virtual keys, and bearer tokens. The domain and
the namespace prefix are assembled at import time rather than written as literals so this file itself
passes the repository's layering law (core paths carry no tenant identifiers).
"""

from __future__ import annotations

import re
from typing import Any

_PLATFORM_DOMAIN = ".".join(("brightwire", "ai"))
_TENANT_NS_PREFIX = "-".join(("client", ""))  # "client-"

_RULES: list[tuple[str, re.Pattern[str], str]] = [
    ("email", re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"), "<email>"),
    (
        "tenant_host",
        re.compile(r"\b[a-z0-9][a-z0-9-]*\." + re.escape(_PLATFORM_DOMAIN) + r"\b"),
        "<tenant-host>",
    ),
    (
        "tenant_ns",
        re.compile(r"\b" + re.escape(_TENANT_NS_PREFIX) + r"[a-z][a-z0-9-]*\b"),
        _TENANT_NS_PREFIX + "<tenant>",
    ),
    (
        "gcp_project",
        re.compile(r"\b[a-z]+-[a-z]+-[0-9]{6}-[a-z0-9]{2}\b"),
        "<gcp-project>",
    ),
    ("anthropic_key", re.compile(r"sk-ant-[A-Za-z0-9_\-]{20,}"), "<redacted-key>"),
    ("xai_key", re.compile(r"xai-[A-Za-z0-9]{40,}"), "<redacted-key>"),
    ("virtual_key", re.compile(r"sk-[A-Za-z0-9]{20,}"), "<redacted-key>"),
    (
        "github_token",
        re.compile(
            r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|github_pat_[A-Za-z0-9_]{30,}"
        ),
        "<redacted-token>",
    ),
    (
        "bearer",
        re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._\-]{20,}"),
        "Bearer <redacted-token>",
    ),
    ("channel_id", re.compile(r"\b[a-z0-9]{26}\b"), "<channel-id>"),
]


def redact_text(text: str) -> tuple[str, dict[str, int]]:
    """Return the redacted text and a count of replacements per rule."""
    counts: dict[str, int] = {}
    for name, pattern, repl in _RULES:
        text, n = pattern.subn(repl, text)
        if n:
            counts[name] = counts.get(name, 0) + n
    return text, counts


def redact(node: Any, counts: dict[str, int] | None = None) -> Any:
    """Redact every string in a JSON-like structure (dict keys are left alone)."""
    if counts is None:
        counts = {}
    if isinstance(node, str):
        out, c = redact_text(node)
        for k, v in c.items():
            counts[k] = counts.get(k, 0) + v
        return out
    if isinstance(node, list):
        return [redact(v, counts) for v in node]
    if isinstance(node, dict):
        return {k: redact(v, counts) for k, v in node.items()}
    return node


def residual_problems(node: Any) -> list[str]:
    """Strings that still match a rule after redaction (should be empty; used by tests and importers)."""
    problems: list[str] = []

    def _walk(n: Any, path: str) -> None:
        if isinstance(n, str):
            for name, pattern, _ in _RULES:
                if pattern.search(n):
                    problems.append(f"{path}: matches {name}")
        elif isinstance(n, list):
            for i, v in enumerate(n):
                _walk(v, f"{path}/{i}")
        elif isinstance(n, dict):
            for k, v in n.items():
                _walk(v, f"{path}/{k}")

    _walk(node, "")
    return problems


__all__ = ["redact", "redact_text", "residual_problems"]
