"""rag-mcp against a fake rag-api (stdlib only): run `python3 test_rag_mcp.py`.

Covers the three tools, the v2 request mapping, the /status-derived rag_search description and
the error paths (HTTP 500, unreachable). The gateway image Dockerfile runs this file at build.
"""

import importlib.util
import io
import json
import os
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
MODULE_PATH = os.environ.get("RAG_MCP_PATH") or os.path.join(HERE, "..", "rag_mcp.py")


def load(url):
    os.environ["RAG_URL"] = url
    os.environ["RAG_TOKEN"] = "tok"
    spec = importlib.util.spec_from_loader("rag_mcp", loader=None)
    mod = importlib.util.module_from_spec(spec)
    with open(MODULE_PATH) as f:
        exec(compile(f.read(), MODULE_PATH, "exec"), mod.__dict__)
    return mod


class Fake(BaseHTTPRequestHandler):
    requests = []
    forwarded_actor = []
    status_ok = True
    fail_search = False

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
        Fake.requests.append(
            ("GET", self.path, None, self.headers.get("Authorization"))
        )
        Fake.forwarded_actor.append(self.headers.get("X-Axle-Actor"))
        if self.path == "/status":
            if not Fake.status_ok:
                return self._send(404, {"detail": "Not Found"})
            return self._send(
                200,
                {
                    "collections": {
                        "docs": {
                            "documents": 33,
                            "last_updated": "2026-09-27T03:18:09+00:00",
                        },
                        "empty": {"documents": 0},
                    }
                },
            )
        if self.path.startswith("/documents/"):
            return self._send(
                200,
                {
                    "id": "d1",
                    "name": "wiki/a.md",
                    "title": "A",
                    "url": "https://x/a",
                    "source": "gs://b/a.md",
                    "chunk_count": 9,
                    "range": [2, 3],
                    "chunks": [
                        {
                            "chunk_index": 2,
                            "section_path": "S",
                            "page": None,
                            "content": "two",
                        },
                        {
                            "chunk_index": 3,
                            "section_path": "S",
                            "page": None,
                            "content": "three",
                        },
                    ],
                },
            )
        if self.path.startswith("/documents"):
            return self._send(
                200,
                [
                    {
                        "id": "d1",
                        "name": "wiki/a.md",
                        "title": "A",
                        "source": "gs://b/a.md",
                        "metadata": {"collection": "docs", "content_hash": "h"},
                        "chunk_count": 9,
                        "embedded_chunks": 9,
                    }
                ],
            )
        self._send(404, {})

    def do_POST(self):
        body = json.loads(
            self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"null"
        )
        Fake.requests.append(
            ("POST", self.path, body, self.headers.get("Authorization"))
        )
        Fake.forwarded_actor.append(self.headers.get("X-Axle-Actor"))
        if Fake.fail_search:
            return self._send(500, {"detail": "boom"})
        self._send(
            200,
            [
                {
                    "document_id": "d1",
                    "document_name": "wiki/a.md",
                    "chunk_content": "A > S\n\ntext",
                    "chunk_index": 2,
                    "score": 0.81234567,
                    "metadata": {"collection": "docs"},
                    "collection": "docs",
                    "citation": {
                        "title": "A",
                        "url": "https://x/a",
                        "source": "gs://b/a.md",
                        "section_path": "S",
                        "page": None,
                    },
                    "retrieval": {
                        "mode": "hybrid",
                        "fused_rank": 1,
                        "vector_rank": 1,
                        "lexical_rank": 2,
                        "lexical": True,
                    },
                }
            ],
        )


class RagMcpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), Fake)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.url = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        Fake.requests.clear()
        Fake.forwarded_actor.clear()
        Fake.status_ok = True
        Fake.fail_search = False
        self.m = load(self.url)

    def rpc(self, *msgs):
        out = io.StringIO()
        old_in, old_out = sys.stdin, sys.stdout
        sys.stdin, sys.stdout = (
            io.StringIO("\n".join(json.dumps(m) for m in msgs) + "\n"),
            out,
        )
        try:
            self.m.main([])
        finally:
            sys.stdin, sys.stdout = old_in, old_out
        return [
            json.loads(line) for line in out.getvalue().splitlines() if line.strip()
        ]

    def call(self, name, args):
        (resp,) = self.rpc(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": name, "arguments": args},
            }
        )
        res = resp["result"]
        text = res["content"][0]["text"]
        return res["isError"], (text if res["isError"] else json.loads(text))

    def test_tools_list_names_and_collections_from_status(self):
        (resp,) = self.rpc({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
        tools = {t["name"]: t for t in resp["result"]["tools"]}
        self.assertEqual(
            set(tools), {"rag_search", "rag_fetch_document", "rag_list_documents"}
        )
        self.assertIn(
            "Collections: docs (33 docs, updated 2026-09-27).",
            tools["rag_search"]["description"],
        )
        self.assertNotIn("empty (", tools["rag_search"]["description"])
        self.assertIn("conversations", tools["rag_search"]["description"])

    def test_tools_list_without_status_keeps_static_description(self):
        Fake.status_ok = False
        (resp,) = self.rpc({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
        self.assertNotIn("Collections:", resp["result"]["tools"][0]["description"])

    def test_search_maps_v2_fields_and_returns_citations(self):
        err, out = self.call(
            "rag_search",
            {
                "query": "warranty",
                "top_k": 3,
                "collection": "docs",
                "modified_after": "2026-01-01",
                "mode": "lexical",
                "rerank": True,
                "per_document": 1,
                "min_score": 0.4,
            },
        )
        self.assertFalse(err)
        method, path, body, auth = Fake.requests[-1]
        self.assertEqual((method, path, auth), ("POST", "/search", "Bearer tok"))
        self.assertEqual(
            body,
            {
                "query": "warranty",
                "top_k": 3,
                "min_score": 0.4,
                "mode": "lexical",
                "filters": {"collection": "docs", "modified_after": "2026-01-01"},
                "rerank": True,
                "per_document": 1,
            },
        )
        r = out["results"][0]
        self.assertEqual(r["score"], 0.8123)
        self.assertEqual(
            r["citation"],
            {
                "title": "A",
                "url": "https://x/a",
                "source": "gs://b/a.md",
                "section_path": "S",
            },
        )
        self.assertEqual(
            r["retrieval"], {"mode": "hybrid", "fused_rank": 1, "lexical": True}
        )
        self.assertEqual(r["collection"], "docs")

    def test_search_v1_body_when_no_v2_args(self):
        self.call("rag_search", {"query": "x"})
        self.assertEqual(Fake.requests[-1][2], {"query": "x", "top_k": 5})

    def test_search_rejects_bad_mode(self):
        err, text = self.call("rag_search", {"query": "x", "mode": "fuzzy"})
        self.assertTrue(err)
        self.assertIn("mode must be one of", text)

    def test_fetch_document(self):
        err, out = self.call(
            "rag_fetch_document", {"document_id": "d1", "chunk_range": "2-3"}
        )
        self.assertFalse(err)
        self.assertEqual(Fake.requests[-1][1], "/documents/d1?chunks=2-3")
        err, out = self.call(
            "rag_fetch_document",
            {
                "document_id": "d1",
                "chunk_range": "2-3",
                "collection": "conversations",
            },
        )
        self.assertFalse(err)
        self.assertEqual(
            Fake.requests[-1][1],
            "/documents/d1?chunks=2-3&collection=conversations",
        )
        self.assertEqual(out["title"], "A")
        self.assertEqual([c["index"] for c in out["chunks"]], [2, 3])
        err, text = self.call(
            "rag_fetch_document", {"document_id": "d1", "chunk_range": "2;drop"}
        )
        self.assertTrue(err)

    def test_list_documents_params(self):
        err, out = self.call("rag_list_documents", {"collection": "docs", "offset": 10})
        self.assertFalse(err)
        self.assertEqual(
            Fake.requests[-1][1], "/documents?limit=100&offset=10&collection=docs"
        )
        self.assertEqual(out["documents"][0]["collection"], "docs")
        self.assertNotIn("metadata", out["documents"][0])

    def test_http_500_is_a_tool_error(self):
        Fake.fail_search = True
        err, text = self.call("rag_search", {"query": "x"})
        self.assertTrue(err)
        self.assertIn("HTTP 500", text)

    def test_unreachable_is_a_tool_error(self):
        self.m = load("http://127.0.0.1:1")
        err, text = self.call("rag_search", {"query": "x"})
        self.assertTrue(err)
        self.assertIn("unreachable", text)
        (resp,) = self.rpc({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
        self.assertEqual(len(resp["result"]["tools"]), 3)


if __name__ == "__main__":
    unittest.main(verbosity=1)
