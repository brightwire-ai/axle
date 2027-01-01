"""Shared urllib helpers for axle-assistant HTTP clients.

Authenticated requests strip Authorization on redirect, cap the body read,
and keep the MCP URL off an ambient proxy.
"""

from __future__ import annotations

import urllib.parse
import urllib.request

MAX_HTTP_BODY = 8 * 1024 * 1024
LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


class NoAuthRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Follow redirects without forwarding the Authorization bearer header."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new is None:
            return None
        for store_name in ("headers", "unredirected_hdrs"):
            store = getattr(new, store_name, None)
            if not isinstance(store, dict):
                continue
            for key in list(store):
                if key.lower() == "authorization":
                    del store[key]
        return new


def build_opener():
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        NoAuthRedirectHandler,
    )


def read_capped(fp, limit: int = MAX_HTTP_BODY) -> bytes:
    raw = fp.read(limit + 1)
    if raw is None:
        raw = b""
    if len(raw) > limit:
        raise ValueError("response body exceeds size limit")
    return raw


def require_https_or_loopback(url: str, *, what: str = "URL") -> str:
    raw = (url or "").strip().rstrip("/")
    parsed = urllib.parse.urlparse(raw)
    host = (parsed.hostname or "").lower()
    if parsed.username or parsed.password:
        raise ValueError(f"{what} must not include credentials")
    if parsed.scheme == "https" and parsed.netloc:
        return raw
    if parsed.scheme == "http" and host in LOOPBACK_HOSTS and parsed.netloc:
        return raw
    raise ValueError(f"{what} must be https:// (or http:// on localhost/loopback)")
