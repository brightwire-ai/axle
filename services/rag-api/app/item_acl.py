"""Per-item read gate for restricted RAG rows .

Site membership is not an item read. When RAG_ITEM_ACL=enforce, search, list and
fetch drop a restricted row unless an authoritative decision allows that actor
on that tenant, site, drive and item. The decision is fail-closed: a missing
actor, an unavailable or ambiguous permission service, a revoked or expired
grant, or a tenant/site/drive/item mismatch yields deny.

The actor is the trusted X-Axle-Actor header only. rag-mcp copies it from the
gateway's channel attribution and forwards nothing else the model can set. A
request body, tool argument, or X-Rag-Purpose header cannot grant an allow.
Indexing and the nightly eval do not use this gate (maintenance_item_keep).

RAG_ITEM_ACL_SOURCE selects the checker. unavailable (the default) is
UnavailableSource, so enforce keeps hiding restricted rows. graph is the
Microsoft Graph source in app/item_acl_graph.py. It is a separate application
credential from the indexing crawl, and it is not used until an operator sets
the source and supplies that credential.
"""

from __future__ import annotations

import json
import re
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from . import config

_ACTOR_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
)
_SHAREPOINT = "sharepoint://"


class IdentityError(Exception):
    """The row does not name one consistent tenant, site, drive and item."""


@dataclass(frozen=True)
class ItemKey:
    tenant: str
    site_id: str
    drive_id: str
    item_id: str


@dataclass(frozen=True)
class Evidence:
    """What the permission service claims. status is allow, deny, revoked, unavailable, ambiguous, or mismatch."""

    status: str
    tenant: str = ""
    site_id: str = ""
    drive_id: str = ""
    item_id: str = ""
    expires_at: float | None = None


class UnavailableSource:
    """No permission service is wired. Every check fails closed."""

    def check(self, actor: str, key: ItemKey) -> Evidence:
        return Evidence(status="unavailable")


class DecisionCache:
    """Short-lived allow/deny answers. Unavailable and ambiguous results are not stored.

    An allow lives until the earlier of the cache TTL and the evidence expiry. At that
    instant the entry is gone, so a grant cannot outlive the permission service.
    """

    def __init__(self, ttl_s: float = 60):
        self.ttl_s = float(ttl_s)
        self._lock = threading.Lock()
        self._rows: dict[tuple, tuple[float, str]] = {}

    def get(self, actor: str, key: ItemKey, now: float) -> str | None:
        cache_key = (actor, key.tenant, key.site_id, key.drive_id, key.item_id)
        with self._lock:
            hit = self._rows.get(cache_key)
            if hit is None:
                return None
            expires, result = hit
            if expires <= now:
                self._rows.pop(cache_key, None)
                return None
            return result

    def put(
        self,
        actor: str,
        key: ItemKey,
        result: str,
        now: float,
        *,
        until: float | None = None,
    ) -> None:
        """Store a decision. `until` is an absolute expiry from the permission evidence."""
        expires = now + self.ttl_s
        if until is not None:
            expires = min(expires, float(until))
        if expires <= now:
            return
        cache_key = (actor, key.tenant, key.site_id, key.drive_id, key.item_id)
        with self._lock:
            self._rows[cache_key] = (expires, result)

    def revoke(self, *, actor: str | None = None, item_id: str | None = None) -> int:
        """Drop cached answers. No actor and no item clears the cache."""
        with self._lock:
            drop = [
                k
                for k in self._rows
                if (actor is None or k[0] == actor)
                and (item_id is None or k[4] == item_id)
            ]
            for k in drop:
                self._rows.pop(k, None)
            return len(drop)


class _HeldSource:
    """The process checker and the config identity it was built from.

    The identity includes the client secret so a rotation builds a new client.
    This object does not print that identity.
    """

    __slots__ = ("_key", "source")

    def __init__(self, key, source):
        self._key = key
        self.source = source

    def matches(self, key) -> bool:
        return self._key == key

    def __repr__(self) -> str:
        return "_HeldSource()"


_process_cache: DecisionCache | None = None
_process_held: _HeldSource | None = None
_process_lock = threading.Lock()


def process_cache() -> DecisionCache:
    global _process_cache
    with _process_lock:
        if _process_cache is None or _process_cache.ttl_s != config.ITEM_ACL_TTL_S:
            _process_cache = DecisionCache(config.ITEM_ACL_TTL_S)
        return _process_cache


def clear_process_cache() -> None:
    global _process_cache, _process_held
    with _process_lock:
        _process_cache = None
        _process_held = None


def process_source():
    """The checker for this process. The default is UnavailableSource until the graph source is selected."""
    global _process_held
    source_name = getattr(config, "ITEM_ACL_SOURCE", "unavailable")
    key = (
        source_name,
        getattr(config, "ITEM_ACL_GRAPH_TENANT_ID", ""),
        getattr(config, "ITEM_ACL_GRAPH_CLIENT_ID", ""),
        getattr(config, "ITEM_ACL_GRAPH_CLIENT_SECRET", ""),
        getattr(config, "ITEM_ACL_GRAPH_TIMEOUT_S", 5.0),
        getattr(config, "ITEM_ACL_GRAPH_BASE", ""),
        getattr(config, "ITEM_ACL_GRAPH_LOGIN_BASE", ""),
        getattr(config, "ITEM_ACL_GRAPH_PROXY", ""),
        getattr(config, "ITEM_ACL_TTL_S", 60.0),
    )
    with _process_lock:
        held = _process_held
        if held is None or not held.matches(key):
            _process_held = _HeldSource(key, _build_source(source_name))
        return _process_held.source


def _build_source(source_name: str):
    if source_name != "graph":
        return UnavailableSource()
    from .item_acl_graph import GraphItemSource

    return GraphItemSource(
        tenant_id=config.ITEM_ACL_GRAPH_TENANT_ID,
        client_id=config.ITEM_ACL_GRAPH_CLIENT_ID,
        client_secret=config.ITEM_ACL_GRAPH_CLIENT_SECRET,
        timeout_s=config.ITEM_ACL_GRAPH_TIMEOUT_S,
        ttl_s=config.ITEM_ACL_TTL_S,
        graph_base=config.ITEM_ACL_GRAPH_BASE,
        login_base=config.ITEM_ACL_GRAPH_LOGIN_BASE,
        proxy_url=config.ITEM_ACL_GRAPH_PROXY,
    )


def trusted_actor(raw: Any) -> str | None:
    """An Entra object id. Anything else, including a purpose or a persona name, is no actor."""
    if not isinstance(raw, str):
        return None
    actor = raw.strip().lower()
    return actor if _ACTOR_RE.match(actor) else None


def actor_from_request(headers, body=None) -> str | None:
    """Signed-in person from X-Axle-Actor only. body is never read."""
    del body
    raw = None
    for key, value in (headers or {}).items():
        if str(key).lower() == "x-axle-actor":
            raw = value
            break
    if isinstance(raw, (list, tuple)):
        raw = raw[0] if len(raw) == 1 else None
    return trusted_actor(raw)


def maintenance_item_keep():
    """Indexing and eval measure the corpus. They are not a user tool request and take no actor from the caller."""
    return None


def _as_dict(value: Any) -> dict:
    if value is None:
        return {}
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except json.JSONDecodeError as e:
            raise IdentityError("unreadable json") from e
        if not isinstance(parsed, dict):
            raise IdentityError("json is not an object")
        return parsed
    if isinstance(value, dict):
        return value
    raise IdentityError("metadata is not an object")


def parse_sharepoint_source(source: str) -> tuple[str, str] | None:
    text = (source or "").strip()
    if not text.lower().startswith(_SHAREPOINT):
        return None
    rest = text[len(_SHAREPOINT) :]
    drive, sep, item = rest.rpartition("/")
    if not sep or not drive.strip() or not item.strip():
        return None
    return drive.strip(), item.strip()


def _norm_id(value: Any) -> str:
    return str(value or "").strip()


def _norm_site(value: Any) -> str:
    return _norm_id(value).lower()


def item_key(row: dict, tenant: str) -> ItemKey | None:
    """None when the row is not restricted. IdentityError when a restricted row is incomplete or inconsistent."""
    acl = (
        _as_dict(row.get("document_acl"))
        if "document_acl" in row
        else _as_dict(row.get("acl"))
    )
    meta = (
        _as_dict(row.get("document_metadata"))
        if "document_metadata" in row
        else _as_dict(row.get("metadata"))
    )
    if str(acl.get("visibility") or "tenant").strip().lower() != "restricted":
        return None
    tenant_id = _norm_site(tenant)
    acl_site = _norm_site(acl.get("site_id"))
    meta_site = _norm_site(meta.get("site_id"))
    if acl_site and meta_site and acl_site != meta_site:
        raise IdentityError("site mismatch")
    acl_drive = _norm_id(acl.get("drive_id"))
    meta_drive = _norm_id(meta.get("drive_id"))
    if acl_drive and meta_drive and acl_drive != meta_drive:
        raise IdentityError("drive mismatch")
    item = _norm_id(meta.get("item_id"))
    drive = acl_drive or meta_drive
    parsed = parse_sharepoint_source(str(row.get("source") or ""))
    if parsed:
        src_drive, src_item = parsed
        if drive and src_drive != drive:
            raise IdentityError("source drive mismatch")
        if item and src_item != item:
            raise IdentityError("source item mismatch")
        drive = drive or src_drive
        item = item or src_item
    if not tenant_id or not (acl_site or meta_site) or not drive or not item:
        raise IdentityError("incomplete item identity")
    return ItemKey(tenant_id, acl_site or meta_site, drive, item)


def decide(
    actor: str | None, key: ItemKey | None, evidence: Evidence, now: float
) -> str:
    """Return allow or deny. Never raises."""
    if (
        trusted_actor(actor or "") is None
        or key is None
        or not isinstance(evidence, Evidence)
    ):
        return "deny"
    status = str(evidence.status or "").strip().lower()
    if status in ("unavailable", "ambiguous", "revoked", "mismatch") or status not in (
        "allow",
        "deny",
    ):
        return "deny"
    claimed = (
        _norm_site(evidence.tenant),
        _norm_site(evidence.site_id),
        _norm_id(evidence.drive_id),
        _norm_id(evidence.item_id),
    )
    actual = (key.tenant, key.site_id, key.drive_id, key.item_id)
    if claimed != actual:
        return "deny"
    if status == "deny":
        return "deny"
    if evidence.expires_at is not None and float(evidence.expires_at) <= now:
        return "deny"
    return "allow"


def lookup(
    actor: str | None, key: ItemKey, source, cache: DecisionCache | None, now: float
) -> str:
    actor_id = trusted_actor(actor or "")
    if actor_id is None:
        return "deny"
    if cache is not None:
        hit = cache.get(actor_id, key, now)
        if hit is not None:
            return hit
    try:
        evidence = source.check(actor_id, key)
    except Exception:  # noqa: BLE001 - a broken permission service is a deny, not a leak
        evidence = Evidence(status="unavailable")
    if not isinstance(evidence, Evidence):
        evidence = Evidence(status="unavailable")
    result = decide(actor_id, key, evidence, now)
    status = str(evidence.status or "").strip().lower()
    cacheable = status == "deny" or (status == "allow" and result == "allow")
    if cache is not None and cacheable:
        # Allow expires with the grant when that is sooner than the cache TTL.
        until = (
            float(evidence.expires_at)
            if result == "allow" and evidence.expires_at is not None
            else None
        )
        cache.put(actor_id, key, result, now, until=until)
    return result


def allow_row(
    row: dict,
    *,
    actor: str | None,
    tenant: str,
    source,
    cache: DecisionCache | None,
    now: float | None = None,
) -> bool:
    now = time.time() if now is None else now
    try:
        key = item_key(row, tenant)
    except IdentityError:
        return False
    if key is None:
        return True
    return lookup(actor, key, source, cache, now) == "allow"


def safe_allow(keep: Callable[[dict], bool], row: dict) -> bool:
    try:
        return bool(keep(row))
    except Exception:  # noqa: BLE001 - a broken gate denies the row
        return False


def filter_listed(docs, keep: Callable[[dict], bool] | None):
    """List rows the caller may see, without the acl column used to decide."""
    visible = []
    for raw in docs:
        row = dict(raw)
        if keep is not None and not safe_allow(keep, row):
            continue
        row.pop("acl", None)
        row.pop("document_acl", None)
        visible.append(row)
    return visible


def keep_for(
    headers,
    *,
    source=None,
    cache: DecisionCache | None = None,
    now: float | None = None,
):
    """A row predicate for user search/list/fetch, or None when the flag is off."""
    if not config.ITEM_ACL_ENFORCE:
        return None
    actor = actor_from_request(headers)
    src = process_source() if source is None else source
    decision_cache = process_cache() if cache is None else cache
    tenant = config.TENANT_SLUG

    def keep(
        row, actor=actor, tenant=tenant, src=src, decision_cache=decision_cache, now=now
    ):
        return allow_row(
            row,
            actor=actor,
            tenant=tenant,
            source=src,
            cache=decision_cache,
            now=time.time() if now is None else now,
        )

    return keep
