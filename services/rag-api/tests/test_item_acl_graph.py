"""Graph item-permission source. The transport is in-process; no customer content and no live directory."""

import json

from app import config, item_acl
from app.item_acl import DecisionCache, ItemKey
from app.item_acl_graph import GraphItemSource, approved_proxy, site_matches

ENTRA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
OTHER_ENTRA = "99999999-9999-4999-8999-999999999999"
CLIENT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
SECRET = "synthetic-client-secret"
ACTOR = "00000000-0000-0000-0000-0000000000a1"
OTHER = "11111111-1111-4111-8111-111111111111"
GROUP = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
SITE = "library.example.test,cccccccc-cccc-4ccc-8ccc-cccccccccccc,eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
OTHER_SITE = "library.example.test,ffffffff-ffff-4fff-8fff-ffffffffffff,eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
DRIVE = "b!drive"
ITEM = "item-1"
TENANT = "example"
NOW = 1_700_000_000.0
KEY = ItemKey(TENANT, SITE, DRIVE, ITEM)


def _item(
    site=SITE,
    drive=DRIVE,
    item=ITEM,
    tenant=ENTRA,
    collection="cccccccc-cccc-4ccc-8ccc-cccccccccccc",
):
    return {
        "id": item,
        "parentReference": {"driveId": drive, "siteId": site},
        "sharepointIds": {"siteId": collection, "tenantId": tenant},
    }


def _user(actor, role="read"):
    return {"id": "perm-user", "roles": [role], "grantedToV2": {"user": {"id": actor}}}


def _group(group):
    return {
        "id": "perm-group",
        "roles": ["write"],
        "grantedToV2": {"group": {"id": group}},
    }


class FakeGraph:
    def __init__(self):
        self.token_status = 200
        self.item_status = 200
        self.item = _item()
        self.perm_status = 200
        self.permissions = [_user(ACTOR)]
        self.next_link = None
        self.next_permissions = []
        self.member_status = 200
        self.members = []
        self.calls = []
        self.bodies = []
        self.fail = None
        self._perm_pages = 0

    def __call__(self, method, url, headers, body):
        self.calls.append((method, url))
        self.bodies.append(body.decode() if isinstance(body, bytes) else body)
        if self.fail == "raise":
            raise TimeoutError("timed out")
        if "/oauth2/v2.0/token" in url:
            return self.token_status, json.dumps(
                {"access_token": "synthetic-graph-token", "expires_in": 3600}
            ).encode()
        if "/permissions" in url:
            self._perm_pages += 1
            perms = self.permissions if self._perm_pages == 1 else self.next_permissions
            payload = {"value": perms}
            if self._perm_pages == 1 and self.next_link:
                payload["@odata.nextLink"] = self.next_link
            return self.perm_status, json.dumps(payload).encode()
        if "checkMemberGroups" in url:
            return self.member_status, json.dumps({"value": self.members}).encode()
        if "/items/" in url:
            return self.item_status, json.dumps(self.item).encode()
        return 500, b""


def _source(fake, ttl=60, now=None, **kwargs):
    return GraphItemSource(
        tenant_id=kwargs.get("tenant_id", ENTRA),
        client_id=kwargs.get("client_id", CLIENT),
        client_secret=kwargs.get("client_secret", SECRET),
        ttl_s=ttl,
        transport=fake,
        now=now or (lambda: NOW),
        proxy_url=kwargs.get("proxy_url", ""),
        graph_base=kwargs.get("graph_base", "https://graph.microsoft.com/v1.0"),
        login_base=kwargs.get("login_base", "https://login.microsoftonline.com"),
    )


def _row(item=ITEM, title="Visible", content="visible body"):
    acl = {
        "visibility": "restricted",
        "source": "sharepoint",
        "site_id": SITE,
        "drive_id": DRIVE,
    }
    return {
        "title": title,
        "url": "https://library.example.test/" + item,
        "chunk_content": content,
        "source": f"sharepoint://{DRIVE}/{item}",
        "metadata": {
            "collection": "sharepoint",
            "item_id": item,
            "site_id": SITE,
            "drive_id": DRIVE,
        },
        "document_acl": acl,
        "acl": acl,
    }


def _urls(fake):
    return [url for _method, url in fake.calls]


def test_direct_user_grant_allows_and_the_secret_stays_out_of_graph_urls():
    fake = FakeGraph()
    evidence = _source(fake).check(ACTOR, KEY)
    assert evidence.status == "allow"
    assert (
        evidence.tenant == TENANT
        and evidence.site_id == SITE
        and evidence.drive_id == DRIVE
        and evidence.item_id == ITEM
    )
    assert evidence.expires_at == NOW + 60
    assert item_acl.allow_row(
        _row(),
        actor=ACTOR,
        tenant=TENANT,
        source=_source(FakeGraph()),
        cache=None,
        now=NOW,
    )
    assert SECRET in fake.bodies[0]
    assert all(
        SECRET not in url and "synthetic-graph-token" not in url for url in _urls(fake)
    )
    assert all(
        url.startswith("https://login.microsoftonline.com/")
        or url.startswith("https://graph.microsoft.com/")
        for url in _urls(fake)
    )
    assert not any(
        "purpose=index" in url or "x-rag-purpose" in url for url in _urls(fake)
    )


def test_another_users_grant_is_an_explicit_deny_and_is_cached():
    fake = FakeGraph()
    fake.permissions = [_user(OTHER)]
    src = _source(fake)
    cache = DecisionCache(60)
    assert not item_acl.allow_row(
        _row(title="Secret", content="hidden salary"),
        actor=ACTOR,
        tenant=TENANT,
        source=src,
        cache=cache,
        now=NOW,
    )
    calls = len(fake.calls)
    assert item_acl.lookup(ACTOR, KEY, src, cache, NOW + 1) == "deny"
    assert len(fake.calls) == calls


def test_revoked_grant_is_denied_after_the_cache_expires():
    fake = FakeGraph()
    clock = {"t": NOW}
    src = _source(fake, ttl=10, now=lambda: clock["t"])
    cache = DecisionCache(10)
    row = _row()
    assert item_acl.allow_row(
        row, actor=ACTOR, tenant=TENANT, source=src, cache=cache, now=clock["t"]
    )
    cached = len(fake.calls)
    clock["t"] = NOW + 9
    assert item_acl.allow_row(
        row, actor=ACTOR, tenant=TENANT, source=src, cache=cache, now=clock["t"]
    )
    assert len(fake.calls) == cached
    fake.permissions = [_user(OTHER)]
    clock["t"] = NOW + 10
    assert not item_acl.allow_row(
        row, actor=ACTOR, tenant=TENANT, source=src, cache=cache, now=clock["t"]
    )
    assert len(fake.calls) > cached
    listed = item_acl.filter_listed(
        [row],
        lambda candidate: item_acl.allow_row(
            candidate,
            actor=ACTOR,
            tenant=TENANT,
            source=src,
            cache=cache,
            now=clock["t"],
        ),
    )
    assert listed == []


def test_group_lookup_forbidden_fails_closed():
    fake = FakeGraph()
    fake.permissions = [_group(GROUP)]
    fake.member_status = 403
    assert _source(fake).check(ACTOR, KEY).status == "unavailable"
    assert not item_acl.allow_row(
        _row(content="hidden"),
        actor=ACTOR,
        tenant=TENANT,
        source=_source(fake),
        cache=None,
        now=NOW,
    )


def test_unavailable_graph_fails_closed_and_is_not_cached():
    fake = FakeGraph()
    fake.perm_status = 503
    src = _source(fake)
    cache = DecisionCache(60)
    assert item_acl.lookup(ACTOR, KEY, src, cache, NOW) == "deny"
    assert item_acl.lookup(ACTOR, KEY, src, cache, NOW + 1) == "deny"
    assert len([url for url in _urls(fake) if url.endswith("/permissions")]) == 2
    down = FakeGraph()
    down.fail = "raise"
    assert _source(down).check(ACTOR, KEY).status == "unavailable"
    assert not item_acl.allow_row(
        _row(content="hidden"),
        actor=ACTOR,
        tenant=TENANT,
        source=_source(down),
        cache=None,
        now=NOW,
    )


def test_tenant_and_site_mismatch_deny():
    wrong_tenant = FakeGraph()
    wrong_tenant.item = _item(tenant=OTHER_ENTRA)
    assert _source(wrong_tenant).check(ACTOR, KEY).status == "mismatch"
    wrong_site = FakeGraph()
    wrong_site.item = _item(
        site=OTHER_SITE, collection="ffffffff-ffff-4fff-8fff-ffffffffffff"
    )
    assert _source(wrong_site).check(ACTOR, KEY).status == "mismatch"
    wrong_drive = FakeGraph()
    wrong_drive.item = _item(drive="b!other")
    assert _source(wrong_drive).check(ACTOR, KEY).status == "mismatch"
    assert not item_acl.allow_row(
        _row(title="Secret", content="hidden"),
        actor=ACTOR,
        tenant=TENANT,
        source=_source(wrong_site),
        cache=None,
        now=NOW,
    )


def test_classic_site_group_is_ambiguous_and_not_cached():
    fake = FakeGraph()
    fake.permissions = [
        {
            "id": "perm-site",
            "roles": ["read"],
            "grantedToV2": {
                "siteGroup": {
                    "id": "3",
                    "displayName": "Members",
                    "loginName": "Members",
                }
            },
        }
    ]
    src = _source(fake)
    cache = DecisionCache(60)
    assert item_acl.lookup(ACTOR, KEY, src, cache, NOW) == "deny"
    assert src.check(ACTOR, KEY).status == "ambiguous"
    seen = len([url for url in _urls(fake) if url.endswith("/permissions")])
    assert item_acl.lookup(ACTOR, KEY, src, cache, NOW + 1) == "deny"
    assert len([url for url in _urls(fake) if "checkMemberGroups" in url]) == 0
    assert len([url for url in _urls(fake) if url.endswith("/permissions")]) == seen + 1


def test_entra_group_membership_allows_including_a_site_group_claim():
    fake = FakeGraph()
    fake.permissions = [_group(GROUP)]
    fake.members = [GROUP.upper()]
    assert _source(fake).check(ACTOR, KEY).status == "allow"
    claimed = FakeGraph()
    claimed.permissions = [
        {
            "id": "perm-m365",
            "roles": ["owner"],
            "grantedToV2": {
                "siteGroup": {
                    "displayName": "Members",
                    "loginName": f"c:0o.c|federateddirectoryclaimprovider|{GROUP}",
                }
            },
        }
    ]
    claimed.members = [GROUP]
    assert _source(claimed).check(ACTOR, KEY).status == "allow"
    outsider = FakeGraph()
    outsider.permissions = [_group(GROUP)]
    outsider.members = []
    assert _source(outsider).check(ACTOR, KEY).status == "deny"


def test_sharing_link_application_grant_and_empty_collection_do_not_allow():
    link = FakeGraph()
    link.permissions = [
        {
            "id": "perm-link",
            "roles": ["read"],
            "link": {"scope": "organization", "type": "view"},
        }
    ]
    assert _source(link).check(ACTOR, KEY).status == "ambiguous"
    app = FakeGraph()
    app.permissions = [
        {
            "id": "perm-app",
            "roles": ["read"],
            "grantedToV2": {"application": {"id": CLIENT}},
        }
    ]
    assert _source(app).check(ACTOR, KEY).status == "deny"
    empty = FakeGraph()
    empty.permissions = []
    assert _source(empty).check(ACTOR, KEY).status == "ambiguous"


def test_off_host_permission_page_is_not_requested():
    fake = FakeGraph()
    fake.next_link = "https://evil.example/drives/b!drive/items/item-1/permissions"
    assert _source(fake).check(ACTOR, KEY).status == "allow"
    assert all("evil.example" not in url for url in _urls(fake))
    incomplete = FakeGraph()
    incomplete.permissions = [_user(OTHER)]
    incomplete.next_link = "https://evil.example/next"
    assert _source(incomplete).check(ACTOR, KEY).status == "ambiguous"
    assert all("evil.example" not in url for url in _urls(incomplete))


def test_missing_credential_bad_proxy_and_bad_graph_host_do_not_call_out():
    fake = FakeGraph()
    assert _source(fake, client_secret="").check(ACTOR, KEY).status == "unavailable"
    assert (
        _source(fake, proxy_url="http://evil.example:3128").check(ACTOR, KEY).status
        == "unavailable"
    )
    assert (
        _source(fake, graph_base="https://evil.example/v1.0").check(ACTOR, KEY).status
        == "unavailable"
    )
    assert fake.calls == []
    assert (
        approved_proxy("http://egress-proxy.spoke-example.svc.cluster.local:3128")
        == "http://egress-proxy.spoke-example.svc.cluster.local:3128"
    )
    assert (
        approved_proxy("http://user:secret@egress-proxy.spoke-example.svc:3128") is None
    )
    assert site_matches(SITE, "cccccccc-cccc-4ccc-8ccc-cccccccccccc")
    assert not site_matches(SITE, OTHER_SITE)


def test_a_transport_error_cannot_carry_the_secret_out():
    class Boom:
        def __call__(self, method, url, headers, body):
            raise RuntimeError(SECRET)

    evidence = _source(Boom()).check(ACTOR, KEY)
    assert evidence.status == "unavailable"
    assert SECRET not in str(evidence)


def test_rotating_the_graph_secret_rebuilds_the_checker_without_printing_it(
    monkeypatch,
):
    monkeypatch.setattr(config, "ITEM_ACL_SOURCE", "graph")
    monkeypatch.setattr(config, "ITEM_ACL_GRAPH_TENANT_ID", ENTRA)
    monkeypatch.setattr(config, "ITEM_ACL_GRAPH_CLIENT_ID", CLIENT)
    monkeypatch.setattr(config, "ITEM_ACL_GRAPH_CLIENT_SECRET", SECRET)
    item_acl.clear_process_cache()
    first = item_acl.process_source()
    again = item_acl.process_source()
    assert again is first
    assert SECRET not in repr(first)
    monkeypatch.setattr(
        config, "ITEM_ACL_GRAPH_CLIENT_SECRET", "synthetic-client-secret-rotated"
    )
    rebuilt = item_acl.process_source()
    assert rebuilt is not first
    assert "synthetic-client-secret" not in repr(rebuilt)
    item_acl.clear_process_cache()


def test_default_source_stays_unavailable_until_graph_is_selected(monkeypatch):
    monkeypatch.setattr(config, "ITEM_ACL_ENFORCE", True)
    monkeypatch.setattr(config, "ITEM_ACL_SOURCE", "unavailable")
    monkeypatch.setattr(config, "TENANT_SLUG", TENANT)
    item_acl.clear_process_cache()
    assert item_acl.maintenance_item_keep() is None
    assert not item_acl.keep_for({"x-axle-actor": ACTOR, "x-rag-purpose": "index"})(
        _row(title="Nope", content="hidden")
    )
    monkeypatch.setattr(config, "ITEM_ACL_SOURCE", "graph")
    monkeypatch.setattr(config, "ITEM_ACL_GRAPH_TENANT_ID", "")
    monkeypatch.setattr(config, "ITEM_ACL_GRAPH_CLIENT_SECRET", "")
    item_acl.clear_process_cache()
    keep = item_acl.keep_for({"x-axle-actor": ACTOR})
    assert keep is not None and not keep(_row(title="Nope", content="hidden"))
    monkeypatch.setattr(config, "ITEM_ACL_ENFORCE", False)
    assert item_acl.keep_for({"x-axle-actor": ACTOR}) is None
