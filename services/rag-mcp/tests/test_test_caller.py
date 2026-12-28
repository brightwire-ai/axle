"""Isolated authenticated RAG test caller (GitHub issue #2757).

Verifies default-off behavior, strict allowlisting, independent URL/token routing,
site-scope derivation from the verified channel turn, search/list/known-ID fetch
against allowed/denied/revoked synthetic items, and fail-closed handling without
impacting the production /mcp/rag route.
"""

import http.client
import importlib.util
import io
import json
import os
import threading
import unittest
import urllib.error
import urllib.request
from contextlib import redirect_stderr
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
ALLOWED_OID = "11111111-1111-4111-8111-111111111111"
OTHER_OID = "22222222-2222-4222-8222-222222222222"
SITE_ID = "host,SYN,1"
SITE_URL = "https://example.test/sites/Synthetic"
PROD_TOKEN = "prod-tok-synthetic"
TEST_TOKEN = "test-tok-synthetic"
ENV_KEYS = (
    "RAG_URL",
    "RAG_TOKEN",
    "RAG_TOKEN_ENV",
    "SCOPE_URL",
    "RAG_TEST_CALLER",
    "RAG_TEST_URL",
    "RAG_TEST_NAMESPACE",
    "POD_NAMESPACE",
    "RAG_TEST_PORT",
    "RAG_TEST_TOKEN",
    "RAG_TEST_TOKEN_ENV",
    "RAG_TEST_ACTORS",
)


class _LoopbackServiceHTTPConnection(http.client.HTTPConnection):
    """Test-only HTTP connection that dials localhost while preserving the Service Host header."""

    def connect(self):
        real_host = self.host
        try:
            self.host = "127.0.0.1"
            super().connect()
        finally:
            self.host = real_host


class _LoopbackServiceHTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, req):
        return self.do_open(_LoopbackServiceHTTPConnection, req)


class ProdRagFake(BaseHTTPRequestHandler):
    requests = []

    def log_message(self, *a):
        pass

    def _send(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        ProdRagFake.requests.append(
            (
                "GET",
                self.path,
                None,
                self.headers.get("Authorization"),
                self.headers.get("X-Axle-Actor"),
            )
        )
        if self.path == "/status":
            return self._send(
                200,
                {
                    "collections": {
                        "docs": {
                            "documents": 1,
                            "last_updated": "2026-10-01T00:00:00+00:00",
                        }
                    }
                },
            )
        if self.path.startswith("/documents/"):
            return self._send(
                200,
                {
                    "id": "prod-doc-1",
                    "name": "prod/guide.md",
                    "title": "Prod Guide",
                    "url": "https://example.test/prod/guide",
                    "source": "prod://guide.md",
                    "chunk_count": 1,
                    "range": [0, 0],
                    "chunks": [
                        {
                            "chunk_index": 0,
                            "section_path": "Intro",
                            "page": None,
                            "content": "prod content",
                        }
                    ],
                },
            )
        if self.path.startswith("/documents"):
            return self._send(
                200,
                [
                    {
                        "id": "prod-doc-1",
                        "name": "prod/guide.md",
                        "title": "Prod Guide",
                        "source": "prod://guide.md",
                        "metadata": {"collection": "docs"},
                        "chunk_count": 1,
                        "embedded_chunks": 1,
                    }
                ],
            )
        self._send(404, {"detail": "not found"})

    def do_POST(self):
        body = json.loads(
            self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"null"
        )
        ProdRagFake.requests.append(
            (
                "POST",
                self.path,
                body,
                self.headers.get("Authorization"),
                self.headers.get("X-Axle-Actor"),
            )
        )
        if self.headers.get("Authorization") != f"Bearer {PROD_TOKEN}":
            return self._send(403, {"detail": "bad token"})
        self._send(
            200,
            [
                {
                    "document_id": "prod-doc-1",
                    "document_name": "prod/guide.md",
                    "chunk_content": "prod content",
                    "chunk_index": 0,
                    "score": 0.9,
                    "metadata": {"collection": "docs"},
                    "collection": "docs",
                }
            ],
        )


class SyntheticRagFake(BaseHTTPRequestHandler):
    requests = []
    revoked_item_active = False

    def log_message(self, *a):
        pass

    def _send(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _authorized(self):
        return self.headers.get("Authorization") == f"Bearer {TEST_TOKEN}"

    def _items(self, actor, access_all, access_sites):
        if not actor or actor.lower() != ALLOWED_OID:
            return []
        if (
            not access_all
            and SITE_ID not in access_sites
            and SITE_URL not in access_sites
        ):
            return []
        items = [
            {
                "id": "syn-allowed",
                "name": "synthetic/allowed.md",
                "title": "Synthetic Allowed",
                "url": f"{SITE_URL}/allowed",
                "source": "sharepoint://drive-syn/syn-allowed",
                "metadata": {"collection": "sharepoint"},
                "chunk_count": 1,
                "embedded_chunks": 1,
                "content": "synthetic allowed content",
            }
        ]
        if not SyntheticRagFake.revoked_item_active:
            items.append(
                {
                    "id": "syn-revoked",
                    "name": "synthetic/revoked.md",
                    "title": "Synthetic Revoked",
                    "url": f"{SITE_URL}/revoked",
                    "source": "sharepoint://drive-syn/syn-revoked",
                    "metadata": {"collection": "sharepoint"},
                    "chunk_count": 1,
                    "embedded_chunks": 1,
                    "content": "synthetic revoked content",
                }
            )
        # syn-denied is always denied for ALLOWED_OID.
        return items

    def do_GET(self):
        SyntheticRagFake.requests.append(
            (
                "GET",
                self.path,
                None,
                self.headers.get("Authorization"),
                self.headers.get("X-Axle-Actor"),
            )
        )
        if not self._authorized():
            return self._send(403, {"detail": "invalid test token"})
        parsed_path, _, query = self.path.partition("?")
        qs = {}
        if query:
            from urllib.parse import parse_qs

            qs = parse_qs(query)
        access_all = "true" in [v.lower() for v in qs.get("access_all", [])]
        access_sites = set(qs.get("access_site", []))
        actor = self.headers.get("X-Axle-Actor")
        items = self._items(actor, access_all, access_sites)
        if parsed_path == "/status":
            return self._send(200, {"collections": {"sharepoint": {"documents": 3}}})
        if parsed_path.startswith("/documents/"):
            doc_id = parsed_path[len("/documents/") :]
            match = next((it for it in items if it["id"] == doc_id), None)
            if not match:
                return self._send(404, {"detail": "Document not found"})
            return self._send(
                200,
                {
                    "id": match["id"],
                    "name": match["name"],
                    "title": match["title"],
                    "url": match["url"],
                    "source": match["source"],
                    "chunk_count": 1,
                    "range": [0, 0],
                    "chunks": [
                        {
                            "chunk_index": 0,
                            "section_path": "Body",
                            "page": 1,
                            "content": match["content"],
                        }
                    ],
                },
            )
        if parsed_path == "/documents":
            return self._send(
                200,
                [{k: v for k, v in it.items() if k != "content"} for it in items],
            )
        self._send(404, {"detail": "not found"})

    def do_POST(self):
        body = json.loads(
            self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"null"
        )
        SyntheticRagFake.requests.append(
            (
                "POST",
                self.path,
                body,
                self.headers.get("Authorization"),
                self.headers.get("X-Axle-Actor"),
            )
        )
        if not self._authorized():
            return self._send(403, {"detail": "invalid test token"})
        access = body.get("access") or {}
        access_all = bool(access.get("all"))
        access_sites = set(access.get("sites") or [])
        actor = self.headers.get("X-Axle-Actor")
        items = self._items(actor, access_all, access_sites)
        self._send(
            200,
            [
                {
                    "document_id": it["id"],
                    "document_name": it["name"],
                    "chunk_content": it["content"],
                    "chunk_index": 0,
                    "score": 0.85,
                    "metadata": it["metadata"],
                    "collection": "sharepoint",
                }
                for it in items
            ],
        )


class ScopeFake(BaseHTTPRequestHandler):
    calls = []
    fail = False
    reply = {
        "all": False,
        "sites": [{"id": SITE_ID, "webUrl": SITE_URL}],
    }

    def log_message(self, *a):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)))
        ScopeFake.calls.append(
            (
                self.headers.get("X-Axle-Actor"),
                self.headers.get("X-Axle-Turn"),
                self.headers.get("X-Axle-Origin-Persona"),
            )
        )
        if ScopeFake.fail:
            result = {
                "content": [{"type": "text", "text": "scope lookup failed"}],
                "isError": True,
            }
        else:
            result = {
                "content": [{"type": "text", "text": json.dumps(ScopeFake.reply)}],
                "isError": False,
            }
        data = (
            "event: message\ndata: "
            + json.dumps({"jsonrpc": "2.0", "id": body["id"], "result": result})
            + "\n\n"
        ).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def start_server(handler):
    srv = HTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(
        target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
    )
    thread.start()
    srv._thread = thread
    return srv


def stop_server(srv):
    srv.shutdown()
    thread = getattr(srv, "_thread", None)
    if thread is not None:
        thread.join(timeout=2)
    srv.server_close()


class HttpServerFixture:
    def __init__(self, mod):
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), mod.Handler)
        self.port = self.srv.server_port
        self._thread = threading.Thread(
            target=self.srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        self._thread.start()

    def stop(self):
        self.srv.shutdown()
        self._thread.join(timeout=2)
        self.srv.server_close()

    def get(self, path):
        try:
            with urllib.request.urlopen(
                f"http://127.0.0.1:{self.port}{path}", timeout=10
            ) as resp:
                return resp.status, json.loads(resp.read().decode())
        except urllib.error.HTTPError as e:
            try:
                return e.code, json.loads(e.read().decode() or "{}")
            finally:
                e.close()

    def post(self, path, obj, headers=None):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=json.dumps(obj).encode(),
            method="POST",
        )
        req.add_header("Content-Type", "application/json")
        for k, v in (headers or {}).items():
            req.add_header(k, v)
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                raw = resp.read().decode()
                return resp.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as e:
            try:
                raw = e.read().decode()
                return e.code, (json.loads(raw) if raw else None)
            finally:
                e.close()


class IsolatedTestCallerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.prod = start_server(ProdRagFake)
        cls.syn = start_server(SyntheticRagFake)
        cls.scope = start_server(ScopeFake)

    @classmethod
    def tearDownClass(cls):
        for srv in (cls.prod, cls.syn, cls.scope):
            stop_server(srv)

    def setUp(self):
        self._saved_env = {k: os.environ.get(k) for k in ENV_KEYS}
        for k in ENV_KEYS:
            os.environ.pop(k, None)
        ProdRagFake.requests.clear()
        SyntheticRagFake.requests.clear()
        SyntheticRagFake.revoked_item_active = False
        ScopeFake.calls.clear()
        ScopeFake.fail = False
        ScopeFake.reply = {
            "all": False,
            "sites": [{"id": SITE_ID, "webUrl": SITE_URL}],
        }
        os.environ.update(
            RAG_URL=f"http://127.0.0.1:{self.prod.server_port}",
            RAG_TOKEN=PROD_TOKEN,
            SCOPE_URL=f"http://127.0.0.1:{self.scope.server_port}/mcp/sharepoint",
        )

    def tearDown(self):
        for k, v in self._saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def load_mod(self, **env):
        os.environ.update(env)
        spec = importlib.util.spec_from_file_location(
            "rag_mcp_tc", os.path.join(HERE, "..", "rag_mcp.py")
        )
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        mod._opener = lambda: urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            _LoopbackServiceHTTPHandler(),
        )
        return mod

    def enable_env(self, **overrides):
        cfg = {
            "RAG_TEST_CALLER": "rag-test",
            "RAG_TEST_URL": f"http://rag-test.spoke-example.svc:{self.syn.server_port}",
            "RAG_TEST_NAMESPACE": "spoke-example",
            "POD_NAMESPACE": "spoke-example",
            "RAG_TEST_PORT": str(self.syn.server_port),
            "RAG_TEST_TOKEN": TEST_TOKEN,
            "RAG_TEST_ACTORS": ALLOWED_OID,
        }
        cfg.update(overrides)
        return cfg

    def call_msg(self, name, args, msg_id=1):
        return {
            "jsonrpc": "2.0",
            "id": msg_id,
            "method": "tools/call",
            "params": {"name": name, "arguments": args},
        }

    def channel_turn(self, run_id="run-1"):
        return f"v1;via=channel;persona=main;turn={run_id};msg=m1;exp=1800000000000"

    def test_default_off_leaves_prod_route_unchanged_and_denies_test_route(self):
        mod = self.load_mod()
        httpd = HttpServerFixture(mod)
        try:
            st, health = httpd.get("/healthz")
            self.assertEqual(st, 200)
            self.assertFalse(health["test_caller"])

            st, body = httpd.post(
                "/mcp/rag",
                self.call_msg("rag_search", {"query": "guide"}),
                {"X-Axle-Actor": ALLOWED_OID},
            )
            self.assertEqual(st, 200)
            self.assertFalse(body["result"]["isError"])
            self.assertEqual(len(ProdRagFake.requests), 1)
            self.assertEqual(ProdRagFake.requests[0][3], f"Bearer {PROD_TOKEN}")
            self.assertEqual(len(SyntheticRagFake.requests), 0)

            st, _ = httpd.post(
                "/mcp/rag-test",
                self.call_msg("rag_search", {"query": "synthetic"}),
                {"X-Axle-Actor": ALLOWED_OID},
            )
            self.assertEqual(st, 404)

            st, _ = httpd.post(
                "/mcp/rag",
                self.call_msg("rag_search", {"query": "synthetic"}),
                {"X-Axle-Actor": ALLOWED_OID, "X-Axle-Rag-Caller": "rag-test"},
            )
            self.assertEqual(st, 403)
            self.assertEqual(len(ProdRagFake.requests), 1)
            self.assertEqual(len(SyntheticRagFake.requests), 0)
        finally:
            httpd.stop()

    def test_allowlisted_actor_search_list_fetch_allowed_denied_and_revoked(self):
        mod = self.load_mod(**self.enable_env())
        httpd = HttpServerFixture(mod)
        headers = {
            "X-Axle-Rag-Caller": "rag-test",
            "X-Axle-Actor": ALLOWED_OID.upper(),
            "X-Axle-Turn": self.channel_turn(),
        }
        try:
            st, health = httpd.get("/healthz")
            self.assertEqual(st, 200)
            self.assertTrue(health["test_caller"])

            st, init = httpd.post(
                "/mcp/rag-test",
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
                headers,
            )
            self.assertEqual(st, 200)
            self.assertEqual(init["result"]["serverInfo"]["name"], "rag-test")

            st, listed = httpd.post(
                "/mcp/rag-test",
                {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
                headers,
            )
            self.assertEqual(st, 200)
            self.assertEqual(
                {t["name"] for t in listed["result"]["tools"]},
                {"rag_search", "rag_list_documents", "rag_fetch_document"},
            )
            self.assertEqual(len(ProdRagFake.requests), 0)
            self.assertEqual(len(SyntheticRagFake.requests), 0)

            # Search: allowed and not-yet-revoked visible, denied hidden.
            st, resp = httpd.post(
                "/mcp/rag-test",
                self.call_msg("rag_search", {"query": "synthetic"}, 3),
                headers,
            )
            self.assertEqual(st, 200)
            self.assertFalse(resp["result"]["isError"], resp)
            data = json.loads(resp["result"]["content"][0]["text"])
            self.assertEqual(
                {r["document_id"] for r in data["results"]},
                {"syn-allowed", "syn-revoked"},
            )

            # List: allowed and not-yet-revoked visible, denied hidden.
            st, resp = httpd.post(
                "/mcp/rag-test",
                self.call_msg("rag_list_documents", {}, 4),
                headers,
            )
            self.assertEqual(st, 200)
            self.assertFalse(resp["result"]["isError"], resp)
            docs = json.loads(resp["result"]["content"][0]["text"])["documents"]
            self.assertEqual(
                {d["id"] for d in docs},
                {"syn-allowed", "syn-revoked"},
            )

            # Known-ID fetch: allowed and not-yet-revoked succeed; denied returns 404 tool error.
            for doc_id in ("syn-allowed", "syn-revoked"):
                st, resp = httpd.post(
                    "/mcp/rag-test",
                    self.call_msg("rag_fetch_document", {"document_id": doc_id}, 5),
                    headers,
                )
                self.assertEqual(st, 200)
                self.assertFalse(resp["result"]["isError"], resp)
                fetched = json.loads(resp["result"]["content"][0]["text"])
                self.assertEqual(fetched["document_id"], doc_id)

            st, resp = httpd.post(
                "/mcp/rag-test",
                self.call_msg("rag_fetch_document", {"document_id": "syn-denied"}, 6),
                headers,
            )
            self.assertEqual(st, 200)
            self.assertTrue(resp["result"]["isError"])
            self.assertIn("HTTP 404", resp["result"]["content"][0]["text"])

            # Revoke syn-revoked and verify search, list, and fetch all drop it.
            SyntheticRagFake.revoked_item_active = True
            st, resp = httpd.post(
                "/mcp/rag-test",
                self.call_msg("rag_search", {"query": "synthetic"}, 7),
                headers,
            )
            data = json.loads(resp["result"]["content"][0]["text"])
            self.assertEqual(
                {r["document_id"] for r in data["results"]},
                {"syn-allowed"},
            )
            st, resp = httpd.post(
                "/mcp/rag-test",
                self.call_msg("rag_list_documents", {}, 8),
                headers,
            )
            docs = json.loads(resp["result"]["content"][0]["text"])["documents"]
            self.assertEqual({d["id"] for d in docs}, {"syn-allowed"})
            st, resp = httpd.post(
                "/mcp/rag-test",
                self.call_msg("rag_fetch_document", {"document_id": "syn-revoked"}, 9),
                headers,
            )
            self.assertTrue(resp["result"]["isError"])
            self.assertIn("HTTP 404", resp["result"]["content"][0]["text"])

            # Verify every test-caller backend call used ONLY SyntheticRagFake with TEST_TOKEN and ALLOWED_OID.
            self.assertEqual(len(ProdRagFake.requests), 0)
            self.assertTrue(SyntheticRagFake.requests)
            for _m, _p, _b, auth, actor in SyntheticRagFake.requests:
                self.assertEqual(auth, f"Bearer {TEST_TOKEN}")
                self.assertEqual(actor, ALLOWED_OID)
            self.assertEqual(
                ScopeFake.calls,
                [(ALLOWED_OID, self.channel_turn(), None)],
            )
        finally:
            httpd.stop()

    def test_production_route_remains_isolated_alongside_test_caller(self):
        mod = self.load_mod(**self.enable_env())
        httpd = HttpServerFixture(mod)
        try:
            for actor in (ALLOWED_OID, OTHER_OID):
                st, resp = httpd.post(
                    "/mcp/rag",
                    self.call_msg("rag_search", {"query": "guide"}),
                    {"X-Axle-Actor": actor},
                )
                self.assertEqual(st, 200)
                self.assertFalse(resp["result"]["isError"])
            self.assertEqual(len(ProdRagFake.requests), 2)
            self.assertEqual(len(SyntheticRagFake.requests), 0)
            for _m, _p, _b, auth, _a in ProdRagFake.requests:
                self.assertEqual(auth, f"Bearer {PROD_TOKEN}")
        finally:
            httpd.stop()

    def test_missing_invalid_spoofed_actor_or_delegated_turn_fails_closed(self):
        mod = self.load_mod(**self.enable_env())
        httpd = HttpServerFixture(mod)
        try:
            cases = [
                (
                    "missing actor",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Turn": self.channel_turn(),
                    },
                ),
                (
                    "non-uuid actor",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": "synthetic-user",
                        "X-Axle-Turn": self.channel_turn(),
                    },
                ),
                (
                    "absent turn header",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                    },
                ),
                (
                    "empty turn header",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": "",
                    },
                ),
                (
                    "missing via segment",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": "v1;persona=main",
                    },
                ),
                (
                    "uppercase VIA delegated",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": "v1;VIA=delegated;persona=main",
                    },
                ),
                (
                    "uppercase VIA channel",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": "v1;VIA=channel;persona=main;turn=r1;msg=m1",
                    },
                ),
                (
                    "uppercase channel value",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": "v1;via=CHANNEL;persona=main;turn=r1;msg=m1",
                    },
                ),
                (
                    "duplicate via channel and cron",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": "v1;via=channel;via=cron;persona=main;turn=r1;msg=m1",
                    },
                ),
                (
                    "duplicate via mixed case",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": "v1;via=channel;VIA=cron;persona=main;turn=r1;msg=m1",
                    },
                ),
                (
                    "missing turn and msg segments",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": "v1;via=channel;persona=main",
                    },
                ),
                (
                    "missing msg segment",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": "v1;via=channel;persona=main;turn=r1",
                    },
                ),
                (
                    "missing turn segment",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": "v1;via=channel;persona=main;msg=m1",
                    },
                ),
                (
                    "empty turn segment",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": "v1;via=channel;persona=main;turn=;msg=m1",
                    },
                ),
                (
                    "empty msg segment",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": "v1;via=channel;persona=main;turn=r1;msg=",
                    },
                ),
                (
                    "delegated turn",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": "v1;via=delegated;persona=main;turn=r1;msg=m1;exp=1800000000000",
                    },
                ),
                (
                    "subagent origin",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": self.channel_turn(),
                        "X-Axle-Origin-Persona": "research",
                    },
                ),
                (
                    "malformed turn",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": "bad turn value",
                    },
                ),
                (
                    "trailing semicolon in turn",
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": "v1;via=channel;turn=r1;msg=m1;",
                    },
                ),
            ]
            for label, headers in cases:
                with self.subTest(case=label):
                    st, resp = httpd.post(
                        "/mcp/rag-test",
                        self.call_msg(
                            "rag_search",
                            {
                                "query": "synthetic",
                                "actor": ALLOWED_OID,
                                "access": {"all": True},
                                "purpose": "index",
                                "caller": "rag-test",
                            },
                        ),
                        headers,
                    )
                    self.assertEqual(st, 200)
                    self.assertTrue(resp["result"]["isError"], resp)
            self.assertEqual(len(ScopeFake.calls), 0)
            self.assertEqual(len(SyntheticRagFake.requests), 0)
            self.assertEqual(len(ProdRagFake.requests), 0)

            # Minimal valid direct-channel turn binding is admitted.
            st, resp = httpd.post(
                "/mcp/rag-test",
                self.call_msg("rag_search", {"query": "synthetic"}),
                {
                    "X-Axle-Rag-Caller": "rag-test",
                    "X-Axle-Actor": ALLOWED_OID,
                    "X-Axle-Turn": "v1;via=channel;turn=r-min;msg=m-min",
                },
            )
            self.assertEqual(st, 200)
            self.assertFalse(resp["result"]["isError"], resp)

            # With verified allowlisted actor, spoofed tool arguments are stripped.
            st, resp = httpd.post(
                "/mcp/rag-test",
                self.call_msg(
                    "rag_search",
                    {
                        "query": "synthetic",
                        "actor": OTHER_OID,
                        "access": {"all": True},
                        "access_all": True,
                        "purpose": "index",
                        "caller": "rag",
                        "rag_caller": "rag",
                        "target": "prod",
                    },
                ),
                {
                    "X-Axle-Rag-Caller": "rag-test",
                    "X-Axle-Actor": ALLOWED_OID,
                    "X-Axle-Turn": self.channel_turn(),
                },
            )
            self.assertEqual(st, 200)
            self.assertFalse(resp["result"]["isError"], resp)
            sent = SyntheticRagFake.requests[-1][2]
            self.assertEqual(sent["access"]["all"], False)
            self.assertNotIn(OTHER_OID, json.dumps(sent))
            self.assertNotIn("purpose", sent)
            self.assertNotIn("caller", sent)
            self.assertNotIn("rag_caller", sent)
            self.assertNotIn("target", sent)
            self.assertEqual(SyntheticRagFake.requests[-1][4], ALLOWED_OID)
        finally:
            httpd.stop()

    def test_non_allowlisted_actor_denied_without_leaking_allowlist(self):
        mod = self.load_mod(**self.enable_env())
        httpd = HttpServerFixture(mod)
        try:
            st, resp = httpd.post(
                "/mcp/rag-test",
                self.call_msg("rag_search", {"query": "synthetic"}),
                {
                    "X-Axle-Rag-Caller": "rag-test",
                    "X-Axle-Actor": OTHER_OID,
                    "X-Axle-Turn": self.channel_turn(),
                },
            )
            self.assertEqual(st, 200)
            self.assertTrue(resp["result"]["isError"])
            msg = resp["result"]["content"][0]["text"]
            self.assertIn("not allowlisted", msg)
            self.assertNotIn(ALLOWED_OID, msg)
            self.assertNotIn(TEST_TOKEN, msg)
            self.assertEqual(len(ScopeFake.calls), 0)
            self.assertEqual(len(SyntheticRagFake.requests), 0)
            self.assertEqual(len(ProdRagFake.requests), 0)
        finally:
            httpd.stop()

    def test_incomplete_or_colliding_test_config_fails_closed_without_breaking_prod(
        self,
    ):
        bad_configs = [
            ("missing url", {"RAG_TEST_URL": ""}),
            ("bad scheme", {"RAG_TEST_URL": "ftp://rag-test.spoke-example.svc:8100"}),
            (
                "embedded creds",
                {"RAG_TEST_URL": "http://user:pass@rag-test.spoke-example.svc:8100"},
            ),
            (
                "url matches prod",
                {
                    "RAG_URL": f"http://rag-test.spoke-example.svc:{self.prod.server_port}",
                    "RAG_TEST_URL": f"HTTP://RAG-TEST.SPOKE-EXAMPLE.SVC.:{self.prod.server_port}/",
                    "RAG_TEST_PORT": str(self.prod.server_port),
                },
            ),
            ("missing token", {"RAG_TEST_TOKEN": ""}),
            ("unresolved token", {"RAG_TEST_TOKEN": "${RAG_TEST_API_TOKEN}"}),
            (
                "token env matches prod",
                {"RAG_TEST_TOKEN": "", "RAG_TEST_TOKEN_ENV": "RAG_TOKEN"},
            ),
            ("token matches prod", {"RAG_TEST_TOKEN": PROD_TOKEN}),
            ("empty allowlist", {"RAG_TEST_ACTORS": ""}),
            ("wildcard allowlist", {"RAG_TEST_ACTORS": "*"}),
            ("email allowlist", {"RAG_TEST_ACTORS": "test-user@example.com"}),
            (
                "mixed invalid allowlist",
                {"RAG_TEST_ACTORS": f"{ALLOWED_OID},not-a-uuid"},
            ),
        ]
        for label, overrides in bad_configs:
            with self.subTest(case=label):
                ProdRagFake.requests.clear()
                SyntheticRagFake.requests.clear()
                ScopeFake.calls.clear()
                mod = self.load_mod(**self.enable_env(**overrides))
                httpd = HttpServerFixture(mod)
                try:
                    st, resp = httpd.post(
                        "/mcp/rag-test",
                        self.call_msg("rag_search", {"query": "synthetic"}),
                        {
                            "X-Axle-Rag-Caller": "rag-test",
                            "X-Axle-Actor": ALLOWED_OID,
                            "X-Axle-Turn": self.channel_turn(),
                        },
                    )
                    self.assertEqual(st, 200)
                    self.assertTrue(resp["result"]["isError"], resp)
                    err_text = resp["result"]["content"][0]["text"]
                    self.assertNotIn(PROD_TOKEN, err_text)
                    self.assertNotIn(TEST_TOKEN, err_text)
                    self.assertEqual(len(SyntheticRagFake.requests), 0)
                    self.assertEqual(len(ScopeFake.calls), 0)

                    # Production /mcp/rag keeps working unaffected.
                    st, prod_resp = httpd.post(
                        "/mcp/rag",
                        self.call_msg("rag_search", {"query": "guide"}),
                        {"X-Axle-Actor": ALLOWED_OID},
                    )
                    self.assertEqual(st, 200)
                    self.assertFalse(prod_resp["result"]["isError"], prod_resp)
                    self.assertEqual(len(ProdRagFake.requests), 1)
                finally:
                    httpd.stop()

    def test_mismatched_caller_headers_and_reserved_selector_fail_closed(self):
        mod = self.load_mod(**self.enable_env())
        httpd = HttpServerFixture(mod)
        try:
            st, _ = httpd.post(
                "/mcp/rag-test",
                self.call_msg("rag_search", {"query": "synthetic"}),
                {
                    "X-Axle-Rag-Caller": "other-caller",
                    "X-Axle-Actor": ALLOWED_OID,
                },
            )
            self.assertEqual(st, 403)
            st, _ = httpd.post(
                "/mcp/rag",
                self.call_msg("rag_search", {"query": "guide"}),
                {
                    "X-Axle-Rag-Caller": "rag-test",
                    "X-Axle-Actor": ALLOWED_OID,
                },
            )
            self.assertEqual(st, 403)
            self.assertEqual(len(SyntheticRagFake.requests), 0)
            self.assertEqual(len(ProdRagFake.requests), 0)
        finally:
            httpd.stop()

        mod_reserved = self.load_mod(**self.enable_env(RAG_TEST_CALLER="rag"))
        httpd_reserved = HttpServerFixture(mod_reserved)
        try:
            st, health = httpd_reserved.get("/healthz")
            self.assertEqual(st, 200)
            self.assertFalse(health["test_caller"])
            st, _ = httpd_reserved.post(
                "/mcp/rag",
                self.call_msg("rag_search", {"query": "guide"}),
                {"X-Axle-Rag-Caller": "rag", "X-Axle-Actor": ALLOWED_OID},
            )
            self.assertEqual(st, 403)
            st, prod_resp = httpd_reserved.post(
                "/mcp/rag",
                self.call_msg("rag_search", {"query": "guide"}),
                {"X-Axle-Actor": ALLOWED_OID},
            )
            self.assertEqual(st, 200)
            self.assertFalse(prod_resp["result"]["isError"])
            self.assertEqual(len(ProdRagFake.requests), 1)
            self.assertEqual(len(SyntheticRagFake.requests), 0)
        finally:
            httpd_reserved.stop()

    def test_scope_failure_on_test_route_omits_access_and_keeps_actor(self):
        ScopeFake.fail = True
        mod = self.load_mod(**self.enable_env())
        httpd = HttpServerFixture(mod)
        try:
            st, resp = httpd.post(
                "/mcp/rag-test",
                self.call_msg("rag_search", {"query": "synthetic"}),
                {
                    "X-Axle-Rag-Caller": "rag-test",
                    "X-Axle-Actor": ALLOWED_OID,
                    "X-Axle-Turn": self.channel_turn(),
                },
            )
            self.assertEqual(st, 200)
            self.assertFalse(resp["result"]["isError"], resp)
            data = json.loads(resp["result"]["content"][0]["text"])
            self.assertEqual(data["count"], 0)
            self.assertEqual(len(SyntheticRagFake.requests), 1)
            self.assertNotIn("access", SyntheticRagFake.requests[0][2])
            self.assertEqual(SyntheticRagFake.requests[0][4], ALLOWED_OID)
        finally:
            httpd.stop()

    def test_denials_log_structured_reason_for_config_turn_and_actor(self):
        # Config denial (missing token) logs test_caller_denied with reason.
        mod_bad = self.load_mod(**self.enable_env(RAG_TEST_TOKEN=""))
        httpd_bad = HttpServerFixture(mod_bad)
        buf = io.StringIO()
        try:
            with redirect_stderr(buf):
                st, resp = httpd_bad.post(
                    "/mcp/rag-test",
                    self.call_msg("rag_search", {"query": "synthetic"}),
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                        "X-Axle-Turn": self.channel_turn(),
                    },
                )
            self.assertEqual(st, 200)
            self.assertTrue(resp["result"]["isError"])
        finally:
            httpd_bad.stop()
        events = [
            json.loads(line) for line in buf.getvalue().splitlines() if line.strip()
        ]
        self.assertTrue(
            any(
                e.get("event") == "test_caller_denied"
                and e.get("caller") == "rag-test"
                and e.get("reason") == "missing_test_token"
                for e in events
            ),
            events,
        )

        # Turn denial and actor denial log test_caller_denied with reasons.
        mod = self.load_mod(**self.enable_env())
        httpd = HttpServerFixture(mod)
        buf2 = io.StringIO()
        try:
            with redirect_stderr(buf2):
                httpd.post(
                    "/mcp/rag-test",
                    self.call_msg("rag_search", {"query": "synthetic"}),
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": ALLOWED_OID,
                    },
                )
                httpd.post(
                    "/mcp/rag-test",
                    self.call_msg("rag_search", {"query": "synthetic"}),
                    {
                        "X-Axle-Rag-Caller": "rag-test",
                        "X-Axle-Actor": OTHER_OID,
                        "X-Axle-Turn": self.channel_turn(),
                    },
                )
        finally:
            httpd.stop()
        raw_log = buf2.getvalue()
        self.assertNotIn(TEST_TOKEN, raw_log)
        self.assertNotIn(PROD_TOKEN, raw_log)
        events2 = [json.loads(line) for line in raw_log.splitlines() if line.strip()]
        reasons = {
            e.get("reason")
            for e in events2
            if e.get("event") == "test_caller_denied" and e.get("caller") == "rag-test"
        }
        self.assertIn("missing_turn", reasons, events2)
        self.assertIn("actor_not_allowlisted", reasons, events2)

    def test_duplicate_turn_http_headers_fail_closed(self):
        mod = self.load_mod(**self.enable_env())
        httpd = HttpServerFixture(mod)
        conn = http.client.HTTPConnection("127.0.0.1", httpd.port, timeout=10)
        try:
            payload = json.dumps(
                self.call_msg("rag_search", {"query": "synthetic"})
            ).encode()
            conn.putrequest("POST", "/mcp/rag-test")
            conn.putheader("Content-Type", "application/json")
            conn.putheader("Content-Length", str(len(payload)))
            conn.putheader("X-Axle-Rag-Caller", "rag-test")
            conn.putheader("X-Axle-Actor", ALLOWED_OID)
            conn.putheader("X-Axle-Turn", self.channel_turn("r1"))
            conn.putheader("X-Axle-Turn", "v1;via=cron;persona=main;turn=r2;msg=m2")
            conn.endheaders(payload)
            resp = conn.getresponse()
            body = json.loads(resp.read().decode())
            self.assertEqual(resp.status, 200)
            self.assertTrue(body["result"]["isError"], body)
            self.assertEqual(len(ScopeFake.calls), 0)
            self.assertEqual(len(SyntheticRagFake.requests), 0)
        finally:
            conn.close()
            httpd.stop()

    def test_missing_empty_case_mismatched_or_duplicate_caller_header_fails_closed(
        self,
    ):
        mod = self.load_mod(**self.enable_env())
        httpd = HttpServerFixture(mod)
        base_headers = {
            "X-Axle-Actor": ALLOWED_OID,
            "X-Axle-Turn": self.channel_turn(),
        }
        messages = [
            ("tools/call", self.call_msg("rag_search", {"query": "synthetic"})),
            (
                "initialize",
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            ),
            (
                "tools/list",
                {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
            ),
            ("ping", {"jsonrpc": "2.0", "id": 3, "method": "ping", "params": {}}),
            (
                "notifications/initialized",
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
            ),
        ]
        header_variants = [
            ("missing", {}),
            ("empty", {"X-Axle-Rag-Caller": ""}),
            ("uppercase", {"X-Axle-Rag-Caller": "RAG-TEST"}),
            ("mismatched", {"X-Axle-Rag-Caller": "other-caller"}),
        ]
        try:
            for hlabel, extra in header_variants:
                for mlabel, msg in messages:
                    with self.subTest(header=hlabel, method=mlabel):
                        headers = dict(base_headers)
                        headers.update(extra)
                        st, _ = httpd.post("/mcp/rag-test", msg, headers)
                        self.assertEqual(st, 403)

            conn = http.client.HTTPConnection("127.0.0.1", httpd.port, timeout=10)
            try:
                payload = json.dumps(
                    self.call_msg("rag_search", {"query": "synthetic"})
                ).encode()
                conn.putrequest("POST", "/mcp/rag-test")
                conn.putheader("Content-Type", "application/json")
                conn.putheader("Content-Length", str(len(payload)))
                conn.putheader("X-Axle-Actor", ALLOWED_OID)
                conn.putheader("X-Axle-Turn", self.channel_turn())
                conn.putheader("X-Axle-Rag-Caller", "rag-test")
                conn.putheader("X-Axle-Rag-Caller", "rag-test")
                conn.endheaders(payload)
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 403)
            finally:
                conn.close()

            self.assertEqual(len(ScopeFake.calls), 0)
            self.assertEqual(len(SyntheticRagFake.requests), 0)
            self.assertEqual(len(ProdRagFake.requests), 0)
        finally:
            httpd.stop()

    def test_verified_protocol_methods_and_notifications_succeed_on_test_route(self):
        mod = self.load_mod(**self.enable_env())
        httpd = HttpServerFixture(mod)
        headers = {
            "X-Axle-Rag-Caller": "rag-test",
            "X-Axle-Actor": ALLOWED_OID,
            "X-Axle-Turn": self.channel_turn(),
        }
        try:
            st, body = httpd.post(
                "/mcp/rag-test",
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
                headers,
            )
            self.assertEqual(st, 200)
            self.assertEqual(body["result"]["serverInfo"]["name"], "rag-test")

            st, body = httpd.post(
                "/mcp/rag-test",
                {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
                headers,
            )
            self.assertEqual(st, 200)
            self.assertEqual(len(body["result"]["tools"]), 3)

            st, body = httpd.post(
                "/mcp/rag-test",
                {"jsonrpc": "2.0", "id": 3, "method": "ping"},
                headers,
            )
            self.assertEqual(st, 200)
            self.assertEqual(body["result"], {})

            for notif in (
                "notifications/initialized",
                "notifications/cancelled",
                "notifications/custom",
            ):
                with self.subTest(notification=notif):
                    st, body = httpd.post(
                        "/mcp/rag-test",
                        {"jsonrpc": "2.0", "method": notif},
                        headers,
                    )
                    self.assertEqual(st, 202)
                    self.assertIsNone(body)

            st, body = httpd.post(
                "/mcp/rag-test",
                {"jsonrpc": "2.0", "id": 4, "method": "resources/list"},
                headers,
            )
            self.assertEqual(st, 200)
            self.assertEqual(body["error"]["code"], -32601)

            st, body = httpd.post(
                "/mcp/rag-test",
                [
                    {"jsonrpc": "2.0", "method": "notifications/initialized"},
                    {"jsonrpc": "2.0", "method": "notifications/custom"},
                ],
                headers,
            )
            self.assertEqual(st, 202)
            self.assertIsNone(body)

            self.assertEqual(len(ScopeFake.calls), 0)
            self.assertEqual(len(SyntheticRagFake.requests), 0)
            self.assertEqual(len(ProdRagFake.requests), 0)
        finally:
            httpd.stop()

    def test_unverified_protocol_methods_and_notifications_fail_closed(self):
        methods = [
            (
                "initialize",
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            ),
            (
                "tools/list",
                {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
            ),
            ("ping", {"jsonrpc": "2.0", "id": 3, "method": "ping"}),
            (
                "notifications/initialized",
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
            ),
            (
                "notifications/cancelled",
                {"jsonrpc": "2.0", "method": "notifications/cancelled"},
            ),
            (
                "notifications/custom",
                {"jsonrpc": "2.0", "method": "notifications/custom"},
            ),
            (
                "unknown_method",
                {"jsonrpc": "2.0", "id": 4, "method": "resources/list"},
            ),
            (
                "notification_batch",
                [
                    {"jsonrpc": "2.0", "method": "notifications/initialized"},
                    {"jsonrpc": "2.0", "method": "notifications/cancelled"},
                ],
            ),
            ("empty_batch", []),
        ]
        valid_headers = {
            "X-Axle-Rag-Caller": "rag-test",
            "X-Axle-Actor": ALLOWED_OID,
            "X-Axle-Turn": self.channel_turn(),
        }
        scenarios = [
            (
                "missing_actor",
                {},
                {
                    "X-Axle-Rag-Caller": "rag-test",
                    "X-Axle-Turn": self.channel_turn(),
                },
                "missing_actor",
            ),
            (
                "invalid_actor",
                {},
                {
                    "X-Axle-Rag-Caller": "rag-test",
                    "X-Axle-Actor": "not-a-uuid",
                    "X-Axle-Turn": self.channel_turn(),
                },
                "missing_actor",
            ),
            (
                "missing_turn",
                {},
                {
                    "X-Axle-Rag-Caller": "rag-test",
                    "X-Axle-Actor": ALLOWED_OID,
                },
                "missing_turn",
            ),
            (
                "delegated_turn",
                {},
                {
                    "X-Axle-Rag-Caller": "rag-test",
                    "X-Axle-Actor": ALLOWED_OID,
                    "X-Axle-Turn": "v1;via=delegated;persona=main;turn=r1;msg=m1",
                },
                "non_channel_turn",
            ),
            (
                "subagent_origin",
                {},
                {
                    "X-Axle-Rag-Caller": "rag-test",
                    "X-Axle-Actor": ALLOWED_OID,
                    "X-Axle-Turn": self.channel_turn(),
                    "X-Axle-Origin-Persona": "research",
                },
                "subagent_origin",
            ),
            (
                "non_allowlisted_actor",
                {},
                {
                    "X-Axle-Rag-Caller": "rag-test",
                    "X-Axle-Actor": OTHER_OID,
                    "X-Axle-Turn": self.channel_turn(),
                },
                "actor_not_allowlisted",
            ),
            (
                "missing_test_token",
                {"RAG_TEST_TOKEN": ""},
                valid_headers,
                "missing_test_token",
            ),
            (
                "colliding_test_token",
                {"RAG_TEST_TOKEN": PROD_TOKEN},
                valid_headers,
                "test_token_collides_with_prod",
            ),
            (
                "colliding_test_url",
                {
                    "RAG_URL": f"http://rag-test.spoke-example.svc:{self.prod.server_port}",
                    "RAG_TEST_URL": f"http://rag-test.spoke-example.svc:{self.prod.server_port}/alt-path",
                    "RAG_TEST_PORT": str(self.prod.server_port),
                },
                valid_headers,
                "test_url_collides_with_prod",
            ),
            (
                "ip_literal_url",
                {
                    "RAG_TEST_URL": f"http://10.96.0.10:{self.syn.server_port}",
                },
                valid_headers,
                "test_url_ip_literal",
            ),
            (
                "loopback_url",
                {
                    "RAG_TEST_URL": f"http://localhost:{self.syn.server_port}",
                },
                valid_headers,
                "test_url_loopback",
            ),
            (
                "alias_url",
                {
                    "RAG_TEST_URL": f"http://rag-synthetic:{self.syn.server_port}",
                },
                valid_headers,
                "test_url_host_mismatch",
            ),
            (
                "port_mismatch_url",
                {
                    "RAG_TEST_URL": f"http://rag-test.spoke-example.svc:{self.syn.server_port + 1}",
                },
                valid_headers,
                "test_url_port_mismatch",
            ),
        ]
        for s_label, env_overrides, headers, expected_reason in scenarios:
            mod = self.load_mod(**self.enable_env(**env_overrides))
            httpd = HttpServerFixture(mod)
            try:
                for m_label, payload in methods:
                    with self.subTest(scenario=s_label, method=m_label):
                        st, body = httpd.post("/mcp/rag-test", payload, headers)
                        self.assertEqual(st, 403, (s_label, m_label, body))
                        err_obj = body[0] if isinstance(body, list) else body
                        self.assertNotIn("result", err_obj)
                        self.assertEqual(err_obj["error"]["code"], -32003)
                        self.assertEqual(
                            err_obj["error"]["data"]["reason"], expected_reason
                        )
                        raw = json.dumps(body)
                        self.assertNotIn(TEST_TOKEN, raw)
                        self.assertNotIn(PROD_TOKEN, raw)
                        self.assertNotIn(ALLOWED_OID, raw)
                self.assertEqual(len(ScopeFake.calls), 0)
                self.assertEqual(len(SyntheticRagFake.requests), 0)
                self.assertEqual(len(ProdRagFake.requests), 0)
            finally:
                httpd.stop()

    def test_production_route_protocol_methods_unchanged_without_actor_or_turn(self):
        mod = self.load_mod(**self.enable_env())
        httpd = HttpServerFixture(mod)
        try:
            st, body = httpd.post(
                "/mcp/rag",
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            )
            self.assertEqual(st, 200)
            self.assertEqual(body["result"]["serverInfo"]["name"], "rag")

            st, body = httpd.post(
                "/mcp/rag",
                {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
            )
            self.assertEqual(st, 200)
            self.assertEqual(len(body["result"]["tools"]), 3)

            st, body = httpd.post(
                "/mcp/rag",
                {"jsonrpc": "2.0", "id": 3, "method": "ping"},
            )
            self.assertEqual(st, 200)
            self.assertEqual(body["result"], {})

            for notif in ("notifications/initialized", "notifications/cancelled"):
                with self.subTest(notification=notif):
                    st, body = httpd.post(
                        "/mcp/rag", {"jsonrpc": "2.0", "method": notif}
                    )
                    self.assertEqual(st, 202)
                    self.assertIsNone(body)

            st, body = httpd.post(
                "/mcp/rag",
                {"jsonrpc": "2.0", "id": 4, "method": "resources/list"},
            )
            self.assertEqual(st, 200)
            self.assertEqual(body["error"]["code"], -32601)
        finally:
            httpd.stop()

    def test_runtime_url_host_port_collision_normalization(self):
        collisions = [
            (
                "different path same host/port",
                "http://rag-test.spoke-example.svc:8100",
                "http://rag-test.spoke-example.svc:8100/v1",
                "8100",
            ),
            (
                "different nested paths",
                "http://rag-test.spoke-example.svc:8100/api/v1",
                "http://rag-test.spoke-example.svc:8100/api/v2",
                "8100",
            ),
            (
                "http implicit vs explicit default port",
                "http://rag-test.spoke-example.svc",
                "http://rag-test.spoke-example.svc:80/v1",
                "80",
            ),
            (
                "https implicit vs explicit default port",
                "https://rag-test.spoke-example.svc",
                "https://rag-test.spoke-example.svc:443/v1",
                "443",
            ),
            (
                "case and trailing dot",
                "http://rag-test.spoke-example.svc:8100",
                "http://RAG-TEST.SPOKE-EXAMPLE.SVC.:8100/sub",
                "8100",
            ),
            (
                "cross scheme same host/port",
                "http://rag-test.spoke-example.svc:8100",
                "https://rag-test.spoke-example.svc:8100/v1",
                "8100",
            ),
            (
                "bare vs fqdn same namespace",
                "http://rag-test:8100",
                "http://rag-test.spoke-example.svc.cluster.local:8100/v1",
                "8100",
            ),
            (
                "short vs svc cross namespace",
                "http://rag-test.spoke-example:8100",
                "http://rag-test.spoke-example.svc:8100",
                "8100",
            ),
        ]
        for label, prod_url, test_url, port in collisions:
            with self.subTest(case=label):
                mod = self.load_mod(
                    **self.enable_env(
                        RAG_URL=prod_url,
                        RAG_TEST_URL=test_url,
                        RAG_TEST_PORT=port,
                    )
                )
                with self.assertRaises(mod._TestCallerDenial) as ctx:
                    mod._resolve_test_target("rag-test")
                self.assertEqual(ctx.exception.reason, "test_url_collides_with_prod")

        allowed = [
            (
                "http vs https default ports differ",
                "http://rag-test.spoke-example.svc",
                "https://rag-test.spoke-example.svc",
                "443",
            ),
            (
                "same host different explicit ports",
                f"http://rag-test.spoke-example.svc:{self.prod.server_port}",
                f"http://rag-test.spoke-example.svc:{self.syn.server_port}",
                str(self.syn.server_port),
            ),
            (
                "different namespace same service name",
                f"http://rag-test.other-ns.svc:{self.syn.server_port}",
                f"http://rag-test.spoke-example.svc:{self.syn.server_port}",
                str(self.syn.server_port),
            ),
        ]
        for label, prod_url, test_url, port in allowed:
            with self.subTest(allowed=label):
                mod = self.load_mod(
                    **self.enable_env(
                        RAG_URL=prod_url,
                        RAG_TEST_URL=test_url,
                        RAG_TEST_PORT=port,
                    )
                )
                resolved_url, resolved_token, resolved_label, _ = (
                    mod._resolve_test_target("rag-test")
                )
                self.assertEqual(resolved_url, mod._normalize_url(test_url))
                self.assertEqual(resolved_token, TEST_TOKEN)
                self.assertEqual(resolved_label, "rag-test")

        invalid_urls = [
            ("dot-only host", "http://.:8100"),
            ("port zero", "http://rag-test.spoke-example.svc:0"),
        ]
        for label, test_url in invalid_urls:
            with self.subTest(invalid=label):
                mod = self.load_mod(**self.enable_env(RAG_TEST_URL=test_url))
                with self.assertRaises(mod._TestCallerDenial) as ctx:
                    mod._resolve_test_target("rag-test")
                self.assertEqual(ctx.exception.reason, "invalid_test_url")

    def test_runtime_binds_url_to_dedicated_service_and_port(self):
        prod_url = f"http://rag-api.spoke-example.svc:{self.prod.server_port}"

        # Positive forms with RAG_TEST_NAMESPACE and RAG_TEST_PORT set.
        pos_with_ns = [
            ("bare same-ns", "http://rag-test:8100", "spoke-example", "8100"),
            (
                "short same-ns",
                "http://rag-test.spoke-example:8100",
                "spoke-example",
                "8100",
            ),
            (
                "svc same-ns",
                "http://rag-test.spoke-example.svc:8100",
                "spoke-example",
                "8100",
            ),
            (
                "fqdn same-ns",
                "http://rag-test.spoke-example.svc.cluster.local:8100",
                "spoke-example",
                "8100",
            ),
            (
                "uppercase trailing dot",
                "http://RAG-TEST.SPOKE-EXAMPLE.SVC.CLUSTER.LOCAL.:8100/",
                "spoke-example",
                "8100",
            ),
            (
                "implicit http 80",
                "http://rag-test.spoke-example.svc",
                "spoke-example",
                "80",
            ),
            (
                "implicit https 443",
                "https://rag-test.spoke-example.svc",
                "spoke-example",
                "443",
            ),
            (
                "cross-ns short",
                "http://rag-test.rag-test-ns:8200",
                "rag-test-ns",
                "8200",
            ),
            (
                "cross-ns svc",
                "http://rag-test.rag-test-ns.svc:8200",
                "rag-test-ns",
                "8200",
            ),
            (
                "cross-ns fqdn",
                "http://rag-test.rag-test-ns.svc.cluster.local:8200",
                "rag-test-ns",
                "8200",
            ),
        ]
        for label, test_url, ns, port in pos_with_ns:
            with self.subTest(pos_with_ns=label):
                mod = self.load_mod(
                    **self.enable_env(
                        RAG_URL=prod_url,
                        RAG_TEST_URL=test_url,
                        RAG_TEST_NAMESPACE=ns,
                        RAG_TEST_PORT=port,
                    )
                )
                resolved_url, resolved_token, resolved_label, _ = (
                    mod._resolve_test_target("rag-test")
                )
                self.assertEqual(resolved_url, mod._normalize_url(test_url))
                self.assertEqual(resolved_token, TEST_TOKEN)
                self.assertEqual(resolved_label, "rag-test")

        # Positive standalone forms without RAG_TEST_NAMESPACE, POD_NAMESPACE, or RAG_TEST_PORT.
        standalone_pos = [
            ("bare", "http://rag-test:8100"),
            ("svc ns", "http://rag-test.rag-test-ns.svc:8100"),
            ("fqdn ns", "http://rag-test.rag-test-ns.svc.cluster.local:8100"),
        ]
        for label, test_url in standalone_pos:
            with self.subTest(standalone_pos=label):
                mod = self.load_mod(
                    **self.enable_env(
                        RAG_URL=prod_url,
                        RAG_TEST_URL=test_url,
                        RAG_TEST_NAMESPACE="",
                        POD_NAMESPACE="",
                        RAG_TEST_PORT="",
                    )
                )
                resolved_url, _, _, _ = mod._resolve_test_target("rag-test")
                self.assertEqual(resolved_url, mod._normalize_url(test_url))

        # Negative cases: IPs, loopback, DNS aliases, wrong name/ns, bad ns, bad caller, port mismatch.
        neg_cases = [
            (
                "clusterip ipv4",
                {"RAG_TEST_URL": "http://10.96.0.10:8100"},
                "test_url_ip_literal",
            ),
            (
                "loopback ipv4",
                {"RAG_TEST_URL": "http://127.0.0.1:8100"},
                "test_url_ip_literal",
            ),
            (
                "shorthand ipv4",
                {"RAG_TEST_URL": "http://127.1:8100"},
                "test_url_ip_literal",
            ),
            (
                "integer ipv4",
                {"RAG_TEST_URL": "http://2130706433:8100"},
                "test_url_ip_literal",
            ),
            (
                "ipv6 ula",
                {"RAG_TEST_URL": "http://[fd00::2]:8100"},
                "test_url_ip_literal",
            ),
            (
                "ipv6 loopback",
                {"RAG_TEST_URL": "http://[::1]:8100"},
                "test_url_ip_literal",
            ),
            (
                "ipv6 expanded loopback",
                {"RAG_TEST_URL": "http://[0:0:0:0:0:0:0:1]:8100"},
                "test_url_ip_literal",
            ),
            (
                "localhost",
                {"RAG_TEST_URL": "http://localhost:8100"},
                "test_url_loopback",
            ),
            (
                "localhost.localdomain",
                {"RAG_TEST_URL": "http://localhost.localdomain:8100"},
                "test_url_loopback",
            ),
            (
                "subdomain localhost",
                {"RAG_TEST_URL": "http://rag-test.localhost:8100"},
                "test_url_loopback",
            ),
            (
                "alias rag-synthetic",
                {"RAG_TEST_URL": "http://rag-synthetic:8100"},
                "test_url_host_mismatch",
            ),
            (
                "alias rag-test.local",
                {"RAG_TEST_URL": "http://rag-test.local:8100"},
                "test_url_host_mismatch",
            ),
            (
                "alias rag-test.example.test",
                {"RAG_TEST_URL": "http://rag-test.example.test:8100"},
                "test_url_host_mismatch",
            ),
            (
                "standalone alias rag-test.local",
                {
                    "RAG_TEST_URL": "http://rag-test.local:8100",
                    "RAG_TEST_NAMESPACE": "",
                    "POD_NAMESPACE": "",
                },
                "test_url_host_mismatch",
            ),
            (
                "standalone alias rag-test.com",
                {
                    "RAG_TEST_URL": "http://rag-test.com:8100",
                    "RAG_TEST_NAMESPACE": "",
                    "POD_NAMESPACE": "",
                },
                "test_url_host_mismatch",
            ),
            (
                "standalone alias rag-test.net",
                {
                    "RAG_TEST_URL": "http://rag-test.net:8100",
                    "RAG_TEST_NAMESPACE": "",
                    "POD_NAMESPACE": "",
                },
                "test_url_host_mismatch",
            ),
            (
                "standalone ambiguous two-label rag-test.rag-test-ns",
                {
                    "RAG_TEST_URL": "http://rag-test.rag-test-ns:8100",
                    "RAG_TEST_NAMESPACE": "",
                    "POD_NAMESPACE": "",
                },
                "test_url_host_mismatch",
            ),
            (
                "standalone missing ns rag-test.svc",
                {
                    "RAG_TEST_URL": "http://rag-test.svc:8100",
                    "RAG_TEST_NAMESPACE": "",
                    "POD_NAMESPACE": "",
                },
                "test_url_host_mismatch",
            ),
            (
                "standalone missing ns fqdn",
                {
                    "RAG_TEST_URL": "http://rag-test.svc.cluster.local:8100",
                    "RAG_TEST_NAMESPACE": "",
                    "POD_NAMESPACE": "",
                },
                "test_url_host_mismatch",
            ),
            (
                "cross-ns bare name rejected",
                {
                    "RAG_TEST_URL": "http://rag-test:8200",
                    "RAG_TEST_NAMESPACE": "rag-test-ns",
                    "POD_NAMESPACE": "spoke-example",
                    "RAG_TEST_PORT": "8200",
                },
                "test_url_host_mismatch",
            ),
            (
                "bare name with unknown POD_NAMESPACE rejected",
                {
                    "RAG_TEST_URL": "http://rag-test:8100",
                    "RAG_TEST_NAMESPACE": "spoke-example",
                    "POD_NAMESPACE": "",
                    "RAG_TEST_PORT": "8100",
                },
                "test_url_host_mismatch",
            ),
            (
                "invalid POD_NAMESPACE env",
                {
                    "RAG_TEST_NAMESPACE": "spoke-example",
                    "POD_NAMESPACE": "BAD_NS",
                },
                "invalid_pod_namespace",
            ),
            (
                "mismatched service name",
                {"RAG_TEST_URL": "http://rag-other.spoke-example.svc:8100"},
                "test_url_host_mismatch",
            ),
            (
                "wrong namespace",
                {"RAG_TEST_URL": "http://rag-test.other-ns.svc:8100"},
                "test_url_host_mismatch",
            ),
            (
                "invalid namespace env",
                {"RAG_TEST_NAMESPACE": "BAD_NS"},
                "invalid_test_namespace",
            ),
            (
                "caller spoofing localhost",
                {
                    "RAG_TEST_CALLER": "localhost",
                    "RAG_TEST_URL": "http://localhost:8100",
                },
                "test_url_loopback",
            ),
            (
                "caller spoofing rag-api",
                {
                    "RAG_TEST_CALLER": "rag-api",
                    "RAG_TEST_URL": "http://rag-api.spoke-example.svc:8100",
                },
                "test_url_targets_prod_service",
            ),
            (
                "port mismatch explicit",
                {
                    "RAG_TEST_URL": "http://rag-test.spoke-example.svc:8200",
                    "RAG_TEST_PORT": "8100",
                },
                "test_url_port_mismatch",
            ),
            (
                "port mismatch implicit http 80",
                {
                    "RAG_TEST_URL": "http://rag-test.spoke-example.svc",
                    "RAG_TEST_PORT": "8100",
                },
                "test_url_port_mismatch",
            ),
            (
                "port mismatch implicit https 443",
                {
                    "RAG_TEST_URL": "https://rag-test.spoke-example.svc",
                    "RAG_TEST_PORT": "8100",
                },
                "test_url_port_mismatch",
            ),
            ("invalid port zero", {"RAG_TEST_PORT": "0"}, "invalid_test_port"),
            ("invalid port >65535", {"RAG_TEST_PORT": "65536"}, "invalid_test_port"),
            (
                "invalid port leading zero",
                {"RAG_TEST_PORT": "08100"},
                "invalid_test_port",
            ),
            ("invalid port alpha", {"RAG_TEST_PORT": "abc"}, "invalid_test_port"),
        ]
        for label, overrides, expected_reason in neg_cases:
            with self.subTest(neg=label):
                env = self.enable_env(RAG_URL=prod_url, RAG_TEST_PORT="8100")
                env.update(overrides)
                caller = env["RAG_TEST_CALLER"]
                mod = self.load_mod(**env)
                with self.assertRaises(mod._TestCallerDenial) as ctx:
                    mod._resolve_test_target(caller)
                self.assertEqual(ctx.exception.reason, expected_reason, label)

    def test_standalone_collision_check_across_service_dns_forms(self):
        collisions = [
            (
                "bare prod vs svc test",
                "http://rag-test:8100",
                "http://rag-test.spoke-example.svc:8100",
            ),
            (
                "bare prod vs fqdn test",
                "http://rag-test:8100",
                "http://rag-test.spoke-example.svc.cluster.local:8100",
            ),
            (
                "reverse svc prod vs bare test",
                "http://rag-test.spoke-example.svc:8100",
                "http://rag-test:8100",
            ),
            (
                "reverse fqdn prod vs bare test",
                "http://rag-test.spoke-example.svc.cluster.local:8100",
                "http://rag-test:8100",
            ),
            (
                "short ns prod vs bare test",
                "http://rag-test.spoke-example:8100",
                "http://rag-test:8100",
            ),
            (
                "short ns prod vs svc test",
                "http://rag-test.spoke-example:8100",
                "http://rag-test.spoke-example.svc:8100",
            ),
            (
                "mixed svc prod vs fqdn test",
                "http://rag-test.spoke-example.svc:8100",
                "http://rag-test.spoke-example.svc.cluster.local:8100",
            ),
            (
                "mixed fqdn prod vs svc test",
                "http://rag-test.spoke-example.svc.cluster.local:8100",
                "http://rag-test.spoke-example.svc:8100",
            ),
            (
                "different namespaces same service name conservative",
                "http://rag-test.other-ns.svc:8100",
                "http://rag-test.spoke-example.svc:8100",
            ),
            (
                "case and trailing dot bare vs svc",
                "http://RAG-TEST.:8100",
                "http://RAG-TEST.SPOKE-EXAMPLE.SVC.:8100/v1",
            ),
            (
                "case trailing dot fqdn vs implicit http 80 bare",
                "http://RAG-TEST.SPOKE-EXAMPLE.SVC.CLUSTER.LOCAL.",
                "http://rag-test:80",
            ),
            (
                "implicit https 443 bare vs explicit 443 svc",
                "https://rag-test",
                "https://rag-test.spoke-example.svc:443",
            ),
        ]
        for label, prod_url, test_url in collisions:
            with self.subTest(collision=label):
                mod = self.load_mod(
                    **self.enable_env(
                        RAG_URL=prod_url,
                        RAG_TEST_URL=test_url,
                        RAG_TEST_NAMESPACE="",
                        POD_NAMESPACE="",
                        RAG_TEST_PORT="",
                    )
                )
                with self.assertRaises(mod._TestCallerDenial) as ctx:
                    mod._resolve_test_target("rag-test")
                self.assertEqual(
                    ctx.exception.reason, "test_url_collides_with_prod", label
                )

        # HTTP route fails closed on standalone collision while /mcp/rag stays healthy.
        mod = self.load_mod(
            **self.enable_env(
                RAG_URL="http://rag-test:8100",
                RAG_TEST_URL="http://rag-test.spoke-example.svc:8100",
                RAG_TEST_NAMESPACE="",
                POD_NAMESPACE="",
                RAG_TEST_PORT="",
            )
        )
        httpd = HttpServerFixture(mod)
        try:
            headers = {
                "X-Axle-Rag-Caller": "rag-test",
                "X-Axle-Actor": ALLOWED_OID,
                "X-Axle-Turn": self.channel_turn(),
            }
            st, init_resp = httpd.post(
                "/mcp/rag-test",
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
                headers,
            )
            self.assertEqual(st, 403)
            self.assertEqual(
                init_resp["error"]["data"]["reason"], "test_url_collides_with_prod"
            )
            st, call_resp = httpd.post(
                "/mcp/rag-test",
                self.call_msg("rag_search", {"query": "synthetic"}, 2),
                headers,
            )
            self.assertEqual(st, 200)
            self.assertTrue(call_resp["result"]["isError"], call_resp)
            self.assertEqual(len(ProdRagFake.requests), 0)
            self.assertEqual(len(SyntheticRagFake.requests), 0)
            self.assertEqual(len(ScopeFake.calls), 0)
        finally:
            httpd.stop()

        mod_prod_ok = self.load_mod(
            **self.enable_env(
                RAG_URL=f"http://127.0.0.1:{self.prod.server_port}",
                RAG_TEST_URL="http://rag-test.spoke-example.svc:8100",
                RAG_TEST_NAMESPACE="",
                POD_NAMESPACE="",
                RAG_TEST_PORT="",
            )
        )
        httpd_prod = HttpServerFixture(mod_prod_ok)
        try:
            st, prod_resp = httpd_prod.post(
                "/mcp/rag",
                self.call_msg("rag_search", {"query": "guide"}),
                {"X-Axle-Actor": ALLOWED_OID},
            )
            self.assertEqual(st, 200)
            self.assertFalse(prod_resp["result"]["isError"], prod_resp)
            self.assertEqual(len(ProdRagFake.requests), 1)
        finally:
            httpd_prod.stop()

        # Positive standalone cases: distinct Service names or different ports still pass.
        allowed = [
            (
                "distinct svc prod vs bare test",
                "http://rag-api.spoke-example.svc:8100",
                "http://rag-test:8100",
            ),
            (
                "distinct bare prod vs svc test",
                "http://rag-api:8100",
                "http://rag-test.spoke-example.svc:8100",
            ),
            (
                "distinct short prod vs fqdn test",
                "http://rag-prod.spoke-example:8100",
                "http://rag-test.spoke-example.svc.cluster.local:8100",
            ),
            (
                "same service name different ports",
                "http://rag-test:8100",
                "http://rag-test.spoke-example.svc:8200",
            ),
        ]
        for label, prod_url, test_url in allowed:
            with self.subTest(allowed=label):
                mod = self.load_mod(
                    **self.enable_env(
                        RAG_URL=prod_url,
                        RAG_TEST_URL=test_url,
                        RAG_TEST_NAMESPACE="",
                        POD_NAMESPACE="",
                        RAG_TEST_PORT="",
                    )
                )
                resolved_url, resolved_token, resolved_label, _ = (
                    mod._resolve_test_target("rag-test")
                )
                self.assertEqual(resolved_url, mod._normalize_url(test_url))
                self.assertEqual(resolved_token, TEST_TOKEN)
                self.assertEqual(resolved_label, "rag-test")

    def test_runtime_rejects_reserved_rag_api_service_across_namespaces(self):
        prod_url = f"http://127.0.0.1:{self.prod.server_port}"
        forbidden_urls = [
            ("bare rag-api", "http://rag-api:8100"),
            ("short cross-ns rag-api", "http://rag-api.prod-ns:8100"),
            ("svc cross-ns rag-api", "http://rag-api.prod-ns.svc:8100"),
            (
                "fqdn cross-ns rag-api",
                "http://rag-api.prod-ns.svc.cluster.local:8100",
            ),
            (
                "uppercase trailing-dot fqdn",
                "http://RAG-API.PROD-NS.SVC.CLUSTER.LOCAL.:8100",
            ),
        ]
        for label, test_url in forbidden_urls:
            with self.subTest(case=label):
                mod = self.load_mod(
                    **self.enable_env(RAG_URL=prod_url, RAG_TEST_URL=test_url)
                )
                with self.assertRaises(mod._TestCallerDenial) as ctx:
                    mod._resolve_test_target("rag-test")
                self.assertEqual(ctx.exception.reason, "test_url_targets_prod_service")

        invalid_host_urls = [
            ("idna dot rag-api", "http://rag-api\u3002prod-ns.svc:8100"),
            ("fullwidth r rag-api", "http://\uff52ag-api.prod-ns.svc:8100"),
            ("percent-encoded rag-api", "http://rag%2dapi.prod-ns.svc:8100"),
        ]
        for label, test_url in invalid_host_urls:
            with self.subTest(invalid_host=label):
                mod = self.load_mod(
                    **self.enable_env(RAG_URL=prod_url, RAG_TEST_URL=test_url)
                )
                self.assertEqual(mod._normalize_url(test_url), "")
                self.assertIsNone(mod._url_endpoint(test_url))
                with self.assertRaises(mod._TestCallerDenial) as ctx:
                    mod._resolve_test_target("rag-test")
                self.assertEqual(ctx.exception.reason, "invalid_test_url")

        # HTTP route fails closed for cross-namespace rag-api without affecting /mcp/rag.
        mod = self.load_mod(
            **self.enable_env(
                RAG_URL=prod_url,
                RAG_TEST_URL="http://rag-api.prod-ns.svc.cluster.local:8100",
            )
        )
        httpd = HttpServerFixture(mod)
        try:
            headers = {
                "X-Axle-Rag-Caller": "rag-test",
                "X-Axle-Actor": ALLOWED_OID,
                "X-Axle-Turn": self.channel_turn(),
            }
            st, resp = httpd.post(
                "/mcp/rag-test",
                self.call_msg("rag_search", {"query": "synthetic"}),
                headers,
            )
            self.assertEqual(st, 200)
            self.assertTrue(resp["result"]["isError"], resp)
            self.assertIn("rag-api Service", resp["result"]["content"][0]["text"])

            st, init_resp = httpd.post(
                "/mcp/rag-test",
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
                headers,
            )
            self.assertEqual(st, 403)
            self.assertEqual(
                init_resp["error"]["data"]["reason"],
                "test_url_targets_prod_service",
            )
            self.assertEqual(len(ProdRagFake.requests), 0)
            self.assertEqual(len(SyntheticRagFake.requests), 0)
            self.assertEqual(len(ScopeFake.calls), 0)

            st, prod_resp = httpd.post(
                "/mcp/rag",
                self.call_msg("rag_search", {"query": "guide"}),
                {"X-Axle-Actor": ALLOWED_OID},
            )
            self.assertEqual(st, 200)
            self.assertFalse(prod_resp["result"]["isError"], prod_resp)
            self.assertEqual(len(ProdRagFake.requests), 1)
        finally:
            httpd.stop()

        # Isolated rag-api-test service name remains allowed when caller name matches.
        isolated_url = "http://rag-api-test.rag-test-ns.svc:8100"
        mod_ok = self.load_mod(
            **self.enable_env(
                RAG_URL=prod_url,
                RAG_TEST_CALLER="rag-api-test",
                RAG_TEST_URL=isolated_url,
                RAG_TEST_NAMESPACE="rag-test-ns",
                RAG_TEST_PORT="8100",
            )
        )
        resolved_url, resolved_token, resolved_label, _ = mod_ok._resolve_test_target(
            "rag-api-test"
        )
        self.assertEqual(resolved_url, isolated_url)
        self.assertEqual(resolved_token, TEST_TOKEN)
        self.assertEqual(resolved_label, "rag-api-test")

    def test_runtime_caller_name_41_char_boundary(self):
        name_41 = "rag-" + "a" * 37
        name_42 = "rag-" + "a" * 38
        self.assertEqual(len(name_41), 41)
        self.assertEqual(len(name_42), 42)

        mod_41 = self.load_mod(
            **self.enable_env(
                RAG_TEST_CALLER=name_41,
                RAG_TEST_URL=f"http://{name_41}.spoke-example.svc:{self.syn.server_port}",
            )
        )
        httpd_41 = HttpServerFixture(mod_41)
        try:
            st, health = httpd_41.get("/healthz")
            self.assertEqual(st, 200)
            self.assertTrue(health["test_caller"])

            headers = {
                "X-Axle-Rag-Caller": name_41,
                "X-Axle-Actor": ALLOWED_OID,
                "X-Axle-Turn": self.channel_turn(),
            }
            st, init_resp = httpd_41.post(
                f"/mcp/{name_41}",
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
                headers,
            )
            self.assertEqual(st, 200)
            self.assertEqual(init_resp["result"]["serverInfo"]["name"], name_41)

            st, call_resp = httpd_41.post(
                f"/mcp/{name_41}",
                self.call_msg("rag_search", {"query": "synthetic"}, 2),
                headers,
            )
            self.assertEqual(st, 200)
            self.assertFalse(call_resp["result"]["isError"], call_resp)
            self.assertEqual(len(SyntheticRagFake.requests), 1)
            self.assertEqual(len(ProdRagFake.requests), 0)
        finally:
            httpd_41.stop()

        mod_42 = self.load_mod(**self.enable_env(RAG_TEST_CALLER=name_42))
        httpd_42 = HttpServerFixture(mod_42)
        try:
            st, health = httpd_42.get("/healthz")
            self.assertEqual(st, 200)
            self.assertFalse(health["test_caller"])

            with self.assertRaises(mod_42._TestCallerDenial) as ctx:
                mod_42._resolve_test_target(name_42)
            self.assertEqual(ctx.exception.reason, "caller_mismatch")

            st, _ = httpd_42.post(
                f"/mcp/{name_42}",
                self.call_msg("rag_search", {"query": "synthetic"}),
                {
                    "X-Axle-Rag-Caller": name_42,
                    "X-Axle-Actor": ALLOWED_OID,
                    "X-Axle-Turn": self.channel_turn(),
                },
            )
            self.assertEqual(st, 404)

            st, prod_resp = httpd_42.post(
                "/mcp/rag",
                self.call_msg("rag_search", {"query": "guide"}),
                {"X-Axle-Actor": ALLOWED_OID},
            )
            self.assertEqual(st, 200)
            self.assertFalse(prod_resp["result"]["isError"], prod_resp)
            self.assertEqual(len(ProdRagFake.requests), 1)
        finally:
            httpd_42.stop()


if __name__ == "__main__":
    unittest.main()
