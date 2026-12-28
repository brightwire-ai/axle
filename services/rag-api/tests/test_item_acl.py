"""Item-read gate: allowed, denied, revoked, and fail-closed fixtures. No live directory."""

import json

from app import config, item_acl, search
from app.item_acl import DecisionCache, Evidence, ItemKey, UnavailableSource
from app.search import Candidate

ACTOR = "00000000-0000-0000-0000-0000000000a1"
OTHER = "11111111-1111-4111-8111-111111111111"
TENANT = "example"
NOW = 1_700_000_000.0
KEY = ItemKey(TENANT, "host,lit,1", "D1", "I1")


class MapSource:
    def __init__(self, rows, fail=None):
        self.rows = rows
        self.fail = fail
        self.calls = 0

    def check(self, actor, key):
        self.calls += 1
        if self.fail:
            if self.fail == "raise":
                raise RuntimeError("permission service down")
            return Evidence(
                status=self.fail,
                tenant=key.tenant,
                site_id=key.site_id,
                drive_id=key.drive_id,
                item_id=key.item_id,
            )
        hit = self.rows.get((actor, key.tenant, key.site_id, key.drive_id, key.item_id))
        if hit is None:
            return Evidence(
                status="deny",
                tenant=key.tenant,
                site_id=key.site_id,
                drive_id=key.drive_id,
                item_id=key.item_id,
            )
        return (
            hit
            if isinstance(hit, Evidence)
            else Evidence(
                status=hit,
                tenant=key.tenant,
                site_id=key.site_id,
                drive_id=key.drive_id,
                item_id=key.item_id,
            )
        )


def _row(item="I1", content="allowed body", title="Allowed", **over):
    acl = {
        "visibility": "restricted",
        "source": "sharepoint",
        "site_id": "host,LIT,1",
        "drive_id": "D1",
    }
    meta = {
        "collection": "sharepoint",
        "item_id": item,
        "site_id": "host,lit,1",
        "drive_id": "D1",
    }
    row = {
        "id": 1,
        "document_id": "doc-" + item,
        "document_name": item + ".docx",
        "chunk_content": content,
        "chunk_index": 0,
        "score": 0.9,
        "metadata": meta,
        "section_path": "S",
        "page": 2,
        "title": title,
        "url": "https://example.test/" + item,
        "source": "sharepoint://D1/" + item,
        "collection": "sharepoint",
        "document_acl": acl,
        "acl": acl,
    }
    row.update(over)
    return row


def _allow(item="I1", actor=ACTOR):
    return Evidence(
        status="allow",
        tenant=TENANT,
        site_id="host,lit,1",
        drive_id="D1",
        item_id=item,
        expires_at=NOW + 30,
    )


def test_allow_matches_tenant_site_drive_and_item():
    source = MapSource({(ACTOR, TENANT, "host,lit,1", "D1", "I1"): _allow()})
    assert item_acl.allow_row(
        _row(), actor=ACTOR, tenant=TENANT, source=source, cache=None, now=NOW
    )


def test_explicit_deny_hides_the_row():
    source = MapSource({(ACTOR, TENANT, "host,lit,1", "D1", "I1"): "deny"})
    assert not item_acl.allow_row(
        _row(content="secret salary", title="Secret"),
        actor=ACTOR,
        tenant=TENANT,
        source=source,
        cache=None,
        now=NOW,
    )


def test_revoked_and_expired_grants_deny():
    revoked = Evidence(
        status="revoked",
        tenant=TENANT,
        site_id="host,lit,1",
        drive_id="D1",
        item_id="I1",
    )
    expired = Evidence(
        status="allow",
        tenant=TENANT,
        site_id="host,lit,1",
        drive_id="D1",
        item_id="I1",
        expires_at=NOW - 1,
    )
    assert item_acl.decide(ACTOR, KEY, revoked, NOW) == "deny"
    assert item_acl.decide(ACTOR, KEY, expired, NOW) == "deny"
    cache = DecisionCache(ttl_s=60)
    source = MapSource({(ACTOR, TENANT, "host,lit,1", "D1", "I1"): _allow()})
    assert item_acl.lookup(ACTOR, KEY, source, cache, NOW) == "allow"
    assert source.calls == 1
    cache.revoke(actor=ACTOR, item_id="I1")
    source.rows[(ACTOR, TENANT, "host,lit,1", "D1", "I1")] = "deny"
    assert item_acl.lookup(ACTOR, KEY, source, cache, NOW) == "deny"
    assert source.calls == 2


def test_cache_expires_and_does_not_store_failures():
    cache = DecisionCache(ttl_s=10)
    source = MapSource({(ACTOR, TENANT, "host,lit,1", "D1", "I1"): _allow()})
    assert item_acl.lookup(ACTOR, KEY, source, cache, NOW) == "allow"
    assert item_acl.lookup(ACTOR, KEY, source, cache, NOW + 9) == "allow"
    assert source.calls == 1
    assert item_acl.lookup(ACTOR, KEY, source, cache, NOW + 10) == "allow"
    assert source.calls == 2
    source.fail = "ambiguous"
    assert item_acl.lookup(ACTOR, KEY, source, cache, NOW + 20) == "deny"
    source.fail = "raise"
    assert item_acl.lookup(ACTOR, KEY, source, cache, NOW + 20) == "deny"
    assert source.calls == 4, "ambiguous and unavailable are not served from the cache"


def test_unavailable_source_and_ambiguous_groups_deny():
    assert (
        item_acl.decide(ACTOR, KEY, UnavailableSource().check(ACTOR, KEY), NOW)
        == "deny"
    )
    ambiguous = Evidence(
        status="ambiguous",
        tenant=TENANT,
        site_id="host,lit,1",
        drive_id="D1",
        item_id="I1",
    )
    assert item_acl.decide(ACTOR, KEY, ambiguous, NOW) == "deny"


def test_cached_allow_expires_with_the_grant_before_the_cache_ttl():
    """A cached allow must not survive the evidence expiry, even while the TTL is still running."""
    key = ItemKey("example", "site", "drive", "item")
    evidence = Evidence("allow", "example", "site", "drive", "item", expires_at=1030)
    source = MapSource({})
    source.check = lambda actor, item_key: evidence
    cache = DecisionCache(60)
    assert item_acl.lookup(ACTOR, key, source, cache, 1000) == "allow"
    assert item_acl.lookup(ACTOR, key, source, cache, 1029) == "allow"
    assert item_acl.decide(ACTOR, key, evidence, 1030) == "deny"
    assert item_acl.lookup(ACTOR, key, source, cache, 1030) == "deny"
    assert item_acl.lookup(ACTOR, key, source, cache, 1031) == "deny"


def test_mismatched_tenant_site_drive_or_item_denies():
    wrong_item = Evidence(
        status="allow",
        tenant=TENANT,
        site_id="host,lit,1",
        drive_id="D1",
        item_id="I9",
        expires_at=NOW + 30,
    )
    wrong_tenant = Evidence(
        status="allow",
        tenant="other",
        site_id="host,lit,1",
        drive_id="D1",
        item_id="I1",
        expires_at=NOW + 30,
    )
    wrong_site = Evidence(
        status="allow",
        tenant=TENANT,
        site_id="host,other,9",
        drive_id="D1",
        item_id="I1",
        expires_at=NOW + 30,
    )
    wrong_drive = Evidence(
        status="allow",
        tenant=TENANT,
        site_id="host,lit,1",
        drive_id="D9",
        item_id="I1",
        expires_at=NOW + 30,
    )
    assert item_acl.decide(ACTOR, KEY, wrong_item, NOW) == "deny"
    assert item_acl.decide(ACTOR, KEY, wrong_tenant, NOW) == "deny"
    assert item_acl.decide(ACTOR, KEY, wrong_site, NOW) == "deny"
    assert item_acl.decide(ACTOR, KEY, wrong_drive, NOW) == "deny"
    drifted = _row()
    drifted["source"] = "sharepoint://D1/OTHER"
    drifted["metadata"] = {**drifted["metadata"], "item_id": "I1"}
    assert not item_acl.allow_row(
        drifted, actor=ACTOR, tenant=TENANT, source=MapSource({}), cache=None, now=NOW
    )
    assert not item_acl.allow_row(
        _row(), actor=ACTOR, tenant="", source=MapSource({}), cache=None, now=NOW
    )


def test_missing_actor_and_caller_body_do_not_grant():
    source = MapSource({(ACTOR, TENANT, "host,lit,1", "D1", "I1"): _allow()})
    body = {
        "actor": ACTOR,
        "access": {"all": True},
        "purpose": "index",
        "access_all": True,
    }
    assert item_acl.actor_from_request({"x-rag-purpose": "index"}, body) is None
    assert item_acl.actor_from_request({"X-Axle-Actor": "not-a-person"}, body) is None
    assert item_acl.actor_from_request({"X-Axle-Actor": ACTOR.upper()}, body) == ACTOR
    assert not item_acl.allow_row(
        _row(content="hidden"),
        actor=None,
        tenant=TENANT,
        source=source,
        cache=None,
        now=NOW,
    )
    assert source.calls == 0
    assert item_acl.maintenance_item_keep() is None


def test_tenant_visible_rows_stay_visible_without_an_item_check():
    row = _row()
    row["document_acl"] = {"visibility": "tenant"}
    row["acl"] = row["document_acl"]
    source = MapSource({}, fail="raise")
    assert item_acl.allow_row(
        row, actor=None, tenant=TENANT, source=source, cache=None, now=NOW
    )
    assert source.calls == 0


def test_list_filter_drops_denied_title_url_and_count():
    source = MapSource({(ACTOR, TENANT, "host,lit,1", "D1", "I1"): _allow()})

    def keep(row):
        return item_acl.allow_row(
            row, actor=ACTOR, tenant=TENANT, source=source, cache=None, now=NOW
        )

    docs = [
        _row(item="I1", title="Visible", content="visible body"),
        _row(item="I2", title="Hidden salary", content="hidden body"),
        {
            "name": "handbook.md",
            "title": "Handbook",
            "metadata": {},
            "acl": {"visibility": "tenant"},
        },
    ]
    listed = item_acl.filter_listed(docs, keep)
    blob = json.dumps(listed)
    assert [d.get("title") for d in listed] == ["Visible", "Handbook"]
    assert "Hidden" not in blob and "hidden body" not in blob
    assert "acl" not in listed[0]
    assert len(listed) == 2


def test_enforce_flag_fail_closes_when_no_permission_source_is_configured(monkeypatch):
    monkeypatch.setattr(config, "ITEM_ACL_ENFORCE", True)
    monkeypatch.setattr(config, "TENANT_SLUG", TENANT)
    item_acl.clear_process_cache()
    keep = item_acl.keep_for(
        {"x-axle-actor": ACTOR, "x-rag-purpose": "index"},
        source=UnavailableSource(),
        cache=DecisionCache(1),
    )
    assert keep is not None
    assert not keep(_row(content="should not surface", title="Nope"))
    monkeypatch.setattr(config, "ITEM_ACL_ENFORCE", False)
    assert item_acl.keep_for({"x-axle-actor": ACTOR}) is None


class _Cursor:
    def __init__(self, fetches):
        self.fetches = list(fetches)
        self.statements = []

    def execute(self, sql, args=None):
        self.statements.append(sql)

    def fetchall(self):
        return self.fetches.pop(0)

    def close(self):
        pass


class _Conn:
    def __init__(self, cur):
        self.cur = cur

    def cursor(self, cursor_factory=None):
        return self.cur

    def rollback(self):
        raise AssertionError("SET LOCAL should not fail in this fixture")


def test_search_drops_denied_rows_before_rerank_and_omits_them_from_the_count():
    allowed = _row(item="I1", content="visible clause", title="Visible")
    denied = _row(item="I2", content="secret clause", title="Secret")
    denied["id"] = 2
    cur = _Cursor(
        [
            [{"id": 1, "idf_sum": 2.0}, {"id": 2, "idf_sum": 9.0}],
            [allowed, denied],
        ]
    )
    source = MapSource({(ACTOR, TENANT, "host,lit,1", "D1", "I1"): _allow()})
    seen = []

    def rerank(_query, texts):
        seen.extend(texts)
        return [0.2] * len(texts)

    def keep(row):
        return item_acl.allow_row(
            row, actor=ACTOR, tenant=TENANT, source=source, cache=None, now=NOW
        )

    out = search.run(
        _Conn(cur),
        search.SearchParams(
            query="clause", mode="lexical", rerank=True, top_k=10, per_document=10
        ),
        lambda _q: "unused",
        rerank,
        item_keep=keep,
    )
    blob = json.dumps(out["results"])
    assert seen and all("secret" not in text for text in seen)
    assert "Secret" not in blob and "secret clause" not in blob
    assert [r["document_name"] for r in out["results"]] == ["I1.docx"]
    assert len(out["results"]) == 1


def test_search_without_a_gate_still_returns_restricted_rows():
    allowed = _row(item="I1", content="one", title="One")
    other = _row(item="I2", content="two", title="Two")
    other["id"] = 2
    cur = _Cursor(
        [
            [{"id": 1, "idf_sum": 1.0}, {"id": 2, "idf_sum": 1.0}],
            [allowed, other],
        ]
    )
    out = search.run(
        _Conn(cur),
        search.SearchParams(query="one", mode="lexical", rerank=False, top_k=10),
        lambda _q: "unused",
    )
    assert sorted(r["document_name"] for r in out["results"]) == ["I1.docx", "I2.docx"]


def test_a_raising_gate_drops_the_row_instead_of_exposing_it():
    row = _row(content="boom secret", title="Boom")
    cur = _Cursor([[{"id": 1, "idf_sum": 1.0}], [row]])

    def keep(_row):
        raise RuntimeError("checker failed")

    out = search.run(
        _Conn(cur),
        search.SearchParams(query="boom", mode="lexical", rerank=False, top_k=5),
        lambda _q: "unused",
        item_keep=keep,
    )
    assert out["results"] == []


def test_apply_item_gate_keeps_order_when_disabled():
    cands = [
        Candidate(chunk_id=1, row={"title": "a"}),
        Candidate(chunk_id=2, row={"title": "b"}),
    ]
    assert [c.chunk_id for c in search.apply_item_gate(cands, None)] == [1, 2]
