"""App-only Microsoft Graph source for per-user item reads.

The signed-in person is the Entra object id already on ``X-Axle-Actor``. rag-mcp
copies that header from the gateway, which stamps it from the channel turn.
Search, list and fetch do not accept an actor, an access scope, or an index
purpose from the model. This service has no user assertion, so it cannot call
Graph on behalf of the person.

Calling Graph with a delegated token would let Graph evaluate unique folder and
file ACLs itself. That needs a token this request does not carry, and a new
consent and token pipeline. This source does not add either.

Instead a dedicated application credential, separate from the indexing crawl,
reads the item and its permission collection and decides:

* allow, when a read, write, or owner role is granted to that object id, or to
  an Entra group ``checkMemberGroups`` says the person belongs to
* deny, when every entry was interpreted and none of them grant this person
* ambiguous, when a classic SharePoint site group, a sharing link, an
  email-only grant, or an empty or incomplete collection means the answer is
  not known
* unavailable, when the token, the item read, or the group check cannot be
  completed
* mismatch, when the item's id, drive, site, or Entra tenant is not the key

Graph omits ``inheritedFrom`` on SharePoint library items, and it does not list
members of a classic site group. Those entries stay ambiguous. Ambiguous and
unavailable results are not cached. An allow carries an expiry so the cache
cannot outlive the configured TTL.

Application permissions this credential needs, which this change does not grant:

* ``Files.Read.All`` to read a drive item and ``/permissions``. That is the
  least privilege Graph documents for those calls. ``Sites.Selected`` is the
  spoke baseline, but it is not the permission those APIs list, and a live
  probe that returned item permissions was also consented for
  ``Sites.ReadWrite.All``. A 401 or 403 fail-closes.
* ``GroupMember.Read.All`` for ``checkMemberGroups``. ``Directory.Read.All``
  also works and is wider; do not consent it unless the narrower role is refused.

No delegated scope and no ``Sites.ReadWrite.All``. The indexer keeps using the
SharePoint connector with purpose ``index`` and does not receive this secret.
"""

from __future__ import annotations

import json
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from .item_acl import Evidence, ItemKey

_GUID = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I
)
# SharePoint encodes the backing Microsoft 365 group on a site-group login.
_GROUP_CLAIM = re.compile(
    r"federateddirectoryclaimprovider\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})",
    re.I,
)
_READ_ROLES = frozenset({"read", "write", "owner"})
_GRAPH_HOSTS = frozenset(
    {"graph.microsoft.com", "graph.microsoft.us", "graph.microsoft.de"}
)
_LOGIN_HOSTS = frozenset(
    {
        "login.microsoftonline.com",
        "login.microsoftonline.us",
        "login.microsoftonline.de",
    }
)
_MAX_PAGES = 5
_MAX_GROUPS = 20  # checkMemberGroups accepts at most 20 ids per call
_MAX_GROUP_CALLS = 5
_MAX_BODY = 1_000_000
_TOKEN_SKEW_S = 60


class _Stop(Exception):
    def __init__(self, status: str):
        self.status = status


def approved_graph_base(url: str) -> str | None:
    """https://<approved-graph-host>/v1.0 with no query or userinfo, or None."""
    return _approved_base(
        url, _GRAPH_HOSTS, path_ok=lambda path: path.rstrip("/") == "/v1.0"
    )


def approved_login_base(url: str) -> str | None:
    """https://<approved-login-host> with no path, query, or userinfo, or None."""
    return _approved_base(url, _LOGIN_HOSTS, path_ok=lambda path: path in ("", "/"))


def approved_proxy(url: str) -> str | None:
    """The spoke or platform egress proxy, or None. Empty is allowed (direct)."""
    text = (url or "").strip()
    if not text:
        return ""
    parsed = urllib.parse.urlparse(text)
    host = (parsed.hostname or "").lower()
    if (
        parsed.scheme != "http"
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or parsed.path not in ("", "/")
    ):
        return None
    if not host.startswith("egress-proxy.") or not (
        host.endswith(".svc") or host.endswith(".svc.cluster.local")
    ):
        return None
    if parsed.port is None:
        return None
    return f"http://{host}:{parsed.port}"


def site_matches(indexed: str, returned: str) -> bool:
    """True when Graph's site id is the indexed composite id or one of its GUID segments."""
    expected = (indexed or "").strip().lower()
    got = (returned or "").strip().lower()
    if not expected or not got:
        return False
    if expected == got:
        return True
    return bool(_GUID.match(got) and got in expected.split(","))


def _approved_base(url: str, hosts: frozenset, *, path_ok) -> str | None:
    text = (url or "").strip()
    parsed = urllib.parse.urlparse(text)
    host = (parsed.hostname or "").lower()
    if (
        parsed.scheme != "https"
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        return None
    if host not in hosts or not path_ok(parsed.path or ""):
        return None
    return f"https://{host}{parsed.path.rstrip('/')}"


class UrllibTransport:
    """HTTPS to the approved hosts. A proxy URL is used only for these calls."""

    def __init__(self, timeout_s: float, proxy_url: str = ""):
        self.timeout_s = timeout_s
        handlers = [
            urllib.request.ProxyHandler(
                {"http": proxy_url, "https": proxy_url} if proxy_url else {}
            )
        ]
        self._opener = urllib.request.build_opener(*handlers)

    def __call__(self, method: str, url: str, headers: dict, body: bytes | None):
        req = urllib.request.Request(url, data=body, method=method, headers=headers)
        try:
            with self._opener.open(req, timeout=self.timeout_s) as resp:
                raw = resp.read(_MAX_BODY + 1)
                status = resp.status
        except urllib.error.HTTPError as e:
            raw = e.read(_MAX_BODY + 1)
            status = e.code
        if len(raw) > _MAX_BODY:
            raise _Stop("unavailable")
        return status, raw


class GraphItemSource:
    """One application registration's view of item permissions. The secret is not part of repr."""

    def __init__(
        self,
        *,
        tenant_id: str,
        client_id: str,
        client_secret: str,
        timeout_s: float = 5,
        ttl_s: float = 60,
        graph_base: str = "https://graph.microsoft.com/v1.0",
        login_base: str = "https://login.microsoftonline.com",
        proxy_url: str = "",
        transport=None,
        now=None,
    ):
        self.tenant_id = (tenant_id or "").strip().lower()
        self.client_id = (client_id or "").strip()
        self._client_secret = client_secret or ""
        self.timeout_s = float(timeout_s)
        self.ttl_s = float(ttl_s)
        self.graph_base = approved_graph_base(graph_base)
        self.login_base = approved_login_base(login_base)
        self.proxy_url = approved_proxy(proxy_url)
        self._transport = (
            transport
            if transport is not None
            else UrllibTransport(self.timeout_s, self.proxy_url or "")
        )
        self._now = now or time.time
        self._lock = threading.Lock()
        self._token = ""
        self._token_until = 0.0

    def __repr__(self) -> str:
        return f"GraphItemSource(tenant_id={self.tenant_id!r}, client_id={self.client_id!r})"

    def check(self, actor: str, key: ItemKey) -> Evidence:
        try:
            return self._check(actor, key)
        except _Stop as stop:
            return Evidence(status=stop.status)
        except Exception:
            return Evidence(status="unavailable")

    def _ready(self, actor: str, key: ItemKey) -> None:
        if self.graph_base is None or self.login_base is None or self.proxy_url is None:
            raise _Stop("unavailable")
        if (
            not _GUID.match(self.tenant_id)
            or not _GUID.match(self.client_id)
            or not self._client_secret.strip()
        ):
            raise _Stop("unavailable")
        if (
            not _GUID.match(actor or "")
            or not key.tenant
            or not key.site_id
            or not key.drive_id
            or not key.item_id
        ):
            raise _Stop("unavailable")

    def _check(self, actor: str, key: ItemKey) -> Evidence:
        self._ready(actor, key)
        actor_id = actor.strip().lower()
        try:
            item = self._json("GET", self._item_url(key), missing="deny")
        except _Stop as stop:
            if stop.status == "deny":
                return self._bound(key, "deny")
            raise
        self._bind(key, item)
        permissions, complete = self._permissions(key)
        if not permissions:
            return Evidence(status="ambiguous")
        allow, groups, ambiguous = _interpret(permissions, actor_id)
        if not complete:
            ambiguous = True
        if not allow and groups and groups & self._memberships(actor_id, groups):
            allow = True
        if allow:
            return self._bound(key, "allow", expires_at=float(self._now()) + self.ttl_s)
        if ambiguous:
            return Evidence(status="ambiguous")
        return self._bound(key, "deny")

    def _bound(
        self, key: ItemKey, status: str, expires_at: float | None = None
    ) -> Evidence:
        return Evidence(
            status=status,
            tenant=key.tenant,
            site_id=key.site_id,
            drive_id=key.drive_id,
            item_id=key.item_id,
            expires_at=expires_at,
        )

    def _bind(self, key: ItemKey, item: dict) -> None:
        if str(item.get("id") or "") != key.item_id:
            raise _Stop("mismatch")
        parent = (
            item.get("parentReference")
            if isinstance(item.get("parentReference"), dict)
            else {}
        )
        if str(parent.get("driveId") or "") != key.drive_id:
            raise _Stop("mismatch")
        share = (
            item.get("sharepointIds")
            if isinstance(item.get("sharepointIds"), dict)
            else {}
        )
        sites = [str(parent.get("siteId") or ""), str(share.get("siteId") or "")]
        if not any(site_matches(key.site_id, site) for site in sites if site) or any(
            site and not site_matches(key.site_id, site) for site in sites
        ):
            raise _Stop("mismatch")
        entra = str(share.get("tenantId") or "").strip().lower()
        if entra and entra != self.tenant_id:
            raise _Stop("mismatch")

    def _permissions(self, key: ItemKey):
        url = self._item_path(key) + "/permissions"
        rows = []
        for page in range(_MAX_PAGES):
            if not _permissions_url(url, key, self.graph_base):
                return rows, False
            body = self._json("GET", url)
            value = body.get("value")
            if not isinstance(value, list):
                raise _Stop("unavailable")
            rows.extend(row for row in value if isinstance(row, dict))
            nxt = body.get("@odata.nextLink")
            if not nxt:
                return rows, True
            url = str(nxt)
            if page == _MAX_PAGES - 1:
                return rows, False
        return rows, False

    def _memberships(self, actor: str, groups: set[str]) -> set[str]:
        found = set()
        ids = sorted(groups)
        if len(ids) > _MAX_GROUPS * _MAX_GROUP_CALLS:
            raise _Stop("ambiguous")
        for offset in range(0, len(ids), _MAX_GROUPS):
            batch = ids[offset : offset + _MAX_GROUPS]
            body = self._json(
                "POST",
                f"{self.graph_base}/users/{actor}/checkMemberGroups",
                {"groupIds": batch},
            )
            value = body.get("value")
            if not isinstance(value, list):
                raise _Stop("unavailable")
            found.update(str(item).strip().lower() for item in value)
        return found

    def _item_path(self, key: ItemKey) -> str:
        drive = urllib.parse.quote(key.drive_id, safe="")
        item = urllib.parse.quote(key.item_id, safe="")
        return f"{self.graph_base}/drives/{drive}/items/{item}"

    def _item_url(self, key: ItemKey) -> str:
        return self._item_path(key) + "?$select=id,parentReference,sharepointIds"

    def _json(
        self,
        method: str,
        url: str,
        payload: dict | None = None,
        *,
        missing: str = "unavailable",
    ) -> dict:
        status, raw = self._call(method, url, payload, refresh=True)
        if status == 404:
            raise _Stop(missing)
        if status != 200:
            raise _Stop("unavailable")
        try:
            body = json.loads(raw.decode() or "null")
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise _Stop("unavailable") from exc
        if not isinstance(body, dict):
            raise _Stop("unavailable")
        return body

    def _call(self, method: str, url: str, payload: dict | None, *, refresh: bool):
        token = self._access_token()
        headers = {"Authorization": "Bearer " + token, "Accept": "application/json"}
        body = None
        if payload is not None:
            body = json.dumps(payload).encode()
            headers["Content-Type"] = "application/json"
        status, raw = self._transport(method, url, headers, body)
        if status == 401 and refresh:
            self._drop_token()
            return self._call(method, url, payload, refresh=False)
        return status, raw

    def _access_token(self) -> str:
        now = float(self._now())
        with self._lock:
            if self._token and now < self._token_until:
                return self._token
        status, raw = self._transport(
            "POST",
            f"{self.login_base}/{self.tenant_id}/oauth2/v2.0/token",
            {
                "Content-Type": "application/x-www-form-urlencoded",
                "Accept": "application/json",
            },
            urllib.parse.urlencode(
                {
                    "client_id": self.client_id,
                    "client_secret": self._client_secret,
                    "scope": "https://graph.microsoft.com/.default",
                    "grant_type": "client_credentials",
                }
            ).encode(),
        )
        if status != 200:
            raise _Stop("unavailable")
        try:
            body = json.loads(raw.decode() or "null")
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise _Stop("unavailable") from exc
        token = body.get("access_token") if isinstance(body, dict) else None
        if not isinstance(token, str) or not token or token == self._client_secret:
            raise _Stop("unavailable")
        try:
            expires_in = float(body.get("expires_in", 0))
        except (TypeError, ValueError):
            expires_in = 0
        with self._lock:
            self._token = token
            self._token_until = now + max(0.0, expires_in - _TOKEN_SKEW_S)
        return token

    def _drop_token(self) -> None:
        with self._lock:
            self._token = ""
            self._token_until = 0.0


def _permissions_url(url: str, key: ItemKey, graph_base: str) -> bool:
    parsed = urllib.parse.urlparse(url)
    base = urllib.parse.urlparse(graph_base)
    if (
        parsed.scheme != "https"
        or (parsed.hostname or "").lower() != (base.hostname or "").lower()
    ):
        return False
    parts = [urllib.parse.unquote(part) for part in parsed.path.split("/") if part]
    try:
        at = parts.index("drives")
    except ValueError:
        return False
    return parts[at : at + 5] == [
        "drives",
        key.drive_id,
        "items",
        key.item_id,
        "permissions",
    ]


def _interpret(permissions: list, actor: str):
    allow = False
    ambiguous = False
    groups: set[str] = set()
    for permission in permissions:
        roles = permission.get("roles")
        if not isinstance(roles, list):
            ambiguous = True
            continue
        named = {str(role).strip().lower() for role in roles}
        if not named & _READ_ROLES:
            if not named:
                ambiguous = True
            continue
        identities = _identities(permission)
        if not identities:
            ambiguous = True
            continue
        for kind, ident in identities:
            klass, value = _classify(kind, ident)
            if klass == "user" and value == actor:
                allow = True
            elif klass == "group":
                groups.add(value)
            elif klass == "ambiguous":
                ambiguous = True
    return allow, groups, ambiguous


def _identities(permission: dict):
    found = []

    def add(block):
        if not isinstance(block, dict):
            return
        for key in ("user", "group", "siteUser", "siteGroup", "application"):
            ident = block.get(key)
            if isinstance(ident, dict):
                found.append((key, ident))

    add(permission.get("grantedToV2"))
    add(permission.get("grantedTo"))
    for key in ("grantedToIdentitiesV2", "grantedToIdentities"):
        rows = permission.get(key)
        if isinstance(rows, list):
            for row in rows:
                add(row)
    return found


def _classify(kind: str, ident: dict):
    raw_id = str(ident.get("id") or "").strip()
    login = str(ident.get("loginName") or "")
    if kind == "application":
        return "ignore", ""
    if kind in ("user", "siteUser"):
        if _GUID.match(raw_id):
            return "user", raw_id.lower()
        return "ambiguous", ""
    if kind == "group":
        if _GUID.match(raw_id):
            return "group", raw_id.lower()
        return "ambiguous", ""
    if kind == "siteGroup":
        claim = _GROUP_CLAIM.search(login)
        if claim:
            return "group", claim.group(1).lower()
        if _GUID.match(raw_id):
            return "group", raw_id.lower()
        return "ambiguous", ""
    return "ambiguous", ""
