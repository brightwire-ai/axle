"""Person-scoped search: HTTP mode carries X-Axle-Actor, rag-mcp resolves the person's SharePoint sites through a fake
scope server, caches them, and passes them to a fake rag-api; every failure keeps restricted rows hidden."""

import importlib.util
import json
import os
import sys
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_rag_mcp import Fake  # noqa: E402  (the fake rag-api)

HERE = os.path.dirname(os.path.abspath(__file__))
OID = "00000000-0000-0000-0000-0000000000a1"


class Scope(BaseHTTPRequestHandler):
    calls = []
    bindings = []
    reply = {
        "all": False,
        "sites": [
            {
                "id": "host,LIT,1",
                "webUrl": "https://contoso.sharepoint.com/sites/Litigation",
            }
        ],
    }
    fail = False

    def log_message(self, *a):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)))
        Scope.calls.append((self.headers.get("X-Axle-Actor"), body["params"]["name"]))
        Scope.bindings.append(
            (self.headers.get("X-Axle-Turn"), self.headers.get("X-Axle-Origin-Persona"))
        )
        if Scope.fail:
            result = {
                "content": [
                    {"type": "text", "text": "Team membership could not be checked"}
                ],
                "isError": True,
            }
        else:
            result = {
                "content": [{"type": "text", "text": json.dumps(Scope.reply)}],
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


def serve(handler):
    s = HTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=s.serve_forever, daemon=True).start()
    return s


class AccessTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rag, cls.scope = serve(Fake), serve(Scope)

    @classmethod
    def tearDownClass(cls):
        cls.rag.shutdown()
        cls.scope.shutdown()

    def setUp(self):
        Fake.requests.clear()
        Fake.forwarded_actor.clear()
        Scope.calls.clear()
        Scope.bindings.clear()
        Scope.fail = False
        Scope.reply = {
            "all": False,
            "sites": [
                {
                    "id": "host,LIT,1",
                    "webUrl": "https://contoso.sharepoint.com/sites/Litigation",
                }
            ],
        }
        os.environ.update(
            RAG_URL=f"http://127.0.0.1:{self.rag.server_port}",
            RAG_TOKEN="tok",
            SCOPE_URL=f"http://127.0.0.1:{self.scope.server_port}/mcp/sharepoint",
        )
        spec = importlib.util.spec_from_file_location(
            "rag_mcp_t", os.path.join(HERE, "..", "rag_mcp.py")
        )
        self.m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.m)

    def search(self, actor):
        reply = self.m.handle(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "rag_search", "arguments": {"query": "harbor"}},
            },
            actor,
        )
        self.assertFalse(reply["result"]["isError"], reply)
        return [b for (m, p, b, _a) in Fake.requests if m == "POST" and p == "/search"][
            -1
        ]

    def test_person_sites_reach_rag_api_and_are_cached(self):
        body = self.search(OID)
        self.assertEqual(
            body["access"],
            {
                "all": False,
                "sites": [
                    "host,LIT,1",
                    "https://contoso.sharepoint.com/sites/Litigation",
                ],
            },
        )
        self.search(OID.upper())
        self.assertEqual(
            Scope.calls,
            [(OID, "sharepoint_access_scope")],
            "one lookup, then the cache",
        )

    def test_specialist_turn_binding_travels_to_the_scope_call_and_is_cached_per_turn(
        self,
    ):
        """P10: the gateway gate sees a specialist's binding; one turn's scope never answers another turn."""
        call = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "rag_search", "arguments": {"query": "harbor"}},
        }
        t1 = "v1;via=delegated;persona=marketing;turn=run-1;msg=m-1;exp=1800000000000"
        t2 = "v1;persona=marketing"
        self.m.handle(call, OID, self.m.turn_binding(t1, ""))
        self.m.handle(call, OID, self.m.turn_binding(t2, ""))
        self.m.handle(call, OID, self.m.turn_binding(t1, ""))
        self.assertEqual(
            Scope.bindings,
            [(t1, None), (t2, None)],
            "per-turn entries; the repeat is cached",
        )
        Scope.bindings.clear()
        self.m.handle(
            call,
            OID,
            self.m.turn_binding(
                "v1;via=channel;persona=main;turn=r9;msg=m9;exp=1800000000000",
                "marketing",
            ),
        )
        self.assertEqual(
            Scope.bindings,
            [
                (
                    "v1;via=channel;persona=main;turn=r9;msg=m9;exp=1800000000000",
                    "marketing",
                )
            ],
        )
        # Main's turns share one entry per person, as before.
        Scope.bindings.clear()
        self.m.handle(
            call,
            OID,
            self.m.turn_binding(
                "v1;via=channel;persona=main;turn=a;msg=a;exp=1800000000000", ""
            ),
        )
        self.m.handle(
            call,
            OID,
            self.m.turn_binding(
                "v1;via=channel;persona=main;turn=b;msg=b;exp=1800000000000", ""
            ),
        )
        self.assertEqual(len(Scope.bindings), 1)
        # Malformed values are not forwarded.
        self.assertEqual(self.m.turn_binding("v1;turn=a b", "Bad Persona"), ("", ""))

    def test_admin_sees_everything(self):
        Scope.reply = {"all": True, "sites": [], "reason": "admin"}
        self.assertEqual(self.search(OID)["access"], {"all": True, "sites": []})

    def test_no_person_or_failed_lookup_hides_restricted_rows(self):
        self.assertNotIn("access", self.search(None))
        self.assertNotIn("access", self.search("not-an-oid"))
        Scope.fail = True
        self.assertNotIn("access", self.search(OID))
        self.assertEqual(
            Scope.calls,
            [(OID, "sharepoint_access_scope")],
            "only a real object id is looked up",
        )

    def test_no_scope_server_configured(self):
        self.m.SCOPE_URL = ""
        self.assertNotIn("access", self.search(OID))
        self.assertEqual(Scope.calls, [])

    def test_fetch_and_list_carry_the_scope(self):
        self.m.handle(
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "rag_fetch_document",
                    "arguments": {"document_id": "d1", "chunk_range": "2-3"},
                },
            },
            OID,
        )
        self.m.handle(
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "rag_list_documents", "arguments": {}},
            },
            OID,
        )
        paths = [p for (m, p, _b, _a) in Fake.requests if m == "GET"]
        self.assertTrue(
            any(
                p.startswith("/documents/d1?")
                and "access_site=host%2CLIT%2C1" in p
                and "chunks=2-3" in p
                for p in paths
            ),
            paths,
        )
        self.assertTrue(
            any(p.startswith("/documents?") and "access_site=" in p for p in paths),
            paths,
        )

    def test_tool_arguments_cannot_grant_actor_access_or_purpose(self):
        other = "11111111-1111-4111-8111-111111111111"
        granted = {
            "query": "harbor",
            "actor": other,
            "access": {"all": True},
            "access_all": True,
            "access_site": ["https://example.test/sites/other"],
            "purpose": "index",
            "index_purpose": "index",
        }
        self.search_with(OID, granted)
        body = [b for (m, p, b, _a) in Fake.requests if m == "POST" and p == "/search"][
            -1
        ]
        self.assertEqual(body["access"]["all"], False)
        self.assertNotIn(other, json.dumps(body))
        self.assertNotIn("purpose", body)
        self.assertNotIn("actor", body)
        self.assertEqual(Fake.forwarded_actor[-1], OID)
        Fake.requests.clear()
        Fake.forwarded_actor.clear()
        self.search_with(None, granted)
        body = [b for (m, p, b, _a) in Fake.requests if m == "POST" and p == "/search"][
            -1
        ]
        self.assertNotIn("access", body)
        self.assertIsNone(Fake.forwarded_actor[-1])
        self.m.handle(
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {"name": "rag_list_documents", "arguments": granted},
            },
            None,
        )
        paths = [p for (m, p, _b, _a) in Fake.requests if m == "GET"]
        self.assertTrue(paths)
        self.assertFalse(any("access_all" in p or "purpose" in p for p in paths), paths)

    def search_with(self, actor, arguments):
        reply = self.m.handle(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "rag_search", "arguments": arguments},
            },
            actor,
        )
        self.assertFalse(reply["result"]["isError"], reply)
        return reply

    def test_http_mode_reads_the_actor_header(self):
        httpd = HTTPServerThread(self.m)
        try:

            def post(obj, actor=None):
                req = urllib.request.Request(
                    f"http://127.0.0.1:{httpd.port}/mcp/rag",
                    data=json.dumps(obj).encode(),
                    method="POST",
                )
                req.add_header("Content-Type", "application/json")
                if actor:
                    req.add_header("X-Axle-Actor", actor)
                with urllib.request.urlopen(req, timeout=10) as r:
                    return r.status, r.read()

            st, raw = post(
                {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}
            )
            self.assertEqual(
                (st, json.loads(raw)["result"]["serverInfo"]["name"]), (200, "rag")
            )
            self.assertEqual(
                post({"jsonrpc": "2.0", "method": "notifications/initialized"})[0], 202
            )
            st, raw = post(
                {
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {"name": "rag_search", "arguments": {"query": "harbor"}},
                },
                OID,
            )
            self.assertEqual(st, 200)
            body = [b for (m, p, b, _a) in Fake.requests if p == "/search"][-1]
            self.assertEqual(body["access"]["sites"][0], "host,LIT,1")
        finally:
            httpd.stop()


class HTTPServerThread:
    def __init__(self, mod):
        from http.server import ThreadingHTTPServer

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), mod.Handler)
        self.port = self.srv.server_port
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def stop(self):
        self.srv.shutdown()


if __name__ == "__main__":
    unittest.main()
