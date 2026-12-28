from __future__ import annotations

from modeleval.redact import redact, redact_text, residual_problems

_DOMAIN = ".".join(("brightwire", "ai"))
_NS = "-".join(("client", "someone"))


def test_email_and_keys():
    # Key-shaped strings are assembled at runtime so nothing in this file trips the repository's
    # gitleaks rules (it scans full history).
    anthropic_like = "sk-" + "ant-" + "a" * 30
    virtual_like = "sk-" + "B" * 22
    out, counts = redact_text(
        f"mail casey@example.com, key {anthropic_like} and {virtual_like}"
    )
    assert "<email>" in out and "<redacted-key>" in out
    assert "@" not in out and "sk-" not in out
    assert (
        counts["email"] == 1
        and counts["anthropic_key"] == 1
        and counts["virtual_key"] == 1
    )


def test_tenant_host_and_namespace_and_project_id():
    text = f"curl https://alpha-pulse.{_DOMAIN}/api/health in {_NS} on project example-sample-123456-ab"
    out, counts = redact_text(text)
    assert (
        "<tenant-host>" in out and "client-<tenant>" in out and "<gcp-project>" in out
    )
    assert _DOMAIN not in out and _NS not in out
    assert counts == {"tenant_host": 1, "tenant_ns": 1, "gcp_project": 1}


def test_channel_id_and_bearer():
    out, _ = redact_text(
        "channel yuusa5qa13fp5ebnzcj9xxuasy, Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123"
    )
    assert "<channel-id>" in out and "Bearer <redacted-token>" in out


def test_structure_redaction_and_residuals():
    doc = {
        "input": {
            "prompt": f"see auth.{_DOMAIN}",
            "attachments": [{"name": "a", "text": "x@y.io"}],
        },
        "id": "keep-me",
    }
    counts: dict[str, int] = {}
    out = redact(doc, counts)
    assert out["id"] == "keep-me"
    assert residual_problems(out) == []
    assert residual_problems(doc) != []
    assert counts["tenant_host"] == 1 and counts["email"] == 1


def test_ordinary_words_survive():
    text = "The reviewer moved card C01 to Done after tests passed; see docs/plan/model-eval-plan.md."
    out, counts = redact_text(text)
    assert out == text and counts == {}
