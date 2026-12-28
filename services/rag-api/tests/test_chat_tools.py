import pytest
from app import config, main
from fastapi import HTTPException
from fastapi.testclient import TestClient


def test_reader_cannot_mutate_and_rotation_revokes(monkeypatch):
    token = main.reader_token()
    assert main.verify_read_token("Bearer " + token) == "reader"
    assert main.verify_read_token("Bearer " + config.API_TOKEN) is None
    with pytest.raises(HTTPException) as denied:
        main.verify_token("Bearer " + token)
    assert denied.value.status_code == 403
    monkeypatch.setattr(config, "API_TOKEN", "rotated-test-token")
    with pytest.raises(HTTPException):
        main.verify_read_token("Bearer " + token)


def test_schema_is_authenticated_and_retrieval_only():
    client = TestClient(main.app)
    assert client.get("/tools/openapi.json").status_code == 401
    response = client.get(
        "/tools/openapi.json",
        headers={"Authorization": "Bearer " + main.reader_token()},
    )
    assert response.status_code == 200
    spec = response.json()
    assert {p: set(v) for p, v in spec["paths"].items()} == {
        "/search": {"post"},
        "/documents": {"get"},
        "/documents/{doc_id}": {"get"},
    }
    assert "IngestRequest" not in spec["components"]["schemas"]
    assert "AccessScope" not in spec["components"]["schemas"]
    assert "access" not in spec["components"]["schemas"]["SearchRequest"]["properties"]
    for methods in spec["paths"].values():
        op = next(iter(methods.values()))
        assert op["security"] == [{"bearerAuth": []}]
        assert all(p["in"] != "header" for p in op["parameters"])
        assert not {"access_all", "access_site", "include_unembedded"} & {
            p["name"] for p in op["parameters"]
        }
    # Generating the subset must not mutate the ordinary API schema.
    assert "delete" in main.app.openapi()["paths"]["/documents/{doc_id}"]
    assert (
        "access"
        in main.app.openapi()["components"]["schemas"]["SearchRequest"]["properties"]
    )


def test_reader_denied_at_all_non_retrieval_routes():
    from fastapi.routing import APIRoute

    reads = {"/search", "/documents", "/documents/{doc_id}", "/tools/openapi.json"}
    for route in main.app.routes:
        if not isinstance(route, APIRoute) or route.path == "/health":
            continue
        verifier = (
            main.verify_read_token
            if route.path in reads and route.methods != {"DELETE"}
            else main.verify_token
        )
        assert verifier in [d.call for d in route.dependant.dependencies], route.path


def test_reader_cannot_list_hidden_legacy_documents():
    with pytest.raises(HTTPException) as denied:
        main.list_documents(None, include_unembedded=True, _="reader")
    assert denied.value.status_code == 403
